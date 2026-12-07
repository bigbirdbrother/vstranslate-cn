import { AutoTranslateController } from "../autoTranslate/controller";
import { groupedUnits } from "./helpers/requestUnits";
import { OllamaConnectionError } from "../ollamaErrors";
import type { LineTranslation } from "../translationParser";
import type {
  AutoTranslateEventSource,
  AutoTranslatePorts,
  LineExtractor,
  TranslationCache,
  TranslationCacheKey,
} from "../autoTranslate/ports";
import type {
  AutoTranslateDocument,
  AutoTranslateOverlay,
  AutoTranslateSettings,
} from "../autoTranslate/types";

// ---------------------------------------------------------------------------
// 测试替身
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS: AutoTranslateSettings = {
  enabled: true,
  concurrency: 1,
  requestIntervalMs: 0,
  translatingText: "翻译中",
  failedText: "翻译失败",
};

const DOC_A = "file:///workspace/a.ts";
const DOC_B = "file:///workspace/b.ts";

function fakeDocument(uri: string): AutoTranslateDocument {
  return {
    uri,
    scheme: "file",
    languageId: "typescript",
    lineCount: 1000,
    lineAt: (line: number) => ({ text: `// line ${line}` }),
  };
}

/** 中止时立刻结束等待。 */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => { resolve(); }, { once: true });
  });
}

/** 一个请求单元的行为。 */
type PortBehavior = (
  lines: { line: number; text: string }[],
  signal: AbortSignal
) => AsyncIterable<LineTranslation>;

/** 逐行产出译文。 */
function yieldAll(
  lines: { line: number; text: string }[]
): AsyncIterable<LineTranslation> {
  return (async function* () {
    for (const line of lines) {
      yield { line: line.line, text: `译文${line.line}` };
    }
  })();
}

/** 产出第一行之后抛错 —— 流中途失败。 */
function yieldThenThrow(
  lines: { line: number; text: string }[],
  error: Error
): AsyncIterable<LineTranslation> {
  return (async function* () {
    yield { line: lines[0].line, text: `译文${lines[0].line}` };
    throw error;
  })();
}

/** 挂起到被中止为止 —— 在途的流。 */
function hang(signal: AbortSignal): AsyncIterable<LineTranslation> {
  return (async function* () {
    await aborted(signal);
  })();
}

/** 被中止之后才产出译文 —— 取消之后到达的译文。 */
function yieldAfterAbort(
  lines: { line: number; text: string }[],
  signal: AbortSignal
): AsyncIterable<LineTranslation> {
  return (async function* () {
    await aborted(signal);
    yield { line: lines[0].line, text: `迟到译文${lines[0].line}` };
  })();
}

/** 记录控制器对外发出的每一次调用。 */
class FakeWorld {
  readonly requests: { line: number; text: string }[][] = [];
  /** 端口每次收到的中止信号。 */
  readonly signals: AbortSignal[] = [];
  readonly rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  readonly logs: string[] = [];
  /** 每个请求单元的行为；按派发顺序取用，用完用最后一个。 */
  behaviors: PortBehavior[] = [];
  /** 当前设置：测试可以改它（关闭自动翻译）。 */
  settings: AutoTranslateSettings = { ...DEFAULT_SETTINGS };

