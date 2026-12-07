import { AutoTranslateController } from "../autoTranslate/controller";
import { oneUnit } from "./helpers/requestUnits";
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

/**
 * 逐行放行器：测试每放行一次，流才产出下一行译文。
 *
 * 放行不会丢：先放行再等待时，下一次等待直接放行。
 */
class Stepper {
  private pending = 0;
  private readonly waiting: { resolve: () => void }[] = [];

  /** 等待下一次放行；返回的句柄可以撤销这次等待。 */
  wait(): { promise: Promise<void>; cancel: () => void } {
    if (this.pending > 0) {
      this.pending -= 1;
      return { promise: Promise.resolve(), cancel: () => { /* 已经放行 */ } };
    }
    let resolve!: () => void;
    const promise = new Promise<void>((res) => { resolve = res; });
    const entry = { resolve };
    this.waiting.push(entry);
    return {
      promise,
      // 撤销等待：放弃这次放行（取消之后用得上）。
      cancel: () => {
        const index = this.waiting.indexOf(entry);
        if (index >= 0) { this.waiting.splice(index, 1); }
      },
    };
  }

  /** 放行下一步。 */
  step(): void {
    const entry = this.waiting.shift();
    if (entry) {
      entry.resolve();
      return;
    }
    this.pending += 1;
  }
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

/** 记录控制器对外发出的每一次调用。 */
class FakeWorld {
  readonly rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  readonly logs: string[] = [];
  readonly requests: { line: number; text: string }[][] = [];
  /** 端口每次收到的中止信号。 */
  readonly signals: AbortSignal[] = [];
  readonly stepper = new Stepper();
  /** 每一行产出的译文。 */
  textOf: (line: number) => string = (line) => `译文${line}`;

  ports: AutoTranslatePorts = {
    translate: (lines, signal) => {
      this.requests.push(lines);
      this.signals.push(signal);
      const stepper = this.stepper;
      const textOf = (line: number): string => this.textOf(line);
      return (async function* () {
        for (const l of lines) {
          const gate = stepper.wait();
          await Promise.race([gate.promise, aborted(signal)]);
          // 放弃这次等待：取消之后不会再有放行。
          gate.cancel();
          // 取消之后不再产出：中止的流安静地结束。
          if (signal.aborted) { return; }
          yield { line: l.line, text: textOf(l.line) };
        }
      })();
    },
    renderOverlays: (doc, overlays) => {
      this.rendered.push({ uri: doc.uri, overlays });
    },
    clearOverlays: () => { /* 本票不涉及 */ },
    getSettings: () => DEFAULT_SETTINGS,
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

  seed(uri: string, line: number, content: string, translation: string): void {
    this.entries.set(FakeCache.key(uri, line, content), translation);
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

  onDidChangeDocument = (): { dispose(): void } => ({ dispose: () => { /* 本票不涉及 */ } });

  onDidChangeSettings = (): { dispose(): void } => ({ dispose: () => { /* 本票不涉及 */ } });

  onDidCloseDocument = (): { dispose(): void } => ({ dispose: () => { /* 本票不涉及 */ } });

  asSource(): AutoTranslateEventSource {
    return this;
  }
}

/** 两行固定注释行。 */
const extractor: LineExtractor = {
  extract: () => oneUnit([
    { line: 0, text: "注释0" },
    { line: 1, text: "注释1" },
  ]),
};

/** 让挂起的 promise 链跑完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

/** 启动控制器（不等待队列跑完：译文由测试逐行放行）。 */
function start(
  world: FakeWorld,
  events: FakeEvents,
  cache: TranslationCache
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

// ---------------------------------------------------------------------------
// 逐行渲染
// ---------------------------------------------------------------------------

describe("自动翻译 — 逐行渲染", () => {
  test("每产出一行译文就重绘一次", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(world, events, new FakeCache());
    await flush();

    // 第一帧：提取完成后立刻显示翻译中占位。
    expect(world.rendered).toHaveLength(1);
    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "翻译中", kind: "translating" },
      { line: 1, text: "翻译中", kind: "translating" },
    ]);

    // 放行第一行：只换掉这一行，并重绘一次。
    world.stepper.step();
    await flush();
    expect(world.rendered).toHaveLength(2);
    expect(world.rendered[1].overlays).toEqual([
      { line: 0, text: "译文0", kind: "translation" },
      { line: 1, text: "翻译中", kind: "translating" },
    ]);

    // 放行第二行：再重绘一次。
    world.stepper.step();
    await flush();
    expect(world.rendered).toHaveLength(3);
    expect(world.rendered[2].overlays).toEqual([
      { line: 0, text: "译文0", kind: "translation" },
      { line: 1, text: "译文1", kind: "translation" },
    ]);

    await controller.whenIdle();
  });

