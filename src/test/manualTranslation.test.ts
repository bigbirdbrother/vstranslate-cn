import {
  buildCommentEditTargets,
  buildStringEditTargets,
  buildStringOverlayLines,
  collectCommentTargets,
  collectStringTargets,
  resolveManualRange,
  selectTranslatedLines,
  selectTranslatedStrings,
} from "../manualTranslation";
import {
  BLOCK_COMMENT_SYNTAX,
  COMMENT_PREFIXES,
  CommentSyntax,
  DocLike,
  FALLBACK_PREFIXES,
} from "../commentParser";

// Builds a CommentSyntax from the static maps, mirroring languageConfig.ts resolution
// without pulling in vscode for unit tests.
function syntax(languageId: string): CommentSyntax {
  const linePrefixes = COMMENT_PREFIXES[languageId] ?? [...FALLBACK_PREFIXES];
  return { linePrefixes, block: BLOCK_COMMENT_SYNTAX[languageId] };
}

// Builds a minimal DocLike from an array of line strings.
function mockDoc(lines: string[]): DocLike {
  return {
    lineAt: (i: number) => ({ text: lines[i] }),
    lineCount: lines.length,
  };
}

// ---------------------------------------------------------------------------
// resolveManualRange
// ---------------------------------------------------------------------------

describe("resolveManualRange", () => {
  test("an empty selection becomes the cursor line", () => {
    const range = resolveManualRange(
      {
        isEmpty: true,
        start: { line: 3, character: 5 },
        end: { line: 3, character: 5 },
        active: { line: 3 },
      },
      (line) => (line === 3 ? 12 : 0)
    );
    expect(range).toEqual({ startLine: 3, startChar: 0, endLine: 3, endChar: 12 });
  });

  test("a selection keeps its own start and end", () => {
    const range = resolveManualRange(
      {
        isEmpty: false,
        start: { line: 2, character: 4 },
        end: { line: 6, character: 1 },
        active: { line: 6 },
      },
      () => 0
    );
    expect(range).toEqual({ startLine: 2, startChar: 4, endLine: 6, endChar: 1 });
  });
});

// ---------------------------------------------------------------------------
// collectCommentTargets
// ---------------------------------------------------------------------------

