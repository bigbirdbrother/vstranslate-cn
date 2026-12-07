/**
 * 请求单元（request unit）—— 一次翻译请求要送进去的行。
 *
 * 切分规则属于提取器，控制器只是消费提取器给出的单元：这里断言的是
 * 「单元边界对不对」以及「控制器按单元派发请求」。
 */

import { AutoTranslateController } from "../autoTranslate/controller";
import { createMarkdownExtractor } from "../autoTranslate/markdownExtractor";
import {
  COMMENT_SEGMENT_MAX_LINES,
  extractCommentRequestUnits,
} from "../autoTranslate/commentUnits";
import {
  BLOCK_COMMENT_SYNTAX,
  COMMENT_PREFIXES,
  type CommentSyntax,
  type DocLike,
} from "../commentParser";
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
  AutoTranslateRequestUnit,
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

/** JavaScript 的注释语法（不经过 vscode 就能拿到）。 */
function jsSyntax(): CommentSyntax {
  return {
    linePrefixes: COMMENT_PREFIXES.javascript,
    block: BLOCK_COMMENT_SYNTAX.javascript,
  };
}

/** 由若干行文本组成的文档。 */
function mockDoc(lines: string[]): DocLike {
  return {
    lineAt: (i: number) => ({ text: lines[i] }),
    lineCount: lines.length,
  };
}

/** 每个单元里的行号（用来断言单元边界）。 */
function unitLines(units: { lines: { line: number; text: string }[] }[]): number[][] {
  return units.map((unit) => unit.lines.map((line) => line.line));
}

/** 记录控制器对外发出的每一次调用。 */
class FakeWorld {
  translateCalls: { line: number; text: string }[][] = [];
  rendered: { uri: string; overlays: AutoTranslateOverlay[] }[] = [];
  logs: string[] = [];
  settings: AutoTranslateSettings = { ...DEFAULT_SETTINGS };

  ports: AutoTranslatePorts = {
    translate: (lines) => {
      this.translateCalls.push(lines);
      return (async function* () {
        for (const line of lines) {
          yield { line: line.line, text: `译文${line.line}` };
        }
      })();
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
  }

  clear(): void {
    this.entries.clear();
  }
}

/** 可手动触发的活动编辑器事件源。 */
class FakeEvents {
  activeDocument: AutoTranslateDocument | undefined;

  getActiveDocument = (): AutoTranslateDocument | undefined => this.activeDocument;

  onDidChangeActiveDocument = (): { dispose(): void } => ({ dispose: () => { /* 不涉及 */ } });

  onDidChangeDocument = (): { dispose(): void } => ({ dispose: () => { /* 不涉及 */ } });

  onDidChangeSettings = (): { dispose(): void } => ({ dispose: () => { /* 不涉及 */ } });

  onDidCloseDocument = (): { dispose(): void } => ({ dispose: () => { /* 不涉及 */ } });

  asSource(): AutoTranslateEventSource {
    return this;
  }
}

/** 一个代码文件视图。 */
function codeDocument(overrides: Partial<AutoTranslateDocument> = {}): AutoTranslateDocument {
  return {
    uri: "file:///workspace/a.ts",
    scheme: "file",
    languageId: "typescript",
    lineCount: 100,
    lineAt: (line: number) => ({ text: `// 第 ${line} 行` }),
    ...overrides,
  };
}

/** 一个 Markdown 文档视图。 */
function markdownDocument(lines: string[]): AutoTranslateDocument {
  return {
    uri: "file:///workspace/readme.md",
    scheme: "file",
    languageId: "markdown",
    lineCount: lines.length,
    lineAt: (line: number) => ({ text: lines[line] ?? "" }),
  };
}

/** 按给定的单元驱动的提取器。 */
function extractorOf(units: AutoTranslateRequestUnit[]): LineExtractor {
  return { extract: () => units };
}

/** 运行控制器直到队列跑完。 */
async function run(
  world: FakeWorld,
  units: AutoTranslateRequestUnit[],
  cache: TranslationCache = new FakeCache()
): Promise<void> {
  const events = new FakeEvents();
  events.activeDocument = codeDocument();
  const controller = new AutoTranslateController(
    world.ports,
    events.asSource(),
    extractorOf(units),
    cache
  );
  controller.start();
  await controller.whenIdle();
}

// ---------------------------------------------------------------------------
// 注释翻译的切分规则
// ---------------------------------------------------------------------------

describe("自动翻译 — 注释翻译的请求单元", () => {
  test("行注释：一行一个请求单元", () => {
    const units = extractCommentRequestUnits(
      mockDoc(["// 第一行", "const a = 1;", "// 第二行"]),
      jsSyntax()
    );

    expect(unitLines(units)).toEqual([[0], [2]]);
  });

  test("单行块注释：一行一个请求单元", () => {
    const units = extractCommentRequestUnits(
      mockDoc(["/* 第一行 */", "/* 第二行 */"]),
      jsSyntax()
    );

    expect(unitLines(units)).toEqual([[0], [1]]);
  });

  test("多行块注释：带内容的 * 行与相邻行留在同一个请求单元里", () => {
    const units = extractCommentRequestUnits(
      mockDoc(["/**", " * 第一段", " * 第二段", " */"]),
      jsSyntax()
    );

    expect(unitLines(units)).toEqual([[0, 1, 2]]);
  });

  test("多行块注释：两行之间夹着空注释行时切成两个请求单元", () => {
    const units = extractCommentRequestUnits(
      mockDoc(["/*", " * 第一段", " *", " * 第二段", " */"]),
      jsSyntax()
    );

    expect(unitLines(units)).toEqual([[1], [3]]);
  });

  test("连续段超过 15 行时按 15 行切分，尾段更短", () => {
    const body = Array.from({ length: 20 }, (_, i) => ` * 第 ${i} 行`);
    const units = extractCommentRequestUnits(
      mockDoc(["/*", ...body, " */"]),
      jsSyntax()
    );

    expect(COMMENT_SEGMENT_MAX_LINES).toBe(15);
    expect(units.map((unit) => unit.lines.length)).toEqual([15, 5]);
    expect(unitLines(units)[0]).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1)
    );
    expect(unitLines(units)[1]).toEqual(
      Array.from({ length: 5 }, (_, i) => i + 16)
    );
  });