  ports: AutoTranslatePorts = {
    translate: (lines, signal) => {
      this.requests.push(lines);
      this.signals.push(signal);
      const index = this.requests.length - 1;
      const behavior = this.behaviors[index] ?? this.behaviors[this.behaviors.length - 1];
      return behavior(lines, signal);
    },
    renderOverlays: (doc, overlays) => {
      this.rendered.push({ uri: doc.uri, overlays });
    },
    clearOverlays: () => { /* 本票不涉及 */ },
    getSettings: () => this.settings,
    log: (message) => { this.logs.push(message); },
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

/** 假翻译缓存：键是「URI + 行号 + 行内容」本身，并记录每一次写入。 */
class FakeCache implements TranslationCache {
  readonly sets: { uri: string; line: number; content: string; translation: string }[] = [];
  private readonly entries = new Map<string, string>();

  private static key(uri: string, line: number, content: string): string {
    return `${uri}\n${line}\n${content}`;
  }

  get(key: TranslationCacheKey): string | undefined {
    return this.entries.get(FakeCache.key(key.uri, key.line, key.content));
  }

  set(key: TranslationCacheKey, translation: string): void {
    this.entries.set(FakeCache.key(key.uri, key.line, key.content), translation);
    this.sets.push({
      uri: key.uri,
      line: key.line,
      content: key.content,
      translation,
    });
  }

  clear(): void {
    this.entries.clear();
  }
}

/** 可手动触发的事件源。 */
class FakeEvents {
  activeDocument: AutoTranslateDocument | undefined;
  activeHandler: ((doc: AutoTranslateDocument | undefined) => void) | undefined;
  documentHandler:
    | ((doc: AutoTranslateDocument, changedLines: readonly number[]) => void)
    | undefined;
  closeHandler: ((uri: string) => void) | undefined;
  settingsHandler: ((changedKeys: readonly string[]) => void) | undefined;

  getActiveDocument = (): AutoTranslateDocument | undefined => this.activeDocument;

  onDidChangeActiveDocument = (
    callback: (doc: AutoTranslateDocument | undefined) => void
  ): { dispose(): void } => {
    this.activeHandler = callback;
    return { dispose: () => { this.activeHandler = undefined; } };
  };

  onDidChangeDocument = (
    callback: (doc: AutoTranslateDocument, changedLines: readonly number[]) => void
  ): { dispose(): void } => {
    this.documentHandler = callback;
    return { dispose: () => { this.documentHandler = undefined; } };
  };

  onDidCloseDocument = (
    callback: (uri: string) => void
  ): { dispose(): void } => {
    this.closeHandler = callback;
    return { dispose: () => { this.closeHandler = undefined; } };
  };

  onDidChangeSettings = (
    callback: (changedKeys: readonly string[]) => void
  ): { dispose(): void } => {
    this.settingsHandler = callback;
    return { dispose: () => { this.settingsHandler = undefined; } };
  };

  asSource(): AutoTranslateEventSource {
    return this;
  }
}

/** 测试替身里的请求单元大小（真实切分由提取器决定）。 */
const UNIT_SIZE = 30;

/** 生成 count 行注释。 */
function commentLines(count: number): { line: number; text: string }[] {
  return Array.from({ length: count }, (_, i) => ({ line: i, text: `注释${i}` }));
}

function extractorOf(lines: { line: number; text: string }[]): LineExtractor {
  return { extract: () => groupedUnits(lines, UNIT_SIZE) };
}

/** 让挂起的 promise 链跑完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

function start(
  world: FakeWorld,
  events: FakeEvents,
  cache: TranslationCache,
  extractor: LineExtractor
): AutoTranslateController {
  const controller = new AutoTranslateController(
    world.ports,
    events.asSource(),
    extractor,
    cache
  );
  controller.start();
  return controller;
}

/** 某个文件最后一次渲染里的某一行浮层。 */
function lastOverlayAt(
  world: FakeWorld,
  uri: string,
  line: number
): AutoTranslateOverlay | undefined {
  const renders = world.rendered.filter((r) => r.uri === uri);
  const last = renders[renders.length - 1];
  return last?.overlays.find((o) => o.line === line);
}

/** 某个文件的所有渲染里是否出现过指定文案。 */
function everRendered(world: FakeWorld, uri: string, text: string): boolean {
  return world.rendered
    .filter((r) => r.uri === uri)
    .some((r) => r.overlays.some((o) => o.text === text));
}

// ---------------------------------------------------------------------------
// 流中途失败
// ---------------------------------------------------------------------------

describe("自动翻译 — 流中途失败", () => {
  test("已经产出的行保留译文，没收到的行标成翻译失败", async () => {
    const world = new FakeWorld();
    world.behaviors = [
      (lines) => yieldThenThrow(lines, new Error("流中途断了")),
    ];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    // 第一行的译文保留。
    expect(lastOverlayAt(world, DOC_A, 0)).toEqual({
      line: 0, text: "译文0", kind: "translation",
    });
    // 没收到译文的那一行标成翻译失败。
    expect(lastOverlayAt(world, DOC_A, 1)).toEqual({
      line: 1, text: "翻译失败", kind: "error", error: "流中途断了",
    });

    await controller.whenIdle();
  });

  test("该请求单元不算整单元失败，队列继续跑后面的单元", async () => {
    const world = new FakeWorld();
    world.behaviors = [
      (lines) => yieldThenThrow(lines, new Error("流中途断了")),
      (lines) => yieldAll(lines),
    ];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    // 31 行 → 两个请求单元（30 + 1）。
    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(31))
    );
    await flush();

    // 第二个请求单元照常派发出去。
    expect(world.requests).toHaveLength(2);
    // 第二个请求单元的译文照常显示。
    expect(lastOverlayAt(world, DOC_A, 30)).toEqual({
      line: 30, text: "译文30", kind: "translation",
    });

    await controller.whenIdle();
  });

  test("超时后已经产出的行保留，没收到的行标成翻译失败", async () => {
    const world = new FakeWorld();
    world.behaviors = [
      (lines) => yieldThenThrow(
        lines,
        new Error('Request timed out after 30s. You can increase this in Settings under "VSTranslate: Ollama Timeout", or set it to -1 to disable the timeout.')
      ),
    ];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    expect(lastOverlayAt(world, DOC_A, 0)).toEqual({
      line: 0, text: "译文0", kind: "translation",
    });
    expect(lastOverlayAt(world, DOC_A, 1)).toMatchObject({
      line: 1, text: "翻译失败", kind: "error",
    });

    await controller.whenIdle();
  });
});

