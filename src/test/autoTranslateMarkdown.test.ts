import { AutoTranslateController } from "../autoTranslate/controller";
import { createAutoExtractor, isFullTextDocument } from "../autoTranslate/autoExtractor";
import { createMarkdownExtractor } from "../autoTranslate/markdownExtractor";
import type {
  AutoTranslateEventSource,
  AutoTranslatePorts,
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

/** 一个 Markdown 文档视图（行号从 0 开始）。 */
function markdownDocument(
  lines: string[],
  overrides: Partial<AutoTranslateDocument> = {}
): AutoTranslateDocument {
  return {
    uri: "file:///workspace/readme.md",
    scheme: "file",
    languageId: "markdown",
    lineCount: lines.length,
    lineAt: (line: number) => ({ text: lines[line] ?? "" }),
    ...overrides,
  };
}

/** 记录控制器对外发出的每一次调用。 */
class FakeWorld {
  translateCalls: { line: number; text: string }[][] = [];
  rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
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
    clearOverlays: () => { /* 本票不涉及 */ },
    getSettings: () => this.settings,
    log: (message) => {
      this.logs.push(message);
    },
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

/** 假翻译缓存：键是「URI + 行号 + 行内容」。 */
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

// ---------------------------------------------------------------------------
// 全文翻译模式（Markdown）
// ---------------------------------------------------------------------------

describe("自动翻译 — Markdown 全文翻译模式", () => {
  test("只有正文行进入翻译端口：空行、frontmatter、围栏代码块都不翻译", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = markdownDocument([
      "---",
      "title: 示例",
      "---",
      "",
      "# 标题",
      "```js",
      "const a = 1;",
      "```",
      "正文段落",
    ]);

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      createMarkdownExtractor(),
      new FakeCache()
    );
    controller.start();
    await controller.whenIdle();

    expect(world.translateCalls).toEqual([
      [
        { line: 4, text: "# 标题" },
        { line: 8, text: "正文段落" },
      ],
    ]);
  });

  test("先渲染翻译中占位，译文到达后替换成译文", async () => {
    const world = new FakeWorld();
    const events = new FakeEvents();
    events.activeDocument = markdownDocument(["# 标题", "正文段落"]);

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      createMarkdownExtractor(),
      new FakeCache()
    );
    controller.start();
    await controller.whenIdle();

    // 第一帧：全部是翻译中占位。
    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "翻译中", kind: "translating" },
      { line: 1, text: "翻译中", kind: "translating" },
    ]);
    // 最后一帧：占位被译文替换。
    expect(world.rendered[world.rendered.length - 1].overlays).toEqual([
      { line: 0, text: "译文0", kind: "translation" },
      { line: 1, text: "译文1", kind: "translation" },
    ]);
  });

  test("命中翻译缓存的行直接显示译文，不经过翻译中占位", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    cache.seed("file:///workspace/readme.md", 0, "# 标题", "缓存译文0");
    const events = new FakeEvents();
    events.activeDocument = markdownDocument(["# 标题", "正文段落"]);

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      createMarkdownExtractor(),
      cache
    );
    controller.start();
    await controller.whenIdle();

    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "缓存译文0", kind: "translation" },
      { line: 1, text: "翻译中", kind: "translating" },
    ]);
    // 命中的行不发请求。
    expect(world.translateCalls).toEqual([[{ line: 1, text: "正文段落" }]]);
  });

  test("翻译成功的行写回翻译缓存", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    const events = new FakeEvents();
    events.activeDocument = markdownDocument(["# 标题"]);

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      createMarkdownExtractor(),
      cache
    );
    controller.start();
    await controller.whenIdle();

    expect(cache.sets).toEqual([
      {
        uri: "file:///workspace/readme.md",
        line: 0,
        content: "# 标题",
        translation: "译文0",
      },
    ]);
  });

  test("模型没有返回某行的译文时，该行显示错误占位", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* (lines) {
      // 模型没有返回第 1 行的译文。
      for (const l of lines) {
        if (l.line === 1) { continue; }
        yield { line: l.line, text: `译文${l.line}` };
      }
    };
    const events = new FakeEvents();
    events.activeDocument = markdownDocument(["# 标题", "正文段落"]);

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      createMarkdownExtractor(),
      new FakeCache()
    );
    controller.start();
    await controller.whenIdle();

    expect(world.rendered[world.rendered.length - 1].overlays).toEqual([
      { line: 0, text: "译文0", kind: "translation" },
      {
        line: 1,
        text: "翻译失败",
        kind: "error",
        error: "响应中没有该行的译文",
      },
    ]);
  });

  test("整块翻译失败时，块内所有行显示错误占位", async () => {
    const world = new FakeWorld();
    world.translateImpl = async function* () {
      throw new Error("超时");
    };
    const events = new FakeEvents();
    events.activeDocument = markdownDocument(["# 标题", "正文段落"]);

    const controller = new AutoTranslateController(
      world.ports,
      events.asSource(),
      createMarkdownExtractor(),
      new FakeCache()
    );
    controller.start();
    await controller.whenIdle();

    expect(world.rendered[world.rendered.length - 1].overlays).toEqual([
      { line: 0, text: "翻译失败", kind: "error", error: "超时" },
      { line: 1, text: "翻译失败", kind: "error", error: "超时" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 按 languageId 分派
// ---------------------------------------------------------------------------

describe("自动翻译 — 行提取分派", () => {
  test("只有 markdown 走全文翻译", () => {
    expect(isFullTextDocument(markdownDocument(["正文"]))).toBe(true);
    expect(
      isFullTextDocument(
        markdownDocument(["正文"], { languageId: "mdx" })
      )
    ).toBe(false);
    expect(
      isFullTextDocument(
        markdownDocument(["正文"], { languageId: "typescript" })
      )
    ).toBe(false);
  });

  test("分派器对 markdown 提取正文行，对其它语言提取注释行", async () => {
    const extractor = createAutoExtractor();

    const markdown = await extractor.extract(
      markdownDocument(["# 标题", "", "```", "const a = 1;", "```", "正文段落"])
    );
    expect(markdown).toEqual([
      { index: 0, lines: [{ line: 0, text: "# 标题" }, { line: 5, text: "正文段落" }] },
    ]);

    const code = await extractor.extract({
      uri: "file:///workspace/a.ts",
      scheme: "file",
      languageId: "typescript",
      lineCount: 2,
      lineAt: (line: number) => ({
        text: line === 0 ? "// 注释" : "const a = 1;",
      }),
    });
    expect(code).toEqual([{ index: 0, lines: [{ line: 0, text: "注释" }] }]);
  });
});
