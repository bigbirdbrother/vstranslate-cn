import { AutoTranslateController } from "../autoTranslate/controller";
import { groupedUnits } from "./helpers/requestUnits";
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

const DOC_URI = "file:///workspace/a.ts";

/** 可变的假文档：改 lines 就等于编辑了文件。 */
class FakeDocument implements AutoTranslateDocument {
  constructor(readonly uri: string, public lines: string[]) {}

  get scheme(): string { return "file"; }

  get languageId(): string { return "typescript"; }

  get lineCount(): number { return this.lines.length; }

  lineAt(line: number): { text: string } {
    return { text: this.lines[line] ?? "" };
  }
}

/** 假计时器：测试手动推进时间，不真实 sleep。 */
class FakeClock {
  private now = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();

  setTimeout = (callback: () => void, ms: number): unknown => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { at: this.now + ms, callback });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    if (typeof handle === "number") { this.timers.delete(handle); }
  };

  /** 推进时间，并触发所有到期的定时器。 */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let dueId: number | undefined;
      let dueAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < dueAt) {
          dueId = id;
          dueAt = timer.at;
        }
      }
      if (dueId === undefined) { break; }
      const timer = this.timers.get(dueId)!;
      this.timers.delete(dueId);
      this.now = timer.at;
      timer.callback();
    }
    this.now = target;
  }
}

/** 记录控制器对外发出的每一次调用；请求默认挂起时由测试手动放行。 */
class FakeWorld {
  readonly clock = new FakeClock();
  readonly translateCalls: { line: number; text: string }[][] = [];
  readonly rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  readonly logs: string[] = [];
  settings: AutoTranslateSettings = { ...DEFAULT_SETTINGS };
  /** false 时请求挂起，由测试手动决定何时返回。 */
  autoComplete = true;

  private readonly pending: {
    resolve: (result: { line: number; text: string }[]) => void;
    lines: { line: number; text: string }[];
  }[] = [];

  ports: AutoTranslatePorts = {
    translate: (lines) => {
      this.translateCalls.push(lines);
      const result = this.autoComplete
        ? Promise.resolve(lines.map((l) => ({ line: l.line, text: `译文${l.line}` })))
        : new Promise<{ line: number; text: string }[]>((resolve) => {
            this.pending.push({ resolve, lines });
          });
      // 流式端口：请求的结果一行一行产出。
      return (async function* () {
        for (const item of await result) {
          yield item;
        }
      })();
    },
    renderOverlays: (doc, overlays) => {
      this.rendered.push({ uri: doc.uri, overlays });
    },
    clearOverlays: () => { /* 本票不涉及 */ },
    getSettings: () => this.settings,
    log: (message) => { this.logs.push(message); },
    setTimeout: (callback, ms) => this.clock.setTimeout(callback, ms),
    clearTimeout: (handle) => this.clock.clearTimeout(handle),
  };

  /** 让第 index 个挂起的请求返回。 */
  complete(index: number): void {
    const entry = this.pending[index];
    if (!entry) {
      throw new Error(`第 ${index} 个请求不存在或已经返回`);
    }
    entry.resolve(entry.lines.map((l) => ({ line: l.line, text: `译文${l.line}` })));
  }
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
    this.sets.push({ uri: key.uri, line: key.line, content: key.content, translation });
  }

  clear(): void {
    this.entries.clear();
  }
}

/** 可手动触发的活动编辑器 / 文档变化事件源。 */
class FakeEvents {
  activeDocument: AutoTranslateDocument | undefined;
  activeHandler: ((doc: AutoTranslateDocument | undefined) => void) | undefined;
  documentHandler:
    | ((doc: AutoTranslateDocument, changedLines: readonly number[]) => void)
    | undefined;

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

  onDidChangeSettings = (): { dispose(): void } => ({ dispose: () => { /* 本票不涉及 */ } });

