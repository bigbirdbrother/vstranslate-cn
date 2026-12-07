import { AutoTranslateController } from "../autoTranslate/controller";
import { groupedUnits } from "./helpers/requestUnits";
import {
  AUTO_TRANSLATE_SETTING_KEYS,
  SETTINGS_CHANGING_APPEARANCE,
  SETTINGS_INVALIDATING_TRANSLATIONS,
  SETTINGS_TOGGLING_TRANSLATION,
} from "../autoTranslate/constants";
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

function fakeDocument(uri: string = DOC_A): AutoTranslateDocument {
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
  readonly cleared: string[] = [];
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
    clearOverlays: (doc) => {
      this.cleared.push(doc.uri);
    },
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

/** 假翻译缓存：记录写入与整体失效。 */
class FakeCache implements TranslationCache {
  readonly sets: { uri: string; line: number; content: string; translation: string }[] = [];
  /** 整体失效的次数。 */
  clearCalls = 0;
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
    this.clearCalls += 1;
    this.entries.clear();
  }
}

/** 可手动触发的事件源。 */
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

/** 让挂起的 promise 链跑完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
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

// ---------------------------------------------------------------------------
// 配置变更响应
// ---------------------------------------------------------------------------

describe("自动翻译 — 配置变更响应", () => {
  test("关闭自动翻译时立即清除自动翻译的行内浮层", async () => {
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

    expect(world.rendered.length).toBeGreaterThan(0);

    world.settings = { ...world.settings, enabled: false };
    events.settingsHandler!(["vstranslate.autoTranslate"]);

    expect(world.cleared).toEqual([DOC_A]);
  });

  test("关闭自动翻译时取消该文件的队列，不再派发新块", async () => {
    const world = new FakeWorld();
    world.autoComplete = false;
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = fakeDocument();

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      extractorOf(commentLines(65)),
      cache
    );
    controller.start();
    await flush();

    // 第一块已经派发出去。
    expect(world.calls).toHaveLength(1);

    world.settings = { ...world.settings, enabled: false };
    events.settingsHandler!(["vstranslate.autoTranslate"]);

    // 在途块跑完后不再派发新块。
    world.complete(0);
    await flush();

    expect(world.calls).toHaveLength(1);
  });

  test("打开自动翻译时对当前活动文档跑一次自动翻译", async () => {
    const world = new FakeWorld();
    world.settings = { ...world.settings, enabled: false };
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

    expect(world.calls).toHaveLength(0);

    world.settings = { ...world.settings, enabled: true };
    events.settingsHandler!(["vstranslate.autoTranslate"]);
    await controller.whenIdle();

    expect(world.calls).toHaveLength(1);
    expect(world.calls[0]).toEqual([
      { line: 0, text: "注释0" },
      { line: 1, text: "注释1" },
    ]);
  });

  test("改锚点或颜色不会重新请求翻译", async () => {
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

    const callsBefore = world.calls.length;

    events.settingsHandler!(["vstranslate.overlayAnchor"]);
    events.settingsHandler!(["vstranslate.overlayColor"]);

    // 没有重新发请求。
    expect(world.calls).toHaveLength(callsBefore);
  });

  test("改锚点或颜色不由控制器重渲染（由 OverlayManager 负责）", async () => {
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

    const rendersBefore = world.rendered.length;

    events.settingsHandler!(["vstranslate.overlayAnchor"]);
    events.settingsHandler!(["vstranslate.overlayColor"]);

    // 控制器不重复渲染：新外观由 OverlayManager 那边负责。
    expect(world.rendered).toHaveLength(rendersBefore);
  });

  test("改模型、endpoint 或提示词时翻译缓存整体失效", async () => {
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

    expect(cache.get({ uri: DOC_A, line: 0, content: "注释0" })).toBe("译文0");

    events.settingsHandler!(["vstranslate.ollamaModel"]);
    expect(cache.clearCalls).toBe(1);
    expect(cache.get({ uri: DOC_A, line: 0, content: "注释0" })).toBeUndefined();

    events.settingsHandler!(["vstranslate.ollamaEndpoint"]);
    expect(cache.clearCalls).toBe(2);

    events.settingsHandler!(["vstranslate.translationPrompt"]);
    expect(cache.clearCalls).toBe(3);
  });

  test("改模型、endpoint 或提示词时撤掉已渲染的自动翻译行内浮层", async () => {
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

    // 旧译文已经渲染出来。
    expect(world.rendered[world.rendered.length - 1].overlays.length).toBeGreaterThan(0);

    // 改模型：旧译文对旧配置已经过时，必须撤掉。
    events.settingsHandler!(["vstranslate.ollamaModel"]);

    expect(world.cleared).toEqual([DOC_A]);

    // 旧译文不会在之后的重渲染里回来。
    controller.refreshOverlayTexts();
    const last = world.rendered[world.rendered.length - 1];
    expect(last.overlays).toEqual([]);
  });

  test("改模型时不会自动发起新的翻译请求", async () => {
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

    const callsBefore = world.calls.length;

    events.settingsHandler!(["vstranslate.ollamaModel"]);
    await controller.whenIdle();

    expect(world.calls).toHaveLength(callsBefore);
  });
});

// ---------------------------------------------------------------------------
// 配置键 → 响应方式的映射表
// ---------------------------------------------------------------------------

describe("自动翻译 — 配置键响应映射表", () => {
  test("每个映射表里的键都属于自动翻译关心的配置键", () => {
    const watched = new Set(AUTO_TRANSLATE_SETTING_KEYS);
    for (const key of [
      ...SETTINGS_TOGGLING_TRANSLATION,
      ...SETTINGS_INVALIDATING_TRANSLATIONS,
      ...SETTINGS_CHANGING_APPEARANCE,
    ]) {
      expect(watched.has(key)).toBe(true);
    }
  });

  test("开关、失效、外观三类互不重叠", () => {
    const seen = new Set<string>();
    for (const key of [
      ...SETTINGS_TOGGLING_TRANSLATION,
      ...SETTINGS_INVALIDATING_TRANSLATIONS,
      ...SETTINGS_CHANGING_APPEARANCE,
    ]) {
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  test("模型、endpoint 与提示词都会让翻译缓存失效", () => {
    expect(SETTINGS_INVALIDATING_TRANSLATIONS).toEqual([
      "vstranslate.ollamaModel",
      "vstranslate.ollamaEndpoint",
      "vstranslate.translationPrompt",
    ]);
  });
});
