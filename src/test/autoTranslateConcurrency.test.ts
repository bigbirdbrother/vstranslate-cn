import { AutoTranslateController } from "../autoTranslate/controller";
import { groupedUnits } from "./helpers/requestUnits";
import { OllamaConnectionError } from "../ollamaErrors";
import type {
  AutoTranslateEventSource,
  AutoTranslatePorts,
  LineExtractor,
  TranslationCache,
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

/** 空缓存：既有测试不关心翻译缓存的行为。 */
const emptyCache: TranslationCache = {
  get: () => undefined,
  set: () => { /* 不记录 */ },
  clear: () => { /* 不记录 */ },
};

/**
 * 可控的假计时器：只有显式推进虚拟时间才会触发回调，因此间隔相关的断言
 * 是确定性的，不依赖真实 sleep。
 */
class FakeClock {
  private current = 0;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; cb: () => void }>();
  /** 控制器通过端口注册过的计时器次数。 */
  timerCalls = 0;

  readonly setTimeout = (cb: () => void, ms: number): unknown => {
    this.timerCalls += 1;
    const id = ++this.seq;
    this.timers.set(id, { at: this.current + Math.max(0, ms), cb });
    return id;
  };

  readonly clearTimeout = (handle: unknown): void => {
    if (typeof handle === "number") { this.timers.delete(handle); }
  };

  /** 当前虚拟时间。 */
  get now(): number { return this.current; }

  /** 推进虚拟时间：触发到期回调，并让挂起的 promise 链跑完。 */
  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    for (;;) {
      let dueId: number | undefined;
      let dueAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at > target) { continue; }
        if (dueId === undefined || timer.at < dueAt || (timer.at === dueAt && id < dueId)) {
          dueId = id;
          dueAt = timer.at;
        }
      }
      if (dueId === undefined) { break; }

      const timer = this.timers.get(dueId)!;
      this.timers.delete(dueId);
      this.current = timer.at;
      timer.cb();
      await this.flush();
    }
    this.current = target;
    await this.flush();
  }

  /** 让微任务队列（promise 链）跑完。 */
  private async flush(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
  }
}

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

/** 记录控制器对外发出的每一次调用，并统计同时在途的请求数。 */
class FakeWorld {
  readonly clock = new FakeClock();
  readonly calls: { line: number; text: string }[][] = [];
  readonly rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  readonly logs: string[] = [];
  /** 每次派发的虚拟时刻，按请求顺序记录。 */
  readonly dispatchTimes: number[] = [];
  /** 同时在途的请求数峰值。 */
  maxInFlight = 0;
  settings: AutoTranslateSettings = { ...DEFAULT_SETTINGS };
  /** false 时请求挂起，由测试手动决定何时返回。 */
  autoComplete = true;
  /** 翻译端口统一抛出的错误（连接错误测试用）。 */
  failWith: Error | undefined;

  private inFlight = 0;
  private readonly pending: { done?: () => void }[] = [];

