import { AutoTranslateController } from "../autoTranslate/controller";
import { singleLineUnits } from "./helpers/requestUnits";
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

function fakeDocument(overrides: Partial<AutoTranslateDocument> = {}): AutoTranslateDocument {
  return {
    uri: "file:///workspace/a.ts",
    scheme: "file",
    languageId: "typescript",
    lineCount: 1000,
    lineAt: (line: number) => ({ text: `// line ${line}` }),
    ...overrides,
  };
}

/** 记录控制器对外发出的每一次调用。 */
class FakeWorld {
  translateCalls: { line: number; text: string }[][] = [];
  rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  cleared: string[] = [];
  logs: string[] = [];
  settings: AutoTranslateSettings = { ...DEFAULT_SETTINGS };
  translateImpl: (
    lines: { line: number; text: string }[],
    signal: AbortSignal
  ) => AsyncIterable<{ line: number; text: string }> = async function* (lines) {
    for (const l of lines) {
      yield { line: l.line, text: `译文${l.line}` };
    }
  };

  ports: AutoTranslatePorts = {
    translate: (lines, signal) => {
      this.translateCalls.push(lines);
      return this.translateImpl(lines, signal);
    },
    renderOverlays: (doc, overlays) => {
      this.rendered.push({ uri: doc.uri, overlays });
    },
    clearOverlays: (doc) => {
      this.cleared.push(doc.uri);
    },
    getSettings: () => this.settings,
    log: (message) => {
      this.logs.push(message);
    },
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

/**
 * 假翻译缓存：键是「URI + 行号 + 行内容」本身（不依赖被测模块的哈希实现），
 * 同时记录每一次写入。
 */
class FakeCache implements TranslationCache {
  readonly sets: { uri: string; line: number; content: string; translation: string }[] = [];
  private readonly entries = new Map<string, string>();

  private static key(uri: string, line: number, content: string): string {
    return `${uri}\n${line}\n${content}`;
  }

  /** 预置一条缓存条目。 */
  seed(uri: string, line: number, content: string, translation: string): void {
    this.entries.set(FakeCache.key(uri, line, content), translation);
  }

  get(key: TranslationCacheKey): string | undefined {
    return this.entries.get(FakeCache.key(key.uri, key.line, key.content));
  }

  set(key: TranslationCacheKey, translation: string): void {
    this.entries.set(FakeCache.key(key.uri, key.line, key.content), translation);
    this.sets.push({ uri: key.uri, line: key.line, content: key.content, translation });
  }

  clear(): void {
    this.entries.clear();
  }
}

/** 可手动触发的活动编辑器事件源。 */
class FakeEvents {
  activeDocument: AutoTranslateDocument | undefined;
  handler: ((doc: AutoTranslateDocument | undefined) => void) | undefined;
  settingsHandler: ((changedKeys: readonly string[]) => void) | undefined;

  getActiveDocument = (): AutoTranslateDocument | undefined => this.activeDocument;

  onDidChangeActiveDocument = (
    callback: (doc: AutoTranslateDocument | undefined) => void
  ): { dispose(): void } => {
    this.handler = callback;
    return { dispose: () => { this.handler = undefined; } };
  };

  onDidChangeDocument = (): { dispose(): void } => ({ dispose: () => { /* 后续票处理编辑事件 */ } });

  onDidChangeSettings = (
    callback: (changedKeys: readonly string[]) => void
  ): { dispose(): void } => {
    this.settingsHandler = callback;
    return { dispose: () => { this.settingsHandler = undefined; } };
  };

  onDidCloseDocument = (): { dispose(): void } => ({ dispose: () => { /* 后续票处理文档关闭 */ } });

  asSource(): AutoTranslateEventSource {
    return this;
  }
}

/** 生成 count 条注释行。 */
function commentLines(count: number): { line: number; text: string }[] {
  return Array.from({ length: count }, (_, i) => ({ line: i, text: `注释${i}` }));
}

function extractorOf(lines: { line: number; text: string }[]): LineExtractor {
  return { extract: () => singleLineUnits(lines) };
}

// ---------------------------------------------------------------------------
// 翻译缓存
// ---------------------------------------------------------------------------

describe("自动翻译 — 翻译缓存", () => {
  test("缓存命中的行直接显示译文，不经过翻译中占位", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    cache.seed("file:///workspace/a.ts", 0, "注释0", "缓存译文0");
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractorOf(commentLines(2)),
      cache
    );
    controller.start();
    await controller.whenIdle();

    // 第一帧里，命中的行已经是译文，没有翻译中占位。
    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "缓存译文0", kind: "translation" },
      { line: 1, text: "翻译中", kind: "translating" },
    ]);
  });

  test("未命中的行才进入队列，命中的行不发请求", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    cache.seed("file:///workspace/a.ts", 0, "注释0", "缓存译文0");
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractorOf(commentLines(2)),
      cache
    );
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toEqual([[{ line: 1, text: "注释1" }]]);
  });

  test("全部命中缓存时不发任何请求", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    cache.seed("file:///workspace/a.ts", 0, "注释0", "缓存译文0");
    cache.seed("file:///workspace/a.ts", 1, "注释1", "缓存译文1");
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractorOf(commentLines(2)),
      cache
    );
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toEqual([]);
    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "缓存译文0", kind: "translation" },
      { line: 1, text: "缓存译文1", kind: "translation" },
    ]);
  });

  test("翻译成功的每一行写回翻译缓存", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractorOf(commentLines(2)),
      cache
    );
    controller.start();
    await controller.whenIdle();

    expect(cache.sets).toEqual([
      { uri: "file:///workspace/a.ts", line: 0, content: "注释0", translation: "译文0" },
      { uri: "file:///workspace/a.ts", line: 1, content: "注释1", translation: "译文1" },
    ]);
    expect(cache.get({ uri: "file:///workspace/a.ts", line: 0, content: "注释0" })).toBe("译文0");
  });

  test("译文与原文相同时不写回翻译缓存", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* (lines) {
      for (const l of lines) {
        yield { line: l.line, text: l.text };
      }
    };
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractorOf(commentLines(2)),
      cache
    );
    controller.start();
    await controller.whenIdle();

    expect(cache.sets).toEqual([]);
  });

  test("行内容变化后旧译文不再命中，该行重新入队", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    cache.seed("file:///workspace/a.ts", 0, "注释0", "缓存译文0");
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    // 第二行内容变了：第一行仍是「注释0」，第二行是「改过的注释1」。
    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractorOf([
        { line: 0, text: "注释0" },
        { line: 1, text: "改过的注释1" },
      ]),
      cache
    );
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toEqual([[{ line: 1, text: "改过的注释1" }]]);
  });
});
