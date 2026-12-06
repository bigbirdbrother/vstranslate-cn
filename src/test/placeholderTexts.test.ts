import {
  FALLBACK_PLACEHOLDER_TEXTS,
  PlaceholderTextProvider,
  UI_LABEL_WORDS,
  placeholderCacheKey,
} from "../autoTranslate/placeholderTexts";
import type { LineTranslation } from "../translationParser";

// ---------------------------------------------------------------------------
// 测试替身
// ---------------------------------------------------------------------------

type Words = { line: number; text: string }[];

const ENDPOINT = "http://localhost:11434";
const MODEL = "llama3";

/** 记录本地化请求的假端口。 */
class FakeLocalizer {
  /** 每次请求收到的编号行。 */
  calls: Words[] = [];
  /** 由测试决定模型的回答；第二个参数是第几次请求（从 0 开始）。 */
  answer: (words: Words, callIndex: number) => LineTranslation[] | Promise<LineTranslation[]> = (
    words
  ) => words.map((w) => ({ line: w.line, text: `译文${w.line}` }));

  request = async (words: Words): Promise<LineTranslation[]> => {
    const callIndex = this.calls.length;
    this.calls.push(words);
    return this.answer(words, callIndex);
  };
}

function providerOf(
  fake: FakeLocalizer,
  failures: string[] = []
): PlaceholderTextProvider {
  return new PlaceholderTextProvider(fake.request, (message) => failures.push(message));
}

// ---------------------------------------------------------------------------
// 本地化文案
// ---------------------------------------------------------------------------

describe("占位文案本地化", () => {
  test("预取之前用写死的中文", () => {
    const fake = new FakeLocalizer();
    const provider = providerOf(fake);

    expect(provider.texts(ENDPOINT, MODEL)).toEqual({
      translatingText: "翻译中",
      failedText: "翻译失败",
    });
    expect(fake.calls).toHaveLength(0);
  });

  test("预取成功后用模型返回的文案", async () => {
    const fake = new FakeLocalizer();
    fake.answer = (words) =>
      words.map((w) => ({
        line: w.line,
        text: w.line === 1 ? "Traduciendo" : "Falló la traducción",
      }));
    const provider = providerOf(fake);

    await provider.prefetch(ENDPOINT, MODEL);

    expect(provider.texts(ENDPOINT, MODEL)).toEqual({
      translatingText: "Traduciendo",
      failedText: "Falló la traducción",
    });
  });

  test("发给模型的是两个编号行", async () => {
    const fake = new FakeLocalizer();
    const provider = providerOf(fake);

    await provider.prefetch(ENDPOINT, MODEL);

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toEqual([
      { line: 1, text: "Translating" },
      { line: 2, text: "Translation failed" },
    ]);
    expect(UI_LABEL_WORDS).toEqual(fake.calls[0]);
  });

  test("请求失败时回退写死的中文", async () => {
    const fake = new FakeLocalizer();
    fake.answer = () => {
      throw new Error("Connection failed: connect ECONNREFUSED");
    };
    const failures: string[] = [];
    const provider = providerOf(fake, failures);

    const texts = await provider.prefetch(ENDPOINT, MODEL);

    expect(texts).toEqual(FALLBACK_PLACEHOLDER_TEXTS);
    expect(provider.texts(ENDPOINT, MODEL)).toEqual({
      translatingText: "翻译中",
      failedText: "翻译失败",
    });
    expect(failures.join("\n")).toContain("Connection failed");
  });

  test("响应解析不出译文时回退写死的中文", async () => {
    const fake = new FakeLocalizer();
    fake.answer = () => [];
    const provider = providerOf(fake);

    const texts = await provider.prefetch(ENDPOINT, MODEL);

    expect(texts).toEqual(FALLBACK_PLACEHOLDER_TEXTS);
    expect(provider.texts(ENDPOINT, MODEL)).toEqual({
      translatingText: "翻译中",
      failedText: "翻译失败",
    });
  });

  test("只解析出一个词时整对回退写死的中文（不出现中英混搭）", async () => {
    const fake = new FakeLocalizer();
    // 小模型可能把第一个词的编号原样写成字面量 N（"N|Translating"），
    // 于是只有第二个词能被解析出来 —— 此时不能一半本地化一半回退。
    fake.answer = () => [{ line: 2, text: "Traducción fallida" }];
    const provider = providerOf(fake);

    const texts = await provider.prefetch(ENDPOINT, MODEL);

    expect(texts).toEqual(FALLBACK_PLACEHOLDER_TEXTS);
    expect(texts.translatingText).toBe("翻译中");
    expect(texts.failedText).toBe("翻译失败");
  });
});

// ---------------------------------------------------------------------------
// 缓存
// ---------------------------------------------------------------------------

