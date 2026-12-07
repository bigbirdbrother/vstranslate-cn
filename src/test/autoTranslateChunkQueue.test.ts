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

/** 测试替身里的请求单元大小（真实切分由提取器决定）。 */
const UNIT_SIZE = 30;

/** 生成 count 条注释行。 */
function commentLines(count: number): { line: number; text: string }[] {
  return Array.from({ length: count }, (_, i) => ({ line: i, text: `注释${i}` }));
}

function extractorOf(lines: { line: number; text: string }[]): LineExtractor {
  return { extract: () => groupedUnits(lines, UNIT_SIZE) };
}

/** 运行控制器直到队列跑完。 */
async function run(world: FakeWorld, lines: { line: number; text: string }[]): Promise<void> {
  const events = new FakeEvents();
  events.activeDocument = fakeDocument();
  const controller = new AutoTranslateController(
    world.ports,
    events.asSource(),
    extractorOf(lines),
    emptyCache
  );
  controller.start();
  await controller.whenIdle();
}

/** 按行号取出某次渲染里的浮层。 */
function overlayAt(
  render: { overlays: AutoTranslateOverlay[] },
  line: number
): AutoTranslateOverlay | undefined {
  return render.overlays.find((o) => o.line === line);
}

// ---------------------------------------------------------------------------
// 请求单元队列
// ---------------------------------------------------------------------------

describe("自动翻译 — 请求单元队列", () => {
  test("按提取器给出的请求单元从上到下派发", async () => {
    const world = new FakeWorld();
    await run(world, commentLines(65));

    expect(world.translateCalls.map((call) => call.length)).toEqual([30, 30, 5]);
    expect(world.translateCalls[0][0]).toEqual({ line: 0, text: "注释0" });
    expect(world.translateCalls[0][29]).toEqual({ line: 29, text: "注释29" });
    expect(world.translateCalls[1][0]).toEqual({ line: 30, text: "注释30" });
    expect(world.translateCalls[2][4]).toEqual({ line: 64, text: "注释64" });
  });

  test("只有一个请求单元时只发一个请求", async () => {
    const world = new FakeWorld();
    await run(world, commentLines(3));

    expect(world.translateCalls).toHaveLength(1);
    expect(world.translateCalls[0]).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// 翻译中占位生命周期
// ---------------------------------------------------------------------------

describe("自动翻译 — 翻译中占位生命周期", () => {
  test("提取完成后所有待译行立即渲染翻译中占位", async () => {
    const world = new FakeWorld();
    await run(world, commentLines(65));

    // 第一帧：所有待译行都是翻译中占位。
    expect(world.rendered[0].overlays).toHaveLength(65);
    for (const overlay of world.rendered[0].overlays) {
      expect(overlay).toEqual({
        line: overlay.line,
        text: "翻译中",
        kind: "translating",
      });
    }
  });

  test("每产出一行就只替换该行的占位，其余行仍是占位", async () => {
    const world = new FakeWorld();
    await run(world, commentLines(65));

    // 第一行译文到达时：只有这一行换成译文，其余行仍是占位。
    const first = world.rendered[1];
    expect(overlayAt(first, 0)).toEqual({ line: 0, text: "译文0", kind: "translation" });
    expect(overlayAt(first, 1)).toEqual({ line: 1, text: "翻译中", kind: "translating" });
    expect(overlayAt(first, 64)).toEqual({ line: 64, text: "翻译中", kind: "translating" });

    // 全部完成后每一行都是译文。
    const last = world.rendered[world.rendered.length - 1];
    expect(overlayAt(last, 0)).toEqual({ line: 0, text: "译文0", kind: "translation" });
    expect(overlayAt(last, 64)).toEqual({ line: 64, text: "译文64", kind: "translation" });
  });

  test("译文与原文相同时该行不显示浮层", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* (lines) {
      for (const l of lines) {
        yield { line: l.line, text: l.text };
      }
    };
    await run(world, commentLines(2));

    const last = world.rendered[world.rendered.length - 1];
    expect(last.overlays).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 错误 UX
// ---------------------------------------------------------------------------

describe("自动翻译 — 错误 UX", () => {
  test("单个请求单元失败只标记该单元为失败并继续下一个单元", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* (lines) {
      if (lines[0].line === 0) {
        throw new Error("Request timed out after 30s");
      }
      for (const l of lines) {
        yield { line: l.line, text: `译文${l.line}` };
      }
    };
    await run(world, commentLines(65));

    // 失败的请求单元没有中止队列。
    expect(world.translateCalls).toHaveLength(3);

    const last = world.rendered[world.rendered.length - 1];
    expect(overlayAt(last, 0)).toEqual({
      line: 0,
      text: "翻译失败",
      kind: "error",
      error: "Request timed out after 30s",
    });
    expect(overlayAt(last, 29)).toEqual({
      line: 29,
      text: "翻译失败",
      kind: "error",
      error: "Request timed out after 30s",
    });
    expect(overlayAt(last, 30)).toEqual({ line: 30, text: "译文30", kind: "translation" });
    expect(overlayAt(last, 64)).toEqual({ line: 64, text: "译文64", kind: "translation" });
  });

  test("响应解析不出译文时该请求单元标为失败并继续下一个单元", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* (lines) {
      // 第二个请求单元解析不出任何译文。
      if (lines[0].line === 30) { return; }
      for (const l of lines) {
        yield { line: l.line, text: `译文${l.line}` };
      }
    };
    await run(world, commentLines(65));

    expect(world.translateCalls).toHaveLength(3);

    const last = world.rendered[world.rendered.length - 1];
    expect(overlayAt(last, 30)).toEqual({
      line: 30,
      text: "翻译失败",
      kind: "error",
      error: expect.stringContaining("译文"),
    });
    expect(overlayAt(last, 59)).toEqual({
      line: 59,
      text: "翻译失败",
      kind: "error",
      error: expect.stringContaining("译文"),
    });
    expect(overlayAt(last, 60)).toEqual({ line: 60, text: "译文60", kind: "translation" });
  });

  test("错误只写日志，不触发清除或弹窗动作", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* () {
      throw new Error("Request timed out after 30s");
    };
    await run(world, commentLines(2));

    expect(world.logs.join("\n")).toContain("Request timed out after 30s");
    expect(world.cleared).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 失败传播
// ---------------------------------------------------------------------------

describe("自动翻译 — 连接错误中止队列", () => {
  test("连接错误中止队列，剩余行全部标为失败", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* () {
      throw new OllamaConnectionError("Connection failed: connect ECONNREFUSED");
    };
    await run(world, commentLines(65));

    // 只发了第一个请求，后续请求单元不再发请求。
    expect(world.translateCalls).toHaveLength(1);

    const last = world.rendered[world.rendered.length - 1];
    expect(last.overlays).toHaveLength(65);
    for (const overlay of last.overlays) {
      expect(overlay.kind).toBe("error");
      expect(overlay.text).toBe("翻译失败");
      expect(overlay.error).toBe("Connection failed: connect ECONNREFUSED");
    }
  });

  test("连接错误写入日志", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* () {
      throw new OllamaConnectionError("Connection failed: connect ECONNREFUSED");
    };
    await run(world, commentLines(2));

    expect(world.logs.join("\n")).toContain("Connection failed: connect ECONNREFUSED");
  });
});
