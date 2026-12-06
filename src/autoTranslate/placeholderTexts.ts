/**
 * 占位文案本地化（ADR 0001）。
 *
 * 目标语言由 Ollama 模型自身的系统提示词决定：自动翻译开启时发一次小请求，
 * 让模型把两个 UI 词译成它自己的目标语言，结果按 endpoint + model 缓存。
 * 请求失败（或响应解析不出译文）时回退写死的中文。
 *
 * 本模块不得 import vscode —— 它被接线层与测试共用。
 */

import type { LineTranslation } from "../translationParser";

/** 占位与错误占位的文案。 */
export interface PlaceholderTexts {
  /** 本地化的「翻译中」占位文案。 */
  translatingText: string;
  /** 本地化的「翻译失败」占位文案。 */
  failedText: string;
}

/** 本地化不可用时的回退文案（写死的中文）。 */
export const FALLBACK_PLACEHOLDER_TEXTS: PlaceholderTexts = {
  translatingText: "翻译中",
  failedText: "翻译失败",
};

/** 待本地化的两个 UI 词 —— 以编号行的形式发给模型。 */
export const UI_LABEL_WORDS: { line: number; text: string }[] = [
  { line: 1, text: "Translating" },
  { line: 2, text: "Translation failed" },
];

/** 缓存键：endpoint 与 model 共同决定。 */
export function placeholderCacheKey(endpoint: string, model: string): string {
  return `${endpoint}\n${model}`;
}

/** 本地化请求端口：把编号行发给模型，返回解析后的译文。 */
export type PlaceholderTextRequest = (
  words: { line: number; text: string }[]
) => Promise<LineTranslation[]>;

/**
 * 把模型的回答转成占位文案。
 *
 * 两个 UI 词必须成对出现：只解析出一个时（例如小模型把第一个词的编号原样
 * 写成字面量 "N"），整对回退写死的中文 —— 半个本地化文案配半个回退文案会
 * 变成中英混搭，比全部回退更难读。
 */
function toPlaceholderTexts(translations: LineTranslation[]): PlaceholderTexts {
  const byLine = new Map(translations.map((t) => [t.line, t.text]));
  const translatingText = byLine.get(1);
  const failedText = byLine.get(2);

  if (!translatingText || !failedText) {
    return FALLBACK_PLACEHOLDER_TEXTS;
  }

  return { translatingText, failedText };
}

/**
 * 占位文案的本地化缓存。
 *
 * 同一个缓存键只发一次请求；失败也缓存回退文案，避免反复撞同一个失败的请求。
 * 模型或 endpoint 变更时调用 `invalidate()` 清缓存。
 */
export class PlaceholderTextProvider {
  /** 已缓存的文案，按缓存键索引。 */
  private readonly cache = new Map<string, PlaceholderTexts>();
  /** 在途请求，按缓存键索引 —— 同一个键的并发预取共用一次请求。 */
  private readonly inFlight = new Map<string, Promise<PlaceholderTexts>>();
  /**
   * 代次标记：每次 `invalidate()` 递增。
   *
   * 在途请求带着它发起时的代次回来；代次已经变了就说明这个请求作废了
   * （模型或 endpoint 变了），它的结果不能写回缓存。
   */
  private generation = 0;

  constructor(
    private readonly request: PlaceholderTextRequest,
    /** 本地化失败时的通知（写日志），失败本身不抛给调用方。 */
    private readonly onFailure?: (message: string) => void
  ) {}

  /** 当前缓存里的文案；尚未本地化时是写死的中文。 */
  texts(endpoint: string, model: string): PlaceholderTexts {
    return this.cache.get(placeholderCacheKey(endpoint, model)) ?? FALLBACK_PLACEHOLDER_TEXTS;
  }

  /**
   * 预取一次本地化文案。已有缓存或在途请求时直接返回，不会再发请求。
   */
  async prefetch(endpoint: string, model: string): Promise<PlaceholderTexts> {
    const key = placeholderCacheKey(endpoint, model);

    const cached = this.cache.get(key);
    if (cached) { return cached; }

    const running = this.inFlight.get(key);
    if (running) { return running; }

    const generation = this.generation;
    const pending = this.request(UI_LABEL_WORDS).then(
      (translations) => {
        this.inFlight.delete(key);
        const texts = toPlaceholderTexts(translations);
        // 请求已经作废（invalidate 发生在途）：结果不写回缓存。
        if (generation !== this.generation) { return texts; }
        this.cache.set(key, texts);
        return texts;
      },
      (err: unknown) => {
        this.inFlight.delete(key);
        const message = err instanceof Error ? err.message : String(err);
        this.onFailure?.(message);
        // 失败也缓存回退文案：同一个缓存键只请求一次。
        if (generation === this.generation) {
          this.cache.set(key, FALLBACK_PLACEHOLDER_TEXTS);
        }
        return FALLBACK_PLACEHOLDER_TEXTS;
      }
    );
    this.inFlight.set(key, pending);

    return pending;
  }

  /**
   * 清空缓存 —— 模型或 endpoint 变更时调用。
   *
   * 在途请求一起作废（代次递增）：它们回来时不会把旧文案写回缓存，
   * 新的预取也可以重新发起请求。
   */
  invalidate(): void {
    this.generation += 1;
    this.cache.clear();
    this.inFlight.clear();
  }
}
