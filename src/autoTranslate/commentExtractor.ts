/**
 * Comment extraction adapter — the only place where the automatic translation
 * touches vscode-specific comment resolution.
 *
 * It stays thin: resolve the comment syntax of the document's language, then
 * hand the comment lines over to the pure extractor of commentParser.ts.
 */

import { getCommentSyntax } from "../languageConfig";
import { extractCommentLines } from "../commentParser";
import type { LineExtractor } from "./ports";
import type { AutoTranslateDocument, AutoTranslateLine } from "./types";

/** Extracts the comment lines of a document — the content of a 代码文件. */
export function createCommentExtractor(): LineExtractor {
  return {
    async extract(doc: AutoTranslateDocument): Promise<AutoTranslateLine[]> {
      const syntax = await getCommentSyntax(doc.languageId);
      return extractCommentLines(doc, syntax).map((line) => ({
        line: line.line,
        text: line.text,
      }));
    },
  };
}
