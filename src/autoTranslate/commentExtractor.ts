/**
 * Comment extraction adapter — the only place where the automatic translation
 * touches vscode-specific comment resolution.
 *
 * It stays thin: resolve the comment syntax of the document's language, then
 * hand the document over to the pure extractor of commentUnits.ts, which
 * decides the request units.
 */

import { getCommentSyntax } from "../languageConfig";
import { extractCommentRequestUnits } from "./commentUnits";
import type { LineExtractor } from "./ports";
import type { AutoTranslateDocument, AutoTranslateRequestUnit } from "./types";

/** Extracts the comment lines of a document — the content of a 代码文件. */
export function createCommentExtractor(): LineExtractor {
  return {
    async extract(doc: AutoTranslateDocument): Promise<AutoTranslateRequestUnit[]> {
      const syntax = await getCommentSyntax(doc.languageId);
      return extractCommentRequestUnits(doc, syntax).map((unit, index) => ({
        index,
        lines: unit.lines,
      }));
    },
  };
}