  onDidCloseDocument = (): { dispose(): void } => ({ dispose: () => { /* 本票不涉及 */ } });

  asSource(): AutoTranslateEventSource {
    return this;
  }

  /** 模拟一次编辑：改内容并触发文档变化事件。 */
  edit(doc: FakeDocument, line: number, newText: string): void {
    doc.lines[line] = newText;
    if (!this.documentHandler) {
      throw new Error("控制器没有订阅文档变化事件");
    }
    this.documentHandler(doc, [line]);
  }
}

/** 测试替身里的请求单元大小（真实切分由提取器决定）。 */
const UNIT_SIZE = 30;

/** 只把以 // 开头的行当注释行（正文去掉前缀）。 */
function commentExtractor(): LineExtractor {
  return {
    extract: (doc) => {
      const lines: { line: number; text: string }[] = [];
      for (let i = 0; i < doc.lineCount; i += 1) {
        const text = doc.lineAt(i).text;
        if (text.startsWith("//")) {
          lines.push({ line: i, text: text.slice(3) });
        }
      }
      return groupedUnits(lines, UNIT_SIZE);
    },
  };
}

/** 让挂起的 promise 链跑完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

/** 某文件最后一次渲染里的某一行浮层。 */
function lastOverlayAt(
  world: FakeWorld,
  uri: string,
  line: number
): AutoTranslateOverlay | undefined {
  const renders = world.rendered.filter((r) => r.uri === uri);
  const last = renders[renders.length - 1];
  return last?.overlays.find((o) => o.line === line);
}

/** 某文件的所有渲染里是否出现过指定文案。 */
function everRendered(world: FakeWorld, uri: string, text: string): boolean {
  return world.rendered
    .filter((r) => r.uri === uri)
    .some((r) => r.overlays.some((o) => o.text === text));
}

// ---------------------------------------------------------------------------
// 编辑防抖重译
// ---------------------------------------------------------------------------

