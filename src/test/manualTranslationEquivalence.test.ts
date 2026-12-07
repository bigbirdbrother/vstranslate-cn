import { buildCommentEditTargets, buildStringEditTargets, buildStringOverlayLines, collectStringTargets } from "../manualTranslation";
import { extractCommentLines, expandRangeForBlocks, CommentSyntax, DocLike, COMMENT_PREFIXES, BLOCK_COMMENT_SYNTAX, FALLBACK_PREFIXES } from "../commentParser";
import { extractStrings, StringInfo } from "../stringParser";
import { isSameAsSource } from "../translationParser";

// ---------------------------------------------------------------------------
// The OLD implementations, copied verbatim from src/extension.ts @ 20f6384.
// They are the reference behaviour: the new module must match them exactly.
// ---------------------------------------------------------------------------

interface OldCommentInfo { text: string; prefix: string; prefixStart: number; suffix: string; suffixStart: number; }
interface OldCommentLine extends OldCommentInfo { line: number; }
interface OldTranslationResult { translations: { line: number; text: string }[]; infoByLine: Map<number, OldCommentLine>; }
interface OldStringEntry { id: number; line: number; info: StringInfo; }

function oldBuildEdit(
  doc: DocLike,
  result: OldTranslationResult,
  mode: "replace" | "insert"
): { line: number; start: number; end: number; text: string }[] {
  const out: { line: number; start: number; end: number; text: string }[] = [];
  for (const t of result.translations) {
    const info = result.infoByLine.get(t.line);
    if (!info) { continue; }
    const commentStart = info.prefixStart + info.prefix.length;
    const contentEnd = info.suffix ? info.suffixStart : doc.lineAt(t.line).text.length;
    const range = { line: t.line, start: commentStart, end: contentEnd };
    let replacement: string;
    if (mode === "replace") {
      replacement = info.suffix ? ` ${t.text} ` : ` ${t.text}`;
    } else {
      replacement = info.suffix
        ? ` ${t.text} (${info.text}) `
        : ` ${t.text} ${info.prefix} ${info.text}`;
    }
    out.push({ ...range, text: replacement });
  }
  return out;
}

function oldBuildStringEdit(
  result: { entries: OldStringEntry[]; translated: Map<number, string> }
): { line: number; start: number; end: number; text: string }[] {
  const entryById = new Map(result.entries.map((e) => [e.id, e]));
  const byLine = new Map<number, { info: StringInfo; translation: string }[]>();
  for (const [id, translation] of result.translated) {
    const entry = entryById.get(id);
    if (!entry) { continue; }
    const arr = byLine.get(entry.line) ?? [];
    arr.push({ info: entry.info, translation });
    byLine.set(entry.line, arr);
  }
  const out: { line: number; start: number; end: number; text: string }[] = [];
  for (const [line, replacements] of byLine) {
    replacements.sort((a, b) => b.info.start - a.info.start);
    for (const { info, translation } of replacements) {
      out.push({ line, start: info.start + 1, end: info.end, text: translation });
    }
  }
  return out;
}

function oldBuildStringOverlay(
  result: { entries: OldStringEntry[]; translated: Map<number, string> }
): { line: number; text: string }[] {
  const entryById = new Map(result.entries.map((e) => [e.id, e]));
  const byLine = new Map<number, string[]>();
  for (const [id, translation] of result.translated) {
    const entry = entryById.get(id);
    if (!entry) { continue; }
    const q = entry.info.quoteChar;
    const arr = byLine.get(entry.line) ?? [];
    arr.push(`${q}${translation}${q}`);
    byLine.set(entry.line, arr);
  }
  return [...byLine.entries()].map(([line, texts]) => ({ line, text: texts.join(" | ") }));
}

function oldCollectCommentLines(
  doc: DocLike,
  syntax: CommentSyntax,
  startLine: number,
  endLine: number
): OldCommentLine[] {
  let from = startLine;
  let to = endLine;
  if (syntax.block) {
    const expanded = expandRangeForBlocks(doc, from, to, syntax.block);
    from = expanded.startLine;
    to = expanded.endLine;
  }
  return extractCommentLines(doc, syntax, { startLine: from, endLine: to }) as OldCommentLine[];
}

