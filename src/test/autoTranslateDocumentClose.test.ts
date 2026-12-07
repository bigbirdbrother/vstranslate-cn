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
  AutoTranslateRequestUnit,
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

function fakeDocument(uri: string): AutoTranslateDocument {
  return {
    uri,
    scheme: "file",
    languageId: "typescript",
    lineCount: 1000,
    lineAt: (line: number) => ({ text: `// line ${line}` }),
  };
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

/** 记录控制器对外发出的每一次调用。 */
class FakeWorld {
  readonly clock = new FakeClock();
  readonly translateCalls: { line: number; text: string }[][] = [];
  readonly rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  readonly cleared: string[] = [];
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
    clearOverlays: (doc) => {
      this.cleared.push(doc.uri);
    },
    getSettings: () => this.settings,
    log: (message) => { this.logs.push(message); },
    setTimeout: (callback, ms) => this.clock.setTimeout(callback, ms),
    clearTimeout: (handle) => this.clock.clearTimeout(handle),
  };

  /** 让第 index 个挂起的请求返回。 */
  complete(index: number): void {
    const entry = this.pending[index];
    if (!entry) {
      throw new Error(`第 ${index} 个请求不存在`);
    }
    entry.resolve(entry.lines.map((l) => ({ line: l.line, text: `译文${l.line}` })));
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

  /** 模拟一次编辑。 */
  edit(doc: AutoTranslateDocument, line: number): void {
    if (!this.documentHandler) {
      throw new Error("控制器没有订阅文档变化事件");
    }
    this.documentHandler(doc, [line]);
  }

  /** 模拟文档关闭。 */
  close(uri: string): void {
    if (!this.closeHandler) {
      throw new Error("控制器没有订阅文档关闭事件");
    }
    this.closeHandler(uri);
  }
}

/** 只把以 // 开头的行当注释行（正文去掉前缀）。 */
function commentExtractor(lines: { line: number; text: string }[]): LineExtractor {
  return { extract: () => singleLineUnits(lines) };
}

/** 让挂起的 promise 链跑完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

/** 某文件的所有渲染次数。 */
function renderCountOf(world: FakeWorld, uri: string): number {
  return world.rendered.filter((r) => r.uri === uri).length;
}

// ---------------------------------------------------------------------------
// 文档关闭
// ---------------------------------------------------------------------------

describe("自动翻译 — 文档关闭后不再持有该文档", () => {
  test("文档关闭后不再渲染该文档的行内浮层", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      commentExtractor([{ line: 0, text: "注释0" }, { line: 1, text: "注释1" }]),
      cache
    );
    controller.start();
    await controller.whenIdle();

    expect(renderCountOf(world, DOC_A)).toBeGreaterThan(0);

    // 文档关闭。
    events.close(DOC_A);
    const rendersBefore = renderCountOf(world, DOC_A);

    // 之后的重渲染不再碰这个文档。
    controller.refreshOverlayTexts();
    expect(renderCountOf(world, DOC_A)).toBe(rendersBefore);
  });

  test("文档关闭后不再为它清除行内浮层", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      commentExtractor([{ line: 0, text: "注释0" }]),
      cache
    );
    controller.start();
    await controller.whenIdle();

    events.close(DOC_A);

    // 改模型会让翻译条件失效：已关闭的文档不再被清除。
    events.settingsHandler!(["vstranslate.ollamaModel"]);

    expect(world.cleared).toEqual([]);
  });

  test("文档关闭后待执行的重译不会把它带回来", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    const events = new FakeEvents();
    const doc = fakeDocument(DOC_A);
    events.activeDocument = doc;

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      commentExtractor([{ line: 0, text: "注释0" }]),
      cache
    );
    controller.start();
    await controller.whenIdle();

    const callsBefore = world.translateCalls.length;

    // 编辑 → 安排一次防抖重译；文档在重译之前关闭。
    events.edit(doc, 0);
    const rendersBefore = renderCountOf(world, DOC_A);
    events.close(DOC_A);

    // 防抖时间过去：关闭的文档不会再被翻译。
    world.clock.advance(1500);
    await flush();

    expect(world.translateCalls).toHaveLength(callsBefore);
    expect(renderCountOf(world, DOC_A)).toBe(rendersBefore);
  });

  test("提取待译行期间文档被关闭，不再发请求也不渲染", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    // 提取待译行挂起：文档在提取完成之前被关闭。
    let releaseExtraction: (units: AutoTranslateRequestUnit[]) => void = () => { /* 未释放 */ };
    const extractor: LineExtractor = {
      extract: () => new Promise((resolve) => { releaseExtraction = resolve; }),
    };

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractor,
      cache
    );
    controller.start();
    await flush();

    // 文档在提取还没回来时关闭。
    events.close(DOC_A);
    const rendersBefore = renderCountOf(world, DOC_A);

    // 提取这时才回来。
    releaseExtraction(singleLineUnits([{ line: 0, text: "注释0" }]));
    await flush();

    expect(world.translateCalls).toHaveLength(0);
    expect(renderCountOf(world, DOC_A)).toBe(rendersBefore);
  });
});
