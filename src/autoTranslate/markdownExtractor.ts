/**
 * Markdown 全文提取适配器 —— 自动翻译里「哪些行要翻译」的 vscode 侧薄适配。
 *
 * 它只做一件事：把文档读成纯文本行，交给 markdownParser.ts 的纯函数判定。
 * 队列/缓存/防抖等行为都在控制器里，与内容模式无关。
 */

import { extractMarkdownBodyLines } from "../markdownParser";
import type { LineExtractor } from "./ports";
import type { AutoTranslateDocument, AutoTranslateLine } from "./types";

/** 提取 Markdown 文档的正文行（全文翻译）。 */
export function createMarkdownExtractor(): LineExtractor {
  return {
    extract(doc: AutoTranslateDocument): AutoTranslateLine[] {
      const lines: string[] = [];
      for (let i = 0; i < doc.lineCount; i += 1) {
        lines.push(doc.lineAt(i).text);
      }
      return extractMarkdownBodyLines(lines);
    },
  };
}