  test("相邻的两个独立注释块不合并", () => {
    const units = extractCommentRequestUnits(
      mockDoc([
        "/* 第一块",
        "   续行 */",
        "/* 第二块",
        "   续行 */",
      ]),
      jsSyntax()
    );

    expect(unitLines(units)).toEqual([[0, 1], [2, 3]]);
  });

  test("请求单元按首行号排序", () => {
    const units = extractCommentRequestUnits(
      mockDoc(["// 第一行", "/*", " * 第二行", " */", "// 第三行"]),
      jsSyntax()
    );

    expect(unitLines(units)).toEqual([[0], [2], [4]]);
  });

  test("请求单元的行文本与注释提取完全一致", () => {
    const units = extractCommentRequestUnits(
      mockDoc(["/**", " * 说明", " */"]),
      jsSyntax()
    );

    expect(units[0].lines.map((line) => line.text)).toEqual(["*", "说明"]);
  });

  test("maxLines 可以覆盖单段的最大行数", () => {
    const body = Array.from({ length: 5 }, (_, i) => ` * 第 ${i} 行`);
    const units = extractCommentRequestUnits(
      mockDoc(["/*", ...body, " */"]),
      jsSyntax(),
      2
    );

    expect(units.map((unit) => unit.lines.length)).toEqual([2, 2, 1]);
  });
});

// ---------------------------------------------------------------------------
// 全文翻译的切分规则
// ---------------------------------------------------------------------------

describe("自动翻译 — 全文翻译的请求单元", () => {
  test("Markdown 正文行按 30 行组成一个请求单元", async () => {
    const lines = Array.from({ length: 65 }, (_, i) => `正文第 ${i} 行`);
    const units = await createMarkdownExtractor().extract(markdownDocument(lines));

    expect(units.map((unit) => unit.lines.length)).toEqual([30, 30, 5]);
    expect(units[0].lines[0]).toEqual({ line: 0, text: "正文第 0 行" });
    expect(units[2].lines[4]).toEqual({ line: 64, text: "正文第 64 行" });
  });
});

// ---------------------------------------------------------------------------
// 控制器按请求单元派发
// ---------------------------------------------------------------------------

describe("自动翻译 — 控制器按请求单元派发", () => {
  test("每个请求单元发一个请求，请求里是单元里的那些行", async () => {
    const world = new FakeWorld();
    await run(world, [
      { index: 0, lines: [{ line: 0, text: "第一行" }] },
      { index: 1, lines: [{ line: 5, text: "第二行" }, { line: 6, text: "第三行" }] },
    ]);

    expect(world.translateCalls).toEqual([
      [{ line: 0, text: "第一行" }],
      [{ line: 5, text: "第二行" }, { line: 6, text: "第三行" }],
    ]);
  });

  test("请求单元里命中翻译缓存的行不重复翻译", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    cache.seed("file:///workspace/a.ts", 0, "第一行", "缓存译文");

    await run(
      world,
      [{ index: 0, lines: [{ line: 0, text: "第一行" }, { line: 1, text: "第二行" }] }],
      cache
    );

    expect(world.translateCalls).toEqual([[{ line: 1, text: "第二行" }]]);
    // 命中的行直接显示译文，其余行先显示翻译中占位。
    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "缓存译文", kind: "translation" },
      { line: 1, text: "翻译中", kind: "translating" },
    ]);
  });

  test("请求单元全部命中翻译缓存时不发任何请求", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    cache.seed("file:///workspace/a.ts", 0, "第一行", "缓存译文0");
    cache.seed("file:///workspace/a.ts", 1, "第二行", "缓存译文1");

    await run(
      world,
      [{ index: 0, lines: [{ line: 0, text: "第一行" }, { line: 1, text: "第二行" }] }],
      cache
    );

    expect(world.translateCalls).toEqual([]);
    expect(world.rendered[0].overlays).toEqual([
      { line: 0, text: "缓存译文0", kind: "translation" },
      { line: 1, text: "缓存译文1", kind: "translation" },
    ]);
  });

  test("全部命中缓存的请求单元不占位，也不发请求", async () => {
    const world = new FakeWorld();
    const cache = new FakeCache();
    cache.seed("file:///workspace/a.ts", 0, "第一行", "缓存译文0");

    await run(
      world,
      [
        { index: 0, lines: [{ line: 0, text: "第一行" }] },
        { index: 1, lines: [{ line: 1, text: "第二行" }] },
      ],
      cache
    );

    expect(world.translateCalls).toEqual([[{ line: 1, text: "第二行" }]]);
  });
});