function oldCollectStringEntries(
  doc: DocLike,
  languageId: string,
  startLine: number,
  endLine: number
): OldStringEntry[] {
  const entries: OldStringEntry[] = [];
  let id = 0;
  for (let i = startLine; i <= endLine; i++) {
    for (const info of extractStrings(doc.lineAt(i).text, languageId)) {
      entries.push({ id: id++, line: i, info });
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------

function mockDoc(lines: string[]): DocLike {
  return { lineAt: (i: number) => ({ text: lines[i] }), lineCount: lines.length };
}

function syntax(languageId: string): CommentSyntax {
  const linePrefixes = COMMENT_PREFIXES[languageId] ?? [...FALLBACK_PREFIXES];
  return { linePrefixes, block: BLOCK_COMMENT_SYNTAX[languageId] };
}

/** A tiny deterministic PRNG so the fuzz cases are reproducible. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const DOCUMENTS: { languageId: string; lines: string[] }[] = [
  {
    languageId: "javascript",
    lines: [
      "// 你好世界",
      "const a = 1; // 行内注释",
      "/* 块注释 */",
      "const s = \"字符串值\";",
      "/*",
      " * 多行块注释",
      " */",
      "function f() { return \"x\"; } // 结尾注释",
      "const arr = [\"a\", \"b\"];",
      "//",
      "/* 只有空白的块 */",
      "const t = `模板${x}字符串`;",
    ],
  },
  {
    languageId: "python",
    lines: [
      "# 定义一个数",
      "value = 42  # 尾随注释",
      "text = '单引号字符串'",
      "def f():",
      "    # 缩进注释",
      "    return text",
    ],
  },
  {
    languageId: "java",
    lines: [
      "/** JavaDoc 风格 */",
      "public class A { /* 字段 */ int x = 1; }",
      "String s = \"value\";",
    ],
  },
];

describe("new module matches the old implementation exactly", () => {
  test("comment edit targets are identical for every document and mode", () => {
    for (const { languageId, lines } of DOCUMENTS) {
      const doc = mockDoc(lines);
      const s = syntax(languageId);
      const oldLines = oldCollectCommentLines(doc, s, 0, lines.length - 1);
      const infoByLine = new Map(oldLines.map((l) => [l.line, l]));
      const translations = oldLines.map((l) => ({ line: l.line, text: `译${l.line}` }));

      for (const mode of ["replace", "insert"] as const) {
        const oldTargets = oldBuildEdit(doc, { translations, infoByLine }, mode);
        const newTargets = buildCommentEditTargets(
          translations,
          infoByLine,
          mode,
          (line) => doc.lineAt(line).text
        );
        expect(newTargets).toEqual(oldTargets);
      }
    }
  });

  test("string edit targets and overlay lines are identical", () => {
    for (const { languageId, lines } of DOCUMENTS) {
      const doc = mockDoc(lines);
      const oldEntries = oldCollectStringEntries(doc, languageId, 0, lines.length - 1);
      const newEntries = collectStringTargets(doc, languageId, 0, lines.length - 1);
      expect(newEntries).toEqual(oldEntries);

      const translated = new Map<number, string>();
      for (const entry of newEntries) { translated.set(entry.id, `译${entry.id}`); }

      expect(buildStringEditTargets(newEntries, translated)).toEqual(
        oldBuildStringEdit({ entries: oldEntries, translated })
      );
      expect(buildStringOverlayLines(newEntries, translated)).toEqual(
        oldBuildStringOverlay({ entries: oldEntries, translated })
      );
    }
  });

  test("fuzzed comment edits stay identical", () => {
    const random = makeRandom(20261207);
    const fragments = [
      "// 注释",
      "code();",
      "/* 块 */",
      "const x = \"str\";",
      "  // 缩进注释",
      "/*",
      " */",
      "let y = 'q';",
    ];
    for (let round = 0; round < 200; round++) {
      const lineCount = 1 + Math.floor(random() * 8);
      const lines: string[] = [];
      for (let i = 0; i < lineCount; i++) {
        lines.push(fragments[Math.floor(random() * fragments.length)]);
      }
      const doc = mockDoc(lines);
      const s = syntax("javascript");
      const oldLines = oldCollectCommentLines(doc, s, 0, lines.length - 1);
      const infoByLine = new Map(oldLines.map((l) => [l.line, l]));
      const translations = oldLines.map((l) => ({ line: l.line, text: `T${l.line}` }));

      for (const mode of ["replace", "insert"] as const) {
        expect(
          buildCommentEditTargets(translations, infoByLine, mode, (line) => doc.lineAt(line).text)
        ).toEqual(oldBuildEdit(doc, { translations, infoByLine }, mode));
      }
    }
  });

  test("the same-as-source filter behaves identically", () => {
    const raw = [
      { line: 1, text: "Hello" },
      { line: 2, text: "你好" },
      { line: 3, text: "" },
    ];
    const sources = new Map([[1, "hello"], [3, ""]]);
    const kept = raw.filter((t) => !isSameAsSource(t.text, sources.get(t.line) ?? ""));
    expect(kept.map((t) => t.line)).toEqual([2]);
  });
});