describe("自动翻译 — 编辑防抖重译", () => {
  test("编辑后受影响行立刻换成翻译中占位", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    const events = new FakeEvents();
    const doc = new FakeDocument(DOC_URI, ["// 注释0", "// 注释1"]);
    events.activeDocument = doc;

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      commentExtractor(),
      cache
    );
    controller.start();
    await controller.whenIdle();

    // 初次翻译：两行都是译文。
    expect(lastOverlayAt(world, DOC_URI, 0)).toEqual({
      line: 0, text: "译文0", kind: "translation",
    });
    expect(lastOverlayAt(world, DOC_URI, 1)).toEqual({
      line: 1, text: "译文1", kind: "translation",
    });

    // 编辑第 1 行。
    events.edit(doc, 1, "// 改过的注释1");

    // 受影响行立刻换成翻译中占位（不等防抖）。
    expect(lastOverlayAt(world, DOC_URI, 1)).toEqual({
      line: 1, text: "翻译中", kind: "translating",
    });
    // 没被编辑的行保持译文。
    expect(lastOverlayAt(world, DOC_URI, 0)).toEqual({
      line: 0, text: "译文0", kind: "translation",
    });
  });

  test("编辑取消该文件未派发的块", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    const doc = new FakeDocument(
      DOC_URI,
      Array.from({ length: 65 }, (_, i) => `// 注释${i}`)
    );
    events.activeDocument = doc;

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      commentExtractor(),
      cache
    );
    controller.start();
    await flush();

    // 第 1 块已派发出去。
    expect(world.translateCalls).toHaveLength(1);

    // 第 1 块跑完 → 第 2 块派发出去。
    world.complete(0);
    await flush();
    expect(world.translateCalls).toHaveLength(2);

    // 编辑文件：第 2 块还在途，没派发的第 3 块不再派发。
    events.edit(doc, 0, "// 改过的注释0");
    world.complete(1);
    await flush();

    expect(world.translateCalls).toHaveLength(2);
  });

  test("停顿 1.5 秒后触发重译，连续多次编辑只触发一次", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    const events = new FakeEvents();
    const doc = new FakeDocument(DOC_URI, ["// 注释0", "// 注释1"]);
    events.activeDocument = doc;

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      commentExtractor(),
      cache
    );
    controller.start();
    await controller.whenIdle();
    expect(world.translateCalls).toHaveLength(1);

    // 第一次编辑：防抖计时器开始计时。
    events.edit(doc, 1, "// 改过的注释1");
    world.clock.advance(1000);
    // 第二次编辑：防抖计时器重新计时。
    events.edit(doc, 1, "// 又改过的注释1");
    world.clock.advance(1000);
    await flush();

    // 两次编辑之间没有停顿够 1.5 秒：还没有重译。
    expect(world.translateCalls).toHaveLength(1);

    // 停顿够 1.5 秒：触发重译。
    world.clock.advance(500);
    await controller.whenIdle();

    expect(world.translateCalls).toHaveLength(2);
    expect(world.translateCalls[1]).toEqual([{ line: 1, text: "又改过的注释1" }]);

    // 之后不再触发第二次重译。
    world.clock.advance(5000);
    await controller.whenIdle();
    expect(world.translateCalls).toHaveLength(2);
  });

  test("在途结果的内容与当前行不一致时丢弃译文，但仍写进翻译缓存", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    const doc = new FakeDocument(DOC_URI, ["// 注释0"]);
    events.activeDocument = doc;

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      commentExtractor(),
      cache
    );
    controller.start();
    await flush();

    // 请求在途，还没有结果。
    expect(world.translateCalls).toHaveLength(1);

    // 编辑第 0 行：这一行的内容已经不是派发时的内容了。
    events.edit(doc, 0, "// 改过的注释0");

    // 在途请求返回：译文对应的是旧内容。
    world.complete(0);
    await flush();

    // 过时译文没有渲染出来，该行仍是翻译中占位。
    expect(everRendered(world, DOC_URI, "译文0")).toBe(false);
    expect(lastOverlayAt(world, DOC_URI, 0)).toEqual({
      line: 0, text: "翻译中", kind: "translating",
    });

    // 但译文仍然写进了翻译缓存（键是派发时的旧内容）。
    expect(cache.get({ uri: DOC_URI, line: 0, content: "注释0" })).toBe("译文0");
    expect(cache.sets).toEqual([
      { uri: DOC_URI, line: 0, content: "注释0", translation: "译文0" },
    ]);
  });

  test("重新提取后未变的行命中翻译缓存，不为它发请求", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    const doc = new FakeDocument(DOC_URI, ["// 注释0", "// 注释1"]);
    events.activeDocument = doc;

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      commentExtractor(),
      cache
    );
    controller.start();
    await flush();

    // 初次翻译：两行在一个请求里。
    expect(world.translateCalls).toEqual([
      [{ line: 0, text: "注释0" }, { line: 1, text: "注释1" }],
    ]);

    // 初次翻译跑完，译文进了翻译缓存。
    world.complete(0);
    await flush();

    // 只编辑第 1 行。
    events.edit(doc, 1, "// 改过的注释1");
    world.clock.advance(1500);
    await flush();

    // 重新提取后：未变的第 0 行命中缓存，不发请求；只有变化的第 1 行入队。
    expect(world.translateCalls).toHaveLength(2);
    expect(world.translateCalls[1]).toEqual([{ line: 1, text: "改过的注释1" }]);

    // 未变的行直接显示译文（不经过翻译中占位），变化的行是翻译中占位。
    expect(lastOverlayAt(world, DOC_URI, 0)).toEqual({
      line: 0, text: "译文0", kind: "translation",
    });
    expect(lastOverlayAt(world, DOC_URI, 1)).toEqual({
      line: 1, text: "翻译中", kind: "translating",
    });
  });
});