// ---------------------------------------------------------------------------
// 连接失败
// ---------------------------------------------------------------------------

describe("自动翻译 — 连接失败", () => {
  test("未派发与未收到的行都标成翻译失败，后续请求不再发出", async () => {
    const world = new FakeWorld();
    world.behaviors = [
      () => (async function* () {
        throw new OllamaConnectionError("Connection failed: ECONNREFUSED");
      })(),
    ];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    // 31 行 → 两个请求单元（30 + 1）。
    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(31))
    );
    await flush();

    // 后续请求不再发出：第二个请求单元没有被派发。
    expect(world.requests).toHaveLength(1);

    // 没收到的行与未派发的单元全部标成翻译失败。
    const renders = world.rendered.filter((r) => r.uri === DOC_A);
    const last = renders[renders.length - 1];
    expect(last.overlays).toHaveLength(31);
    for (const overlay of last.overlays) {
      expect(overlay.kind).toBe("error");
      expect(overlay.text).toBe("翻译失败");
    }

    await controller.whenIdle();
  });
});

// ---------------------------------------------------------------------------
// 取消
// ---------------------------------------------------------------------------

describe("自动翻译 — 取消在途的流", () => {
  test("切换标签页时在途的流被中止", async () => {
    const world = new FakeWorld();
    // 第一个请求单元挂在中止上；切换过去的那个文件正常跑完。
    world.behaviors = [(lines, signal) => hang(signal), (lines) => yieldAll(lines)];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    expect(world.signals[0].aborted).toBe(false);

    events.activeHandler!(fakeDocument(DOC_B));
    await flush();

    expect(world.signals[0].aborted).toBe(true);

    await controller.whenIdle();
  });

  test("编辑时在途的流被中止", async () => {
    const world = new FakeWorld();
    world.behaviors = [(lines, signal) => hang(signal), (lines) => yieldAll(lines)];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    events.documentHandler!(fakeDocument(DOC_A), [0]);
    await flush();

    expect(world.signals[0].aborted).toBe(true);

    await controller.whenIdle();
    // 防抖重译的定时器还没到：丢掉它，别让测试结束后还在跑。
    controller.dispose();
  });

  test("关闭自动翻译时在途的流被中止", async () => {
    const world = new FakeWorld();
    world.behaviors = [(lines, signal) => hang(signal), (lines) => yieldAll(lines)];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    // 关掉自动翻译。
    world.settings = { ...DEFAULT_SETTINGS, enabled: false };
    events.settingsHandler!(["vstranslate.autoTranslate"]);
    await flush();

    expect(world.signals[0].aborted).toBe(true);

    await controller.whenIdle();
  });

  test("关闭文档时在途的流被中止", async () => {
    const world = new FakeWorld();
    world.behaviors = [(lines, signal) => hang(signal)];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    events.closeHandler!(DOC_A);
    await flush();

    expect(world.signals[0].aborted).toBe(true);

    await controller.whenIdle();
  });

  test("更改使翻译失效的设置时在途的流被中止", async () => {
    const world = new FakeWorld();
    world.behaviors = [(lines, signal) => hang(signal)];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    events.settingsHandler!(["vstranslate.ollamaModel"]);
    await flush();

    expect(world.signals[0].aborted).toBe(true);

    await controller.whenIdle();
  });

  test("取消之后到达的译文不再贴到编辑器上", async () => {
    const world = new FakeWorld();
    // 第一个请求单元在中止之后才产出译文；切换过去的文件正常跑完。
    world.behaviors = [
      (lines, signal) => yieldAfterAbort(lines, signal),
      (lines) => yieldAll(lines),
    ];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    events.activeHandler!(fakeDocument(DOC_B));
    await flush();

    // 迟到的译文没有渲染出来。
    expect(everRendered(world, DOC_A, "迟到译文0")).toBe(false);

    await controller.whenIdle();
  });

  test("取消不是失败：被取消的行不标翻译失败", async () => {
    const world = new FakeWorld();
    world.behaviors = [(lines, signal) => hang(signal), (lines) => yieldAll(lines)];
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(
      world,
      events,
      new FakeCache(),
      extractorOf(commentLines(2))
    );
    await flush();

    events.activeHandler!(fakeDocument(DOC_B));
    await flush();

    // 取消不是失败：被取消的行没有变成翻译失败，也不再停在「翻译中」上 ——
    // 流已经被中止，不会再有译文来替换它，占位被撤掉。
    expect(lastOverlayAt(world, DOC_A, 0)).toBeUndefined();
    expect(lastOverlayAt(world, DOC_A, 1)).toBeUndefined();
    expect(everRendered(world, DOC_A, "翻译失败")).toBe(false);

    await controller.whenIdle();
  });
});