describe("占位文案本地化 — 缓存", () => {
  test("同一个缓存键只请求一次", async () => {
    const fake = new FakeLocalizer();
    const provider = providerOf(fake);

    await provider.prefetch(ENDPOINT, MODEL);
    await provider.prefetch(ENDPOINT, MODEL);

    expect(fake.calls).toHaveLength(1);
  });

  test("并发预取同一个缓存键只发一次请求", async () => {
    const fake = new FakeLocalizer();
    const provider = providerOf(fake);

    await Promise.all([
      provider.prefetch(ENDPOINT, MODEL),
      provider.prefetch(ENDPOINT, MODEL),
    ]);

    expect(fake.calls).toHaveLength(1);
  });

  test("换模型会重新请求并用新文案", async () => {
    const fake = new FakeLocalizer();
    fake.answer = (words, callIndex) =>
      words.map((w) => ({ line: w.line, text: `模型${callIndex}译文${w.line}` }));
    const provider = providerOf(fake);

    await provider.prefetch(ENDPOINT, "model-a");
    await provider.prefetch(ENDPOINT, "model-b");

    expect(fake.calls).toHaveLength(2);
    expect(provider.texts(ENDPOINT, "model-b")).toEqual({
      translatingText: "模型1译文1",
      failedText: "模型1译文2",
    });
    // 旧模型的缓存仍然保留。
    expect(provider.texts(ENDPOINT, "model-a")).toEqual({
      translatingText: "模型0译文1",
      failedText: "模型0译文2",
    });
  });

  test("换 endpoint 会重新请求", async () => {
    const fake = new FakeLocalizer();
    const provider = providerOf(fake);

    await provider.prefetch(ENDPOINT, MODEL);
    await provider.prefetch("http://192.168.0.2:11434", MODEL);

    expect(fake.calls).toHaveLength(2);
    expect(provider.texts("http://192.168.0.2:11434", MODEL)).not.toEqual(
      FALLBACK_PLACEHOLDER_TEXTS
    );
  });

  test("缓存键由 endpoint 与 model 共同决定", () => {
    expect(placeholderCacheKey(ENDPOINT, MODEL)).not.toBe(placeholderCacheKey(ENDPOINT, "x"));
    expect(placeholderCacheKey(ENDPOINT, MODEL)).not.toBe(
      placeholderCacheKey("http://other:11434", MODEL)
    );
  });

  test("invalidate 后重新请求", async () => {
    const fake = new FakeLocalizer();
    const provider = providerOf(fake);

    await provider.prefetch(ENDPOINT, MODEL);
    provider.invalidate();

    expect(provider.texts(ENDPOINT, MODEL)).toEqual(FALLBACK_PLACEHOLDER_TEXTS);

    await provider.prefetch(ENDPOINT, MODEL);
    expect(fake.calls).toHaveLength(2);
  });

  test("invalidate 后在途请求的结果不写回缓存", async () => {
    const fake = new FakeLocalizer();
    const resolvers: ((value: LineTranslation[]) => void)[] = [];
    fake.answer = () => new Promise<LineTranslation[]>((resolve) => {
      resolvers.push(resolve);
    });
    const provider = providerOf(fake);

    // 请求在途。
    const pending = provider.prefetch(ENDPOINT, MODEL);
    expect(fake.calls).toHaveLength(1);

    // 模型/endpoint 变更：缓存失效，在途请求作废。
    provider.invalidate();

    // 在途请求这时才返回 —— 结果属于失效前的那个缓存键，不能写回缓存。
    resolvers[0]([
      { line: 1, text: "Traduciendo" },
      { line: 2, text: "Falló la traducción" },
    ]);
    await pending;

    expect(provider.texts(ENDPOINT, MODEL)).toEqual(FALLBACK_PLACEHOLDER_TEXTS);
  });

  test("invalidate 后可以重新预取同一个缓存键", async () => {
    const fake = new FakeLocalizer();
    const resolvers: ((value: LineTranslation[]) => void)[] = [];
    fake.answer = () => new Promise<LineTranslation[]>((resolve) => {
      resolvers.push(resolve);
    });
    const provider = providerOf(fake);

    const pending = provider.prefetch(ENDPOINT, MODEL);
    provider.invalidate();

    // 失效后重新预取：允许发起新请求。
    const second = provider.prefetch(ENDPOINT, MODEL);
    expect(fake.calls).toHaveLength(2);

    resolvers[0]([
      { line: 1, text: "旧文案" },
      { line: 2, text: "旧文案2" },
    ]);
    resolvers[1]([
      { line: 1, text: "Traduciendo" },
      { line: 2, text: "Falló la traducción" },
    ]);
    await pending;
    await second;

    // 新请求的结果写进缓存。
    expect(provider.texts(ENDPOINT, MODEL)).toEqual({
      translatingText: "Traduciendo",
      failedText: "Falló la traducción",
    });
  });
});