describe("collectCommentTargets", () => {
  test("collects the line comments of the range", () => {
    const doc = mockDoc(["// one", "code();", "// two"]);
    const lines = collectCommentTargets(doc, syntax("javascript"), 0, 2);
    expect(lines.map((l) => [l.line, l.text])).toEqual([
      [0, "one"],
      [2, "two"],
    ]);
  });

  test("a range that starts inside a block comment pulls the block in", () => {
    const doc = mockDoc(["/* start", " * middle", " end */", "after"]);
    const lines = collectCommentTargets(doc, syntax("javascript"), 1, 1);
    expect(lines.map((l) => l.line)).toEqual([0, 1, 2]);
  });

  test("a range that ends inside a block comment pulls the block in", () => {
    const doc = mockDoc(["/* start", " * middle", " end */", "after"]);
    const lines = collectCommentTargets(doc, syntax("javascript"), 0, 1);
    expect(lines.map((l) => l.line)).toEqual([0, 1, 2]);
  });

  test("a range without comments is empty", () => {
    const doc = mockDoc(["code();", "more();"]);
    expect(collectCommentTargets(doc, syntax("javascript"), 0, 1)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// collectStringTargets
// ---------------------------------------------------------------------------

describe("collectStringTargets", () => {
  test("numbers the strings of the range in order", () => {
    const doc = mockDoc(['const a = "one";', "const b = 2;", 'const c = "two";']);
    const entries = collectStringTargets(doc, "javascript", 0, 2);
    expect(entries.map((e) => [e.id, e.line, e.info.text])).toEqual([
      [0, 0, "one"],
      [1, 2, "two"],
    ]);
  });

  test("only the strings inside the range are collected", () => {
    const doc = mockDoc(['const a = "one";', 'const b = "two";']);
    const entries = collectStringTargets(doc, "javascript", 1, 1);
    expect(entries.map((e) => e.line)).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// selectTranslatedLines / selectTranslatedStrings
// ---------------------------------------------------------------------------

describe("selectTranslatedLines", () => {
  test("drops a translation that says the same as its source", () => {
    const source = new Map([[1, "Hello"]]);
    const kept = selectTranslatedLines(
      [
        { line: 1, text: "hello" },
        { line: 2, text: "你好" },
      ],
      source
    );
    expect(kept).toEqual([{ line: 2, text: "你好" }]);
  });
});

describe("selectTranslatedStrings", () => {
  test("keeps the translations that differ and drops the unknown ids", () => {
    const entries = collectStringTargets(mockDoc(['const a = "one";']), "javascript", 0, 0);
    const translated = selectTranslatedStrings(entries, [
      { line: 0, text: "一" },
      { line: 99, text: "lost" },
    ]);
    expect(translated.get(0)).toBe("一");
    expect(translated.size).toBe(1);
  });

  test("drops a translation that says the same as its source", () => {
    const entries = collectStringTargets(mockDoc(['const a = "one";']), "javascript", 0, 0);
    const translated = selectTranslatedStrings(entries, [{ line: 0, text: "one" }]);
    expect(translated.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// buildCommentEditTargets
// ---------------------------------------------------------------------------

describe("buildCommentEditTargets — replace", () => {
  test("a line comment: the text behind the marker is replaced", () => {
    const doc = mockDoc(["// 你好"]);
    const lines = collectCommentTargets(doc, syntax("javascript"), 0, 0);
    const targets = buildCommentEditTargets(
      [{ line: 0, text: "Hello" }],
      new Map(lines.map((l) => [l.line, l])),
      "replace",
      (line) => doc.lineAt(line).text
    );
    expect(targets).toEqual([{ line: 0, start: 2, end: 5, text: " Hello" }]);
  });

  test("an inline comment: the marker stays", () => {
    const doc = mockDoc(["const a = 1; // 你好"]);
    const lines = collectCommentTargets(doc, syntax("javascript"), 0, 0);
    const targets = buildCommentEditTargets(
      [{ line: 0, text: "Hello" }],
      new Map(lines.map((l) => [l.line, l])),
      "replace",
      (line) => doc.lineAt(line).text
    );
    expect(targets).toEqual([{ line: 0, start: 15, end: 18, text: " Hello" }]);
  });

  test("a block comment: the closing delimiter is preserved", () => {
    const doc = mockDoc(["/* 你好 */"]);
    const lines = collectCommentTargets(doc, syntax("javascript"), 0, 0);
    const targets = buildCommentEditTargets(
      [{ line: 0, text: "Hello" }],
      new Map(lines.map((l) => [l.line, l])),
      "replace",
      (line) => doc.lineAt(line).text
    );
    expect(targets).toEqual([{ line: 0, start: 2, end: 6, text: " Hello " }]);
  });

  test("a translation without its comment line is skipped", () => {
    const targets = buildCommentEditTargets(
      [{ line: 7, text: "Hello" }],
      new Map(),
      "replace",
      () => ""
    );
    expect(targets).toEqual([]);
  });
});

describe("buildCommentEditTargets — insert", () => {
  test("a line comment: the translation comes before the original", () => {
    const doc = mockDoc(["// 你好"]);
    const lines = collectCommentTargets(doc, syntax("javascript"), 0, 0);
    const targets = buildCommentEditTargets(
      [{ line: 0, text: "Hello" }],
      new Map(lines.map((l) => [l.line, l])),
      "insert",
      (line) => doc.lineAt(line).text
    );
    expect(targets).toEqual([
      { line: 0, start: 2, end: 5, text: " Hello // 你好" },
    ]);
  });

  test("a block comment: the original becomes a parenthetical", () => {
    const doc = mockDoc(["/* 你好 */"]);
    const lines = collectCommentTargets(doc, syntax("javascript"), 0, 0);
    const targets = buildCommentEditTargets(
      [{ line: 0, text: "Hello" }],
      new Map(lines.map((l) => [l.line, l])),
      "insert",
      (line) => doc.lineAt(line).text
    );
    expect(targets).toEqual([
      { line: 0, start: 2, end: 6, text: " Hello (你好) " },
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildStringEditTargets / buildStringOverlayLines
// ---------------------------------------------------------------------------

describe("buildStringEditTargets", () => {
  test("the quotes are kept — only the content is replaced", () => {
    const doc = mockDoc(['const a = "one";']);
    const entries = collectStringTargets(doc, "javascript", 0, 0);
    const targets = buildStringEditTargets(entries, new Map([[0, "一"]]));
    expect(targets).toEqual([{ line: 0, start: 11, end: 14, text: "一" }]);
  });

  test("several strings on one line are replaced right to left", () => {
    const doc = mockDoc(['f("one", "two");']);
    const entries = collectStringTargets(doc, "javascript", 0, 0);
    const targets = buildStringEditTargets(
      entries,
      new Map([
        [0, "一"],
        [1, "二"],
      ])
    );
    expect(targets).toEqual([
      { line: 0, start: 10, end: 13, text: "二" },
      { line: 0, start: 3, end: 6, text: "一" },
    ]);
  });

  test("a translation without its string is skipped", () => {
    const doc = mockDoc(['const a = "one";']);
    const entries = collectStringTargets(doc, "javascript", 0, 0);
    const targets = buildStringEditTargets(entries, new Map([[42, "lost"]]));
    expect(targets).toEqual([]);
  });
});

describe("buildStringOverlayLines", () => {
  test("one line per source line, the strings joined with a bar", () => {
    const doc = mockDoc(['f("one", "two");']);
    const entries = collectStringTargets(doc, "javascript", 0, 0);
    const lines = buildStringOverlayLines(
      entries,
      new Map([
        [0, "一"],
        [1, "二"],
      ])
    );
    expect(lines).toEqual([{ line: 0, text: '"一" | "二"' }]);
  });
});