  ports: AutoTranslatePorts = {
    translate: (lines) => {
      this.calls.push(lines);
      this.dispatchTimes.push(this.clock.now);
      if (this.failWith) {
        const error = this.failWith;
        // 失败的流：迭代一开始就抛错。
        return (async function* () {
          throw error;
        })();
      }
      const result = this.autoComplete
        ? Promise.resolve(lines.map((l) => ({ line: l.line, text: `译文${l.line}` })))
        : new Promise<{ line: number; text: string }[]>((resolve) => {
            this.inFlight += 1;
            this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
            const entry: { done?: () => void } = {};
            entry.done = () => {
              if (!entry.done) { return; }
              entry.done = undefined;
              this.inFlight -= 1;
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
    clearOverlays: () => { /* 自动翻译不主动清除 */ },
    getSettings: () => this.settings,
    log: (message) => { this.logs.push(message); },
    setTimeout: this.clock.setTimeout,
    clearTimeout: this.clock.clearTimeout,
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

/** 可手动触发的活动编辑器事件源。 */
class FakeEvents {
  activeDocument: AutoTranslateDocument | undefined;

  getActiveDocument = (): AutoTranslateDocument | undefined => this.activeDocument;

  onDidChangeActiveDocument = (): { dispose(): void } => ({ dispose: () => { /* 无需处理 */ } });

  onDidChangeDocument = (): { dispose(): void } => ({ dispose: () => { /* 后续票处理编辑事件 */ } });

  onDidChangeSettings = (): { dispose(): void } => ({ dispose: () => { /* 后续票处理配置变化 */ } });

  onDidCloseDocument = (): { dispose(): void } => ({ dispose: () => { /* 后续票处理文档关闭 */ } });

  asSource(): AutoTranslateEventSource {
    return this;
  }
}

/** 测试替身里的请求单元大小（真实切分由提取器决定）。 */
const UNIT_SIZE = 30;

/** 生成 count 条注释行。 */
function commentLines(count: number): { line: number; text: string }[] {
  return Array.from({ length: count }, (_, i) => ({ line: i, text: `注释${i}` }));
}

function extractorOf(lines: { line: number; text: string }[]): LineExtractor {
  return { extract: () => groupedUnits(lines, UNIT_SIZE) };
}

/** 启动控制器并返回「队列跑完」的 promise（需要测试手动推进假计时器）。 */
function startController(
  world: FakeWorld,
  lines: { line: number; text: string }[]
): Promise<void> {
  const events = new FakeEvents();
  events.activeDocument = fakeDocument();
  const controller = new AutoTranslateController(
    world.ports,
    events.asSource(),
    extractorOf(lines),
    emptyCache
  );
  controller.start();
  return controller.whenIdle();
}

/** 按行号取出某次渲染里的浮层。 */
function overlayAt(
  render: { overlays: AutoTranslateOverlay[] },
  line: number
): AutoTranslateOverlay | undefined {
  return render.overlays.find((o) => o.line === line);
}

/** 最后一次渲染。 */
function lastRender(world: FakeWorld): { overlays: AutoTranslateOverlay[] } {
  return world.rendered[world.rendered.length - 1];
}

// ---------------------------------------------------------------------------
// 并发槽位
// ---------------------------------------------------------------------------

describe("自动翻译 — 并发槽位", () => {
  test("并发为 1 时同一时刻只有一个请求在途", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;

    const done = startController(world, commentLines(65));
    await world.clock.advance(0);

    expect(world.calls).toHaveLength(1);
    expect(world.maxInFlight).toBe(1);

    world.complete(0);
    await world.clock.advance(0);

    // 上一块返回后才派发下一块：始终串行。
    expect(world.calls).toHaveLength(2);
    expect(world.maxInFlight).toBe(1);
    expect(world.calls[1][0]).toEqual({ line: 30, text: "注释30" });

    world.complete(1);
    await world.clock.advance(0);
    expect(world.calls).toHaveLength(3);

    world.complete(2);
    await world.clock.advance(0);
    await done;
  });

  test("并发为 2 时最多两个请求同时在途", async () => {
    const world = new FakeWorld();
    world.settings = { ...world.settings, concurrency: 2 };
    world.autoComplete = false;

    const done = startController(world, commentLines(65));
    await world.clock.advance(0);

    expect(world.calls).toHaveLength(2);
    expect(world.maxInFlight).toBe(2);
    // 派发顺序仍是从上到下。
    expect(world.calls[0][0]).toEqual({ line: 0, text: "注释0" });
    expect(world.calls[1][0]).toEqual({ line: 30, text: "注释30" });

    world.complete(0);
    world.complete(1);
    await world.clock.advance(0);

    // 槽位空出后补上最后一块。
    expect(world.calls).toHaveLength(3);
    world.complete(2);
    await world.clock.advance(0);
    await done;
  });

  test("并发为 2 时乱序完成也各自替换本块的占位", async () => {
    const world = new FakeWorld();
    world.settings = { ...world.settings, concurrency: 2 };
    world.autoComplete = false;

    const done = startController(world, commentLines(65));
    await world.clock.advance(0);
    expect(world.calls).toHaveLength(2);

    // 第二块先返回。
    world.complete(1);
    await world.clock.advance(0);

    const afterSecond = lastRender(world);
    expect(overlayAt(afterSecond, 0)).toEqual({ line: 0, text: "翻译中", kind: "translating" });
    expect(overlayAt(afterSecond, 30)).toEqual({ line: 30, text: "译文30", kind: "translation" });
    expect(overlayAt(afterSecond, 59)).toEqual({ line: 59, text: "译文59", kind: "translation" });
    expect(overlayAt(afterSecond, 60)).toEqual({ line: 60, text: "翻译中", kind: "translating" });

    // 第一块后返回：两块各自替换自己的占位。
    world.complete(0);
    await world.clock.advance(0);

    const afterFirst = lastRender(world);
    expect(overlayAt(afterFirst, 0)).toEqual({ line: 0, text: "译文0", kind: "translation" });
    expect(overlayAt(afterFirst, 29)).toEqual({ line: 29, text: "译文29", kind: "translation" });
    expect(overlayAt(afterFirst, 30)).toEqual({ line: 30, text: "译文30", kind: "translation" });

    // 槽位空出后继续派发剩下的块。
    expect(world.calls).toHaveLength(3);
    world.complete(2);
    await world.clock.advance(0);
    await done;

    const final = lastRender(world);
    expect(overlayAt(final, 64)).toEqual({ line: 64, text: "译文64", kind: "translation" });
  });
});

// ---------------------------------------------------------------------------
// 请求间隔
// ---------------------------------------------------------------------------

describe("自动翻译 — 请求间隔", () => {
  test("相邻两次派发之间等待配置的毫秒数", async () => {
    const world = new FakeWorld();
    world.settings = { ...world.settings, concurrency: 1, requestIntervalMs: 50 };

    const done = startController(world, commentLines(65));
    await world.clock.advance(0);

    // 第一块立即派发。
    expect(world.calls).toHaveLength(1);
    expect(world.dispatchTimes).toEqual([0]);

    // 还没到间隔时间，不派发下一块。
    await world.clock.advance(49);
    expect(world.calls).toHaveLength(1);

    // 到达 50ms，第二块才派发。
    await world.clock.advance(1);
    expect(world.calls).toHaveLength(2);
    expect(world.dispatchTimes).toEqual([0, 50]);

    await world.clock.advance(50);
    expect(world.dispatchTimes).toEqual([0, 50, 100]);

    await done;
  });

  test("间隔为 0 时不额外等待", async () => {
    const world = new FakeWorld();
    world.settings = { ...world.settings, concurrency: 1, requestIntervalMs: 0 };

    const done = startController(world, commentLines(65));
    await world.clock.advance(0);

    expect(world.calls).toHaveLength(3);
    // 没有额外等待：控制器一次计时器都没注册。
    expect(world.clock.timerCalls).toBe(0);

    await done;
  });
});

// ---------------------------------------------------------------------------
// 并发下的连接错误
// ---------------------------------------------------------------------------

describe("自动翻译 — 并发下的连接错误", () => {
  test("连接错误中止整个队列，剩余行标为失败", async () => {
    const world = new FakeWorld();
    world.settings = { ...world.settings, concurrency: 2 };
    world.failWith = new OllamaConnectionError("Connection failed: connect ECONNREFUSED");

    const done = startController(world, commentLines(65));
    await world.clock.advance(0);
    await done;

    // 连不上时不再继续派发。
    expect(world.calls.length).toBeLessThanOrEqual(2);

    const final = lastRender(world);
    expect(final.overlays).toHaveLength(65);
    for (const overlay of final.overlays) {
      expect(overlay.kind).toBe("error");
      expect(overlay.text).toBe("翻译失败");
      expect(overlay.error).toBe("Connection failed: connect ECONNREFUSED");
    }

    expect(world.logs.join("\n")).toContain("Connection failed: connect ECONNREFUSED");
  });
});
