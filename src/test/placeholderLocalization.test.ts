import { AutoTranslateController } from "../autoTranslate/controller";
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

const LOCALIZED_SETTINGS: AutoTranslateSettings = {
  enabled: true,
  concurrency: 1,
  requestIntervalMs: 0,
  translatingText: "Traduciendo",
  failedText: "Falló la traducción",
};

function fakeDocument(): AutoTranslateDocument {
  return {
    uri: "file:///workspace/a.ts",
    scheme: "file",
    languageId: "typescript",
    lineCount: 1000,
    lineAt: (line: number) => ({ text: `// line ${line}` }),
  };
}

/** 记录控制器对外发出的每一次调用。 */
class FakeWorld {
  rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  logs: string[] = [];
  settings: AutoTranslateSettings = { ...LOCALIZED_SETTINGS };
  translateImpl: (
    lines: { line: number; text: string }[],
    signal: AbortSignal
  ) => AsyncIterable<{ line: number; text: string }> = async function* (lines) {
    for (const l of lines) {
      yield { line: l.line, text: `译文${l.line}` };
    }
  };

  ports: AutoTranslatePorts = {
    translate: (lines, signal) => this.translateImpl(lines, signal),
    renderOverlays: (doc, overlays) => {
      this.rendered.push({ uri: doc.uri, overlays });
    },
    clearOverlays: () => { /* 本票不涉及 */ },
    getSettings: () => this.settings,
    log: (message) => {
      this.logs.push(message);
    },
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

/** 只有活动编辑器事件的最小事件源。 */
const events: AutoTranslateEventSource = {
  getActiveDocument: () => fakeDocument(),
  onDidChangeActiveDocument: () => ({ dispose: () => { /* 不触发 */ } }),
  onDidChangeDocument: () => ({ dispose: () => { /* 后续票处理 */ } }),
  onDidChangeSettings: () => ({ dispose: () => { /* 后续票处理 */ } }),
  onDidCloseDocument: () => ({ dispose: () => { /* 后续票处理 */ } }),
};

const extractor: LineExtractor = {
  extract: () => oneUnit([
    { line: 0, text: "注释0" },
    { line: 1, text: "注释1" },
  ]),
};

/** 空缓存：既有测试不关心翻译缓存的行为。 */
const emptyCache: TranslationCache = {
  get: () => undefined,
  set: () => { /* 不记录 */ },
  clear: () => { /* 不记录 */ },
};

async function run(world: FakeWorld): Promise<AutoTranslateController> {
  const controller = new AutoTranslateController(world.ports, events, extractor, emptyCache);
  controller.start();
  await controller.whenIdle();
  return controller;
}

/** 让挂起的 promise 链跑完（不等控制器空闲）。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

// ---------------------------------------------------------------------------
// 占位文案来自配置快照
// ---------------------------------------------------------------------------

describe("自动翻译 — 占位文案本地化", () => {
  test("翻译中占位使用配置快照里的本地化文案", async () => {
    const world = new FakeWorld();
    await run(world);

    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "Traduciendo", kind: "translating" },
      { line: 1, text: "Traduciendo", kind: "translating" },
    ]);
  });

  test("失败占位使用配置快照里的本地化文案", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* () {
      throw new Error("Request timed out after 30s");
    };
    await run(world);

    const last = world.rendered[world.rendered.length - 1];
    expect(last.overlays).toEqual([
      {
        line: 0,
        text: "Falló la traducción",
        kind: "error",
        error: "Request timed out after 30s",
      },
      {
        line: 1,
        text: "Falló la traducción",
        kind: "error",
        error: "Request timed out after 30s",
      },
    ]);
  });

  test("本地化不可用时占位退回配置快照里的写死中文", async () => {
    const world = new FakeWorld();
    // 本地化请求失败时配置快照给的是写死的中文。
    world.settings = {
      ...LOCALIZED_SETTINGS,
      translatingText: "翻译中",
      failedText: "翻译失败",
    };
    await run(world);

    expect(world.rendered[0].overlays[0]).toEqual({
      line: 0,
      text: "翻译中",
      kind: "translating",
    });
  });
});

// ---------------------------------------------------------------------------
// 占位文案在渲染时取当前值
// ---------------------------------------------------------------------------

describe("自动翻译 — 占位文案的刷新", () => {
  test("渲染时取当前的占位文案，而不是翻译开始时的快照", async () => {
    const world = new FakeWorld();
    // 提取待译行时本地化文案才到达。
    const lateExtractor: LineExtractor = {
      extract: (doc) => {
        world.settings = {
          ...world.settings,
          translatingText: "Traduciendo",
        };
        return extractor.extract(doc);
      },
    };

    const controller = new AutoTranslateController(
      world.ports,
      events,
      lateExtractor,
      emptyCache
    );
    controller.start();
    await controller.whenIdle();

    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "Traduciendo", kind: "translating" },
      { line: 1, text: "Traduciendo", kind: "translating" },
    ]);
  });

  test("本地化文案到达后刷新已渲染的占位", async () => {
    const world = new FakeWorld();
    world.settings = {
      ...LOCALIZED_SETTINGS,
      translatingText: "翻译中",
      failedText: "翻译失败",
    };
    // 请求挂在途：翻译中占位还留在编辑器上。
    world.translateImpl = () => (async function* () {
      await new Promise<void>(() => { /* 一直挂起 */ });
    })();

    const controller = new AutoTranslateController(world.ports, events, extractor, emptyCache);
    controller.start();
    await flush();

    expect(world.rendered[0].overlays[0]).toEqual({
      line: 0,
      text: "翻译中",
      kind: "translating",
    });

    // 本地化文案到达：调用方通知控制器刷新已渲染的占位。
    world.settings = { ...world.settings, translatingText: "Traduciendo" };
    controller.refreshOverlayTexts();

    const last = world.rendered[world.rendered.length - 1];
    expect(last.overlays).toEqual([
      { line: 0, text: "Traduciendo", kind: "translating" },
      { line: 1, text: "Traduciendo", kind: "translating" },
    ]);
  });
});
