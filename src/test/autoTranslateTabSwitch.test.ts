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

/** 记录控制器对外发出的每一次调用；请求默认挂起，由测试手动放行。 */
class FakeWorld {
  readonly calls: { line: number; text: string }[][] = [];
  readonly rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  readonly logs: string[] = [];
  settings: AutoTranslateSettings = { ...DEFAULT_SETTINGS };
  /** false 时请求挂起，由测试手动决定何时返回。 */
  autoComplete = true;

  private readonly pending: { done?: () => void }[] = [];

  ports: AutoTranslatePorts = {
    translate: (lines) => {
      this.calls.push(lines);
      const result = this.autoComplete
        ? Promise.resolve(lines.map((l) => ({ line: l.line, text: `译文${l.line}` })))
        : new Promise<{ line: number; text: string }[]>((resolve) => {
            const entry: { done?: () => void } = {};
            entry.done = () => {
              if (!entry.done) { return; }
              entry.done = undefined;
              resolve(lines.map((l) => ({ line: l.line, text: `译文${l.line}` })));
            };
            this.pending.push(entry);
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
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  /** 让第 index 个请求返回（按派发顺序编号）。 */
  complete(index: number): void {
    const entry = this.pending[index];
    if (!entry || !entry.done) {
      throw new Error(`第 ${index} 个请求不存在或已经返回`);
    }
    entry.done();
  }
}

/** 假翻译缓存：键是「URI + 行号 + 行内容」本身。 */
class FakeCache implements TranslationCache {
  private readonly entries = new Map<string, string>();

  private static key(uri: string, line: number, content: string): string {
    return `${uri}\n${line}\n${content}`;
  }

  get(key: TranslationCacheKey): string | undefined {
    return this.entries.get(FakeCache.key(key.uri, key.line, key.content));
  }

  set(key: TranslationCacheKey, translation: string): void {
    this.entries.set(FakeCache.key(key.uri, key.line, key.content), translation);
  }

  clear(): void {
    this.entries.clear();
  }
}

/** 可手动触发的活动编辑器事件源。 */
class FakeEvents {
  activeDocument: AutoTranslateDocument | undefined;
  handler: ((doc: AutoTranslateDocument | undefined) => void) | undefined;

  getActiveDocument = (): AutoTranslateDocument | undefined => this.activeDocument;

  onDidChangeActiveDocument = (
    callback: (doc: AutoTranslateDocument | undefined) => void
  ): { dispose(): void } => {
    this.handler = callback;
    return { dispose: () => { this.handler = undefined; } };
  };

  onDidChangeDocument = (): { dispose(): void } => ({ dispose: () => { /* 后续票处理编辑事件 */ } });

  onDidChangeSettings = (): { dispose(): void } => ({ dispose: () => { /* 后续票处理配置变化 */ } });

  onDidCloseDocument = (): { dispose(): void } => ({ dispose: () => { /* 后续票处理文档关闭 */ } });

  asSource(): AutoTranslateEventSource {
    return this;
  }
}

/** 让挂起的 promise 链跑完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

/** 测试替身里的请求单元大小（真实切分由提取器决定）。 */
const UNIT_SIZE = 30;

/** 生成某个文件的注释行。 */
function linesOf(prefix: string, count: number): { line: number; text: string }[] {
  return Array.from({ length: count }, (_, i) => ({ line: i, text: `${prefix}注释${i}` }));
}

/** 按原文前缀筛出某个文件发出的请求。 */
function callsOf(world: FakeWorld, prefix: string): { line: number; text: string }[][] {
  return world.calls.filter((call) => call.length > 0 && call[0].text.startsWith(prefix));
}

/** 某文件最后一次渲染。 */
function lastRenderOf(
  world: FakeWorld,
  uri: string
): { uri: string; overlays: AutoTranslateOverlay[] } {
  const renders = world.rendered.filter((r) => r.uri === uri);
  return renders[renders.length - 1];
}

/** 按行号取出某次渲染里的浮层。 */
function overlayAt(
  render: { overlays: AutoTranslateOverlay[] },
  line: number
): AutoTranslateOverlay | undefined {
  return render.overlays.find((o) => o.line === line);
}

// ---------------------------------------------------------------------------
// 切换标签页
// ---------------------------------------------------------------------------

describe("自动翻译 — 切换标签页的队列行为", () => {
  test("切换标签页后不再为上一个文件派发新的块", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const linesA = linesOf("A", 65);
    const linesB = linesOf("B", 2);
    const extractor: LineExtractor = {
      extract: (doc) => groupedUnits(doc.uri === DOC_A ? linesA : linesB, UNIT_SIZE),
    };

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractor,
      cache
    );
    controller.start();
    await flush();

    // A 的第一块已经派发出去，其余块还在排队。
    expect(callsOf(world, "A")).toHaveLength(1);

    // 切到 B。
    events.handler!(fakeDocument(DOC_B));
    await flush();

    // A 不再派发新块；B 立即开始。
    expect(callsOf(world, "A")).toHaveLength(1);
    expect(callsOf(world, "B")).toHaveLength(1);
  });

  test("在途请求跑完后结果写进翻译缓存，但不再更新该文件的浮层", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const linesA = linesOf("A", 65);
    const linesB = linesOf("B", 2);
    const extractor: LineExtractor = {
      extract: (doc) => groupedUnits(doc.uri === DOC_A ? linesA : linesB, UNIT_SIZE),
    };

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractor,
      cache
    );
    controller.start();
    await flush();

    // 切到 B，A 的在途请求继续跑。
    events.handler!(fakeDocument(DOC_B));
    await flush();

    // A 的在途块返回。
    world.complete(0);
    await flush();

    // 结果写进了翻译缓存。
    expect(cache.get({ uri: DOC_A, line: 0, content: "A注释0" })).toBe("译文0");
    expect(cache.get({ uri: DOC_A, line: 29, content: "A注释29" })).toBe("译文29");

    // 在途块跑完后也不为 A 派发新块。
    expect(callsOf(world, "A")).toHaveLength(1);

    // 切换标签页中止了在途的流：占位被撤掉（不会再有译文来替换它们），
    // 之后到达的译文只写进翻译缓存，不再贴到编辑器上。
    const render = lastRenderOf(world, DOC_A);
    expect(overlayAt(render, 0)).toBeUndefined();
    expect(overlayAt(render, 29)).toBeUndefined();
  });

  test("切换标签页后已经收到译文的行保留译文", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const linesA = linesOf("A", 65);
    const linesB = linesOf("B", 2);
    const extractor: LineExtractor = {
      extract: (doc) => groupedUnits(doc.uri === DOC_A ? linesA : linesB, UNIT_SIZE),
    };

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractor,
      cache
    );
    controller.start();
    await flush();

    // A 的第一个块跑完：它的行显示译文。
    world.complete(0);
    await flush();
    expect(overlayAt(lastRenderOf(world, DOC_A), 0)).toEqual({
      line: 0, text: "译文0", kind: "translation",
    });

    // 切到 B：A 的运行被取消（第二个块被中止）。
    events.handler!(fakeDocument(DOC_B));
    await flush();

    const render = lastRenderOf(world, DOC_A);
    // 已经收到译文的行保留译文。
    expect(overlayAt(render, 0)).toEqual({ line: 0, text: "译文0", kind: "translation" });
    expect(overlayAt(render, 29)).toEqual({ line: 29, text: "译文29", kind: "translation" });
    // 被中止的块等不到译文了：占位被撤掉，不悬着。
    expect(overlayAt(render, 30)).toBeUndefined();
  });

  test("切换标签页后未派发行与被中止的在途行的占位都被撤掉", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const linesA = linesOf("A", 40);
    const linesB = linesOf("B", 2);
    const extractor: LineExtractor = {
      extract: (doc) => groupedUnits(doc.uri === DOC_A ? linesA : linesB, UNIT_SIZE),
    };

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractor,
      cache
    );
    controller.start();
    await flush();

    // A 的第一块（0-29 行）已经派发出去，第二块（30-39 行）还在排队。
    expect(callsOf(world, "A")).toHaveLength(1);

    // 切到 B：A 的队列被取消。
    events.handler!(fakeDocument(DOC_B));
    await flush();

    const render = lastRenderOf(world, DOC_A);

    // 未派发的块不会再有译文：它们的翻译中占位被撤掉，不再悬着。
    expect(overlayAt(render, 30)).toBeUndefined();
    expect(overlayAt(render, 39)).toBeUndefined();

    // 在途的块被中止：也不会再有译文了，它的占位同样被撤掉。
    expect(overlayAt(render, 0)).toBeUndefined();
  });

  test("切回文件时缓存命中的行直接显示，其余行重新入队", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const linesA = linesOf("A", 65);
    const linesB = linesOf("B", 2);
    const extractor: LineExtractor = {
      extract: (doc) => groupedUnits(doc.uri === DOC_A ? linesA : linesB, UNIT_SIZE),
    };

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractor,
      cache
    );
    controller.start();
    await flush();

    // 切到 B，让 A 的第一块跑完并进缓存。
    events.handler!(fakeDocument(DOC_B));
    await flush();
    world.complete(0);
    await flush();

    // A 的队列已被取消：第一块跑完后不再为 A 派发新块。
    expect(callsOf(world, "A")).toHaveLength(1);

    // B 的请求也跑完（切换回 A 之前 B 要先空出来）。
    world.complete(1);
    await flush();

    // 切回 A。
    events.handler!(fakeDocument(DOC_A));
    await flush();

    // 缓存命中的 30 行直接显示译文，没有翻译中占位。
    const render = lastRenderOf(world, DOC_A);
    expect(overlayAt(render, 0)).toEqual({ line: 0, text: "译文0", kind: "translation" });
    expect(overlayAt(render, 29)).toEqual({ line: 29, text: "译文29", kind: "translation" });
    // 其余行重新排队。
    expect(overlayAt(render, 30)).toEqual({ line: 30, text: "翻译中", kind: "translating" });

    // 重新入队的只有没缓存的那部分行。
    const queued = callsOf(world, "A")[1];
    expect(queued.map((l) => l.line)).toEqual([
      30, 31, 32, 33, 34, 35, 36, 37, 38, 39,
      40, 41, 42, 43, 44, 45, 46, 47, 48, 49,
      50, 51, 52, 53, 54, 55, 56, 57, 58, 59,
    ]);

    // 缓存命中的行不再发请求：切回 A 一共只多发了一个请求。
    expect(callsOf(world, "A")).toHaveLength(2);
  });
});
