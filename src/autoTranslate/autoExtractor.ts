/**
 * 自动翻译的行提取分派 —— 按文档的 languageId 决定走哪种内容模式。
 *
 * - `markdown`：全文翻译（正文逐行，跳过空行 / frontmatter / 围栏代码块）；
 * - 其它语言：注释翻译（只提取注释行）。
 *
 * 分派只影响**自动翻译**；手动翻译命令始终走注释提取路径。
 */

import { createCommentExtractor } from "./commentExtractor";
import { createMarkdownExtractor } from "./markdownExtractor";
import type { LineExtractor } from "./ports";
import type { AutoTranslateDocument, AutoTranslateRequestUnit } from "./types";

/** 走全文翻译的 languageId（只有 markdown；mdx 等不算）。 */
export const FULL_TEXT_LANGUAGE_IDS: readonly string[] = ["markdown"];

/** 该文档是否走全文翻译。 */
export function isFullTextDocument(doc: AutoTranslateDocument): boolean {
  return FULL_TEXT_LANGUAGE_IDS.includes(doc.languageId);
}

/** 创建自动翻译的行提取器（按 languageId 分派内容模式）。 */
export function createAutoExtractor(): LineExtractor {
  const fullTextExtractor = createMarkdownExtractor();
  const commentExtractor = createCommentExtractor();

  return {
    async extract(doc: AutoTranslateDocument): Promise<AutoTranslateRequestUnit[]> {
      if (isFullTextDocument(doc)) {
        return await fullTextExtractor.extract(doc);
      }
      return await commentExtractor.extract(doc);
    },
  };
}
