/**
 * The manual translation's pure core — the part of the manual translation that
 * does not need VS Code at runtime.
 *
 * The commands in `extension.ts` are a thin shell: they read the editor
 * state, call the functions here, and write the result back. Everything that
 * decides *what* to translate and *what* to write lives here, so the manual
 * translation's behaviour is pinned by unit tests instead of by a manual
 * A/B run in the editor.
 *
 * This module must not import vscode.
 */

import {
  CommentLine,
  CommentSyntax,
  DocLike,
  expandRangeForBlocks,
  extractCommentLines,
} from "./commentParser";
import { StringInfo, extractStrings } from "./stringParser";
import { isSameAsSource } from "./translationParser";

// ---------------------------------------------------------------------------
// Ranges
// ---------------------------------------------------------------------------

/**
 * The range the manual translation works on.
 *
 * A selection's own start/end characters are kept as they are; the cursor
 * line becomes a range covering the whole line.
 */
export interface ManualRange {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
}

/** The selection of an editor, reduced to what the range depends on. */
export interface SelectionLike {
  isEmpty: boolean;
  start: { line: number; character: number };
  end: { line: number; character: number };
  active: { line: number };
}

/**
 * The range a manual translation acts on: the selection when there is one,
 * otherwise the line the cursor is on.
 */
export function resolveManualRange(
  selection: SelectionLike,
  /** The length of a line, used for the cursor line's end. */
  lineLengthAt: (line: number) => number
): ManualRange {
  if (!selection.isEmpty) {
    return {
      startLine: selection.start.line,
      startChar: selection.start.character,
      endLine: selection.end.line,
      endChar: selection.end.character,
    };
  }
  const line = selection.active.line;
  return { startLine: line, startChar: 0, endLine: line, endChar: lineLengthAt(line) };
}

// ---------------------------------------------------------------------------
// What to translate
// ---------------------------------------------------------------------------

/**
 * The comment lines to translate within a range.
 *
 * The range is first expanded to fully cover the block comments it touches,
 * so a selection that starts inside a block comment still translates the
 * whole block.
 */
export function collectCommentTargets(
  doc: DocLike,
  syntax: CommentSyntax,
  startLine: number,
  endLine: number
): CommentLine[] {
  let from = startLine;
  let to = endLine;
  if (syntax.block) {
    const expanded = expandRangeForBlocks(doc, from, to, syntax.block);
    from = expanded.startLine;
    to = expanded.endLine;
  }
  return extractCommentLines(doc, syntax, { startLine: from, endLine: to });
}

/** One string literal of a document, with the id the translation request uses. */
export interface StringEntry {
  id: number;
  line: number;
  info: StringInfo;
}

/** The string literals to translate within a line range. */
export function collectStringTargets(
  doc: DocLike,
  languageId: string,
  startLine: number,
  endLine: number
): StringEntry[] {
  const entries: StringEntry[] = [];
  let id = 0;
  for (let line = startLine; line <= endLine; line++) {
    for (const info of extractStrings(doc.lineAt(line).text, languageId)) {
      entries.push({ id: id++, line, info });
    }
  }
  return entries;
}

/**
 * Keeps the translations that say something.
 *
 * A translation identical to its source adds nothing to the reader, so it is
 * dropped — the same rule the automatic translation uses.
 *
 * A result whose key is unknown is kept: the caller decides what to do with
 * a translation it cannot place.
 */
export function selectTranslatedLines(
  raw: { line: number; text: string }[],
  /** The source of each key, by the key the request used. */
  sourceByKey: Map<number, string>
): { line: number; text: string }[] {
  return raw.filter((t) => !isSameAsSource(t.text, sourceByKey.get(t.line) ?? ""));
}

/**
 * The string translations that say something, by the id of their string.
 *
 * A result whose id is unknown is dropped — a translation without its string
 * cannot be written back.
 */
