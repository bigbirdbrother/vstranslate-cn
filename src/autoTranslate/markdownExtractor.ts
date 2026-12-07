/**
 * Markdown 全文提取适配器 —— 自动翻译里「哪些行要翻译」的 vscode 侧薄适配。
 *
 * 它只做一件事：把文档读成纯文本行，交给 markdownParser.ts 的纯函数判定，
 * 再按 MARKDOWN_UNIT_SIZE 行组成请求单元。队列/缓存/防抖等行为都在控制器里，
 * 与内容模式无关。
 */

import { extractMarkdownBodyLines } from "../markdownParser";
import { MARKDOWN_UNIT_SIZE } from "./constants";
import type { LineExtractor } from "./ports";
import type { AutoTranslateDocument, AutoTranslateRequestUnit } from "./types";

/** 提取 Markdown 文档的正文行（全文翻译），按固定行数组成请求单元。 */
export function createMarkdownExtractor(): LineExtractor {
  return {
    extract(doc: AutoTranslateDocument): AutoTranslateRequestUnit[] {
      const lines: string[] = [];
      for (let i = 0; i < doc.lineCount; i += 1) {
        lines.push(doc.lineAt(i).text);
      }
      const bodyLines = extractMarkdownBodyLines(lines);

      const units: AutoTranslateRequestUnit[] = [];
      for (let i = 0; i < bodyLines.length; i += MARKDOWN_UNIT_SIZE) {
        units.push({
          index: units.length,
          lines: bodyLines.slice(i, i + MARKDOWN_UNIT_SIZE),
        });
      }
      return units;
    },
  };
}