  test("流还没产出译文时，所有行都是翻译中占位", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(world, events, new FakeCache());
    await flush();

    expect(world.requests).toHaveLength(1);
    expect(world.rendered).toHaveLength(1);
    for (const overlay of world.rendered[0].overlays) {
      expect(overlay.kind).toBe("translating");
      expect(overlay.text).toBe("翻译中");
    }

    // 放完剩余的行，让控制器回到空闲。
    world.stepper.step();
    world.stepper.step();
    await controller.whenIdle();
  });

  test("缓存命中的行立即显示译文，不发请求", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const cache = new FakeCache();
    cache.seed(DOC_A, 0, "注释0", "缓存译文0");

    const controller = start(world, events, cache);
    await flush();

    // 命中的行直接显示译文，没有翻译中占位。
    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "缓存译文0", kind: "translation" },
      { line: 1, text: "翻译中", kind: "translating" },
    ]);
    // 命中的行不发请求。
    expect(world.requests).toEqual([[{ line: 1, text: "注释1" }]]);

    // 放行那一行，让控制器回到空闲。
    world.stepper.step();
    await controller.whenIdle();
  });
});

// ---------------------------------------------------------------------------
// 逐行写翻译缓存
// ---------------------------------------------------------------------------

describe("自动翻译 — 逐行写翻译缓存", () => {
  test("每收到一行译文就写一次翻译缓存", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const cache = new FakeCache();
    const controller = start(world, events, cache);
    await flush();

    expect(cache.sets).toEqual([]);

    world.stepper.step();
    await flush();
    expect(cache.sets).toEqual([
      { uri: DOC_A, line: 0, content: "注释0", translation: "译文0" },
    ]);

    world.stepper.step();
    await flush();
    expect(cache.sets).toEqual([
      { uri: DOC_A, line: 0, content: "注释0", translation: "译文0" },
      { uri: DOC_A, line: 1, content: "注释1", translation: "译文1" },
    ]);

    await controller.whenIdle();
  });

  test("译文与原文相同时不显示浮层，也不写翻译缓存", async () => {
    const world = new FakeWorld();
    // 第 0 行的译文与原文相同。
    world.textOf = (line) => (line === 0 ? "注释0" : `译文${line}`);
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const cache = new FakeCache();
    const controller = start(world, events, cache);
    await flush();

    world.stepper.step();
    await flush();

    // 该行没有浮层，另一行仍是翻译中占位。
    expect(world.rendered[1].overlays).toEqual([
      { line: 1, text: "翻译中", kind: "translating" },
    ]);
    // 与原文相同的行不写缓存。
    expect(cache.sets).toEqual([]);

    world.stepper.step();
    await flush();
    expect(cache.sets).toEqual([
      { uri: DOC_A, line: 1, content: "注释1", translation: "译文1" },
    ]);

    await controller.whenIdle();
  });
});

// ---------------------------------------------------------------------------
// 取消
// ---------------------------------------------------------------------------

describe("自动翻译 — 取消在途的流", () => {
  test("切换标签页时在途的流被中止，未产出的行不标翻译失败", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(world, events, new FakeCache());
    await flush();

    expect(world.signals).toHaveLength(1);
    expect(world.signals[0].aborted).toBe(false);

    // 切到另一个文件：上一个文件的运行被取消。
    events.handler!(fakeDocument(DOC_B));
    await flush();

    // 在途的流被中止。
    expect(world.signals[0].aborted).toBe(true);

    // 取消不是失败：被中止的行既没有变成翻译失败，也不再停在「翻译中」上 ——
    // 流已经被中止，不会再有译文来替换它，占位被撤掉。
    expect(lastOverlayAt(world, DOC_A, 0)).toBeUndefined();
    expect(lastOverlayAt(world, DOC_A, 1)).toBeUndefined();
    expect(
      world.rendered
        .filter((r) => r.uri === DOC_A)
        .flatMap((r) => r.overlays)
        .filter((o) => o.kind === "error")
    ).toEqual([]);

    // 新文件 B 的请求照常进行：放完它的两行。
    world.stepper.step();
    world.stepper.step();
    await controller.whenIdle();
  });

  test("切换标签页后已经收到译文的行保留译文，被中止的行撤掉占位", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument(DOC_A);

    const controller = start(world, events, new FakeCache());
    await flush();

    // 放行第一行：它拿到译文并贴到编辑器上。
    world.stepper.step();
    await flush();
    expect(lastOverlayAt(world, DOC_A, 0)).toEqual({
      line: 0, text: "译文0", kind: "translation",
    });

    // 切到另一个文件：上一个文件的运行被取消，在途的流被打断。
    events.handler!(fakeDocument(DOC_B));
    await flush();

    // 已经收到译文的行保留译文。
    expect(lastOverlayAt(world, DOC_A, 0)).toEqual({
      line: 0, text: "译文0", kind: "translation",
    });
    // 还没收到译文的行等不到译文了：占位被撤掉，不是翻译失败。
    expect(lastOverlayAt(world, DOC_A, 1)).toBeUndefined();

    // 新文件 B 的请求照常进行：放完它的两行。
    world.stepper.step();
    world.stepper.step();
    await controller.whenIdle();
  });
});