export function selectTranslatedStrings(
  entries: StringEntry[],
  raw: { line: number; text: string }[]
): Map<number, string> {
  const entryById = new Map(entries.map((e) => [e.id, e]));
  const translated = new Map<number, string>();
  for (const result of raw) {
    const entry = entryById.get(result.line);
    if (entry && !isSameAsSource(result.text, entry.info.text)) {
      translated.set(result.line, result.text);
    }
  }
  return translated;
}

// ---------------------------------------------------------------------------
// What to write
// ---------------------------------------------------------------------------

/**
 * One replacement: the text between two characters of a line.
 *
 * `end` is exclusive — it is the position right after the replaced text.
 */
export interface EditTarget {
  line: number;
  start: number;
  end: number;
  text: string;
}

/** How a translation is written back into the document. */
export type EditMode = "replace" | "insert";

/**
 * The replacements that write a comment translation back.
 *
 * The comment's marker is kept: the text between the marker and the closing
 * delimiter (block comments) or the end of the line (line comments) is what
 * gets replaced. In `insert` mode the original text stays and the
 * translation is added next to it.
 */
export function buildCommentEditTargets(
  translations: { line: number; text: string }[],
  infoByLine: Map<number, CommentLine>,
  mode: EditMode,
  /** The full text of a line, used for the end of a line comment. */
  lineTextAt: (line: number) => string
): EditTarget[] {
  const targets: EditTarget[] = [];
  for (const translation of translations) {
    const info = infoByLine.get(translation.line);
    if (!info) { continue; }
    const commentStart = info.prefixStart + info.prefix.length;
    // For block comments: replace only up to the closing delimiter so it is preserved.
    // For line comments: the suffix is "" and the content ends at the line's end.
    const contentEnd = info.suffix ? info.suffixStart : lineTextAt(translation.line).length;
    const text =
      mode === "replace"
        ? // A trailing space before */ so the result is /* translation */ not /* translation*/
          (info.suffix ? ` ${translation.text} ` : ` ${translation.text}`)
        : // For block comments, nesting /* */ markers is not valid C/CSS syntax, so
          // keep the original as a parenthetical rather than re-using the prefix.
          (info.suffix
            ? ` ${translation.text} (${info.text}) `
            : ` ${translation.text} ${info.prefix} ${info.text}`);
    targets.push({ line: translation.line, start: commentStart, end: contentEnd, text });
  }
  return targets;
}

/**
 * The replacements that write a string translation back.
 *
 * The quotes are kept — only the content between them is replaced. The
 * replacements of one line are ordered right to left, so the positions of the
 * following replacements stay valid.
 */
export function buildStringEditTargets(
  entries: StringEntry[],
  translated: Map<number, string>
): EditTarget[] {
  const entryById = new Map(entries.map((e) => [e.id, e]));
  const byLine = new Map<number, { info: StringInfo; translation: string }[]>();
  for (const [id, translation] of translated) {
    const entry = entryById.get(id);
    if (!entry) { continue; }
    const arr = byLine.get(entry.line) ?? [];
    arr.push({ info: entry.info, translation });
    byLine.set(entry.line, arr);
  }

  const targets: EditTarget[] = [];
  for (const [line, replacements] of byLine) {
    replacements.sort((a, b) => b.info.start - a.info.start); // right-to-left
    for (const { info, translation } of replacements) {
      targets.push({ line, start: info.start + 1, end: info.end, text: translation });
    }
  }
  return targets;
}

/**
 * The lines the string overlay shows.
 *
 * Multiple strings on the same source line are joined with " | ".
 */
export function buildStringOverlayLines(
  entries: StringEntry[],
  translated: Map<number, string>
): { line: number; text: string }[] {
  const entryById = new Map(entries.map((e) => [e.id, e]));
  const byLine = new Map<number, string[]>();
  for (const [id, translation] of translated) {
    const entry = entryById.get(id);
    if (!entry) { continue; }
    const quote = entry.info.quoteChar;
    const arr = byLine.get(entry.line) ?? [];
    arr.push(`${quote}${translation}${quote}`);
    byLine.set(entry.line, arr);
  }
  return [...byLine.entries()].map(([line, texts]) => ({ line, text: texts.join(" | ") }));
}
