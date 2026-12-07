import {
  AutoTranslateController,
  isEligibleDocument,
} from "../autoTranslate/controller";
import { oneUnit } from "./helpers/requestUnits";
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

/** 构造一个最小的文档视图。 */
function fakeDocument(overrides: Partial<AutoTranslateDocument> = {}): AutoTranslateDocument {
  return {
    uri: "file:///workspace/a.ts",
    scheme: "file",
    languageId: "typescript",
    lineCount: 3,
    lineAt: (line: number) => ({
      text: ["// hello", "const a = 1;", "// bye"][line] ?? "",
    }),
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

  onDidChangeDocument = (): { dispose(): void } => ({ dispose: () => { /* 本票不处理编辑事件 */ } });

  onDidChangeSettings = (): { dispose(): void } => ({ dispose: () => { /* 本票不处理配置变化 */ } });

  onDidCloseDocument = (): { dispose(): void } => ({ dispose: () => { /* 本票不处理文档关闭 */ } });

  asSource(): AutoTranslateEventSource {
    return this;
  }
}

/** 固定的两条注释行。 */
const extractor: LineExtractor = {
  extract: () => oneUnit([
    { line: 0, text: "hello" },
    { line: 2, text: "bye" },
  ]),
};

// ---------------------------------------------------------------------------
// 文件资格判定
// ---------------------------------------------------------------------------

describe("isEligibleDocument — 自动翻译的文件资格", () => {
  test("file scheme 的代码文件合格", () => {
    expect(isEligibleDocument(fakeDocument())).toBe(true);
  });

  test("非 file scheme 的文档不合格", () => {
    expect(isEligibleDocument(fakeDocument({ scheme: "untitled" }))).toBe(false);
    expect(isEligibleDocument(fakeDocument({ scheme: "git" }))).toBe(false);
  });

  test("plaintext 文档不合格", () => {
    expect(isEligibleDocument(fakeDocument({ languageId: "plaintext" }))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 触发
// ---------------------------------------------------------------------------

describe("AutoTranslateController — 触发自动翻译", () => {
  test("启动时翻译当前活动编辑器", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toEqual([
      [
        { line: 0, text: "hello" },
        { line: 2, text: "bye" },
      ],
    ]);
  });

  test("活动编辑器变化时翻译新文档", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();
    expect(world.translateCalls).toHaveLength(0);

    events.handler!(fakeDocument({ uri: "file:///workspace/b.ts" }));
    await controller.whenIdle();

    expect(world.translateCalls).toHaveLength(1);
    // 先渲染翻译中占位，再逐行渲染译文。
    expect(world.rendered).toHaveLength(3);
    expect(world.rendered.every((r) => r.uri === "file:///workspace/b.ts")).toBe(true);
  });

  test("没有活动编辑器时不触发翻译", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();

    events.handler!(undefined);
    await controller.whenIdle();

    expect(world.translateCalls).toHaveLength(0);
    expect(world.rendered).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 译文渲染
// ---------------------------------------------------------------------------

describe("AutoTranslateController — 译文渲染", () => {
  test("译文通过渲染端口按行显示为翻译浮层", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();

    expect(world.rendered).toEqual([
      {
        // 先显示翻译中占位。
        uri: "file:///workspace/a.ts",
        overlays: [
          { line: 0, text: "翻译中", kind: "translating" },
          { line: 2, text: "翻译中", kind: "translating" },
        ],
      },
      {
        // 第一行译文到达：只换掉这一行。
        uri: "file:///workspace/a.ts",
        overlays: [
          { line: 0, text: "译文0", kind: "translation" },
          { line: 2, text: "翻译中", kind: "translating" },
        ],
      },
      {
        uri: "file:///workspace/a.ts",
        overlays: [
          { line: 0, text: "译文0", kind: "translation" },
          { line: 2, text: "译文2", kind: "translation" },
        ],
      },
    ]);
  });

  test("译文与原文相同时不显示浮层", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* (lines) {
      for (const l of lines) {
        yield { line: l.line, text: l.text };
      }
    };
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toHaveLength(1);
    // 占位先出现，译文与原文相同时最终没有浮层。
    expect(world.rendered).toHaveLength(3);
    expect(world.rendered[world.rendered.length - 1].overlays).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 浮层状态重建
// ---------------------------------------------------------------------------

describe("AutoTranslateController — 没有待译行时重建浮层状态", () => {
  test("待译行被删光后旧浮层被清空，不再显示旧译文", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    const doc = fakeDocument();
    events.activeDocument = doc;

    // 第一次提取有两行注释，第二次（注释被删光后）没有待译行。
    let extraction = oneUnit([{ line: 0, text: "hello" }, { line: 2, text: "bye" }]);
    const mutableExtractor: LineExtractor = {
      extract: () => extraction,
    };

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      mutableExtractor,
      emptyCache
    );
    controller.start();
    await controller.whenIdle();

    // 旧译文已经渲染出来。
    expect(world.rendered[world.rendered.length - 1].overlays).toEqual([
      { line: 0, text: "译文0", kind: "translation" },
      { line: 2, text: "译文2", kind: "translation" },
    ]);

    // 注释被删光：再次翻译这个文档。
    extraction = [];
    events.handler!(doc);
    await controller.whenIdle();

    // 渲染端口收到了空集合：旧译文不再显示。
    const last = world.rendered[world.rendered.length - 1];
    expect(last.uri).toBe(doc.uri);
    expect(last.overlays).toEqual([]);
  });

  test("没有待译行时不发起任何请求", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    const doc = fakeDocument();
    events.activeDocument = doc;

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      { extract: () => [] },
      emptyCache
    );
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toHaveLength(0);
    expect(world.rendered).toHaveLength(1);
    expect(world.rendered[0].overlays).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 关闭与失败
// ---------------------------------------------------------------------------

describe("AutoTranslateController — 关闭与失败", () => {
  test("自动翻译关闭时不发起任何请求", async () => {
    const world = new FakeWorld();
    world.settings = { ...DEFAULT_SETTINGS, enabled: false };
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();

    events.handler!(fakeDocument());
    await controller.whenIdle();

    expect(world.translateCalls).toHaveLength(0);
    expect(world.rendered).toHaveLength(0);
    expect(world.logs).toHaveLength(0);
  });

  test("文件不合格时不发起任何请求", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument({ scheme: "untitled" });

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toHaveLength(0);
    expect(world.rendered).toHaveLength(0);
  });

  test("plaintext 文件不发起任何请求", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument({ languageId: "plaintext" });

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toHaveLength(0);
    expect(world.rendered).toHaveLength(0);
  });

  test("翻译失败只写日志并显示错误占位", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* () {
      throw new Error("连接失败");
    };
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(world.ports, events.asSource(), extractor, emptyCache);
    controller.start();
    await controller.whenIdle();

    expect(world.logs.join("\n")).toContain("连接失败");
    // 自动流程不弹通知：失败只落在输出通道与错误占位上。
    expect(world.cleared).toEqual([]);
    expect(world.rendered[world.rendered.length - 1].overlays).toEqual([
      { line: 0, text: "翻译失败", kind: "error", error: "连接失败" },
      { line: 2, text: "翻译失败", kind: "error", error: "连接失败" },
    ]);
  });
});
