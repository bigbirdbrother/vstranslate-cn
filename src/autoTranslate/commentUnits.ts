/**
 * 注释翻译的请求单元切分 —— 纯函数，不依赖 vscode。
 *
 * 切分规则：
 * - 行注释、单行块注释：一行一个请求单元；
 * - 多行块注释：按源码行号相邻关系切成最大的连续段。注释提取会丢弃
 *   内容为空的块注释内部行，所以「相邻两个被保留的行之间行号差大于 1」
 *   就说明中间夹着被丢弃的行 —— 那里是切点；
 * - 连续段超过 COMMENT_SEGMENT_MAX_LINES 行时，从段首每这么多行再切一次，
 *   最后一段可能更短；
 * - 两个独立的注释块即使源码行号相邻也不合并。
 *
 * 注释的识别与文本的裁剪都交给 commentParser.ts 的现成函数：这个模块
 * 只决定「哪些行在同一个请求单元里」，不复制任何解析规则。
 */

import { extractCommentLines, opensUnclosedBlock } from "../commentParser";
import type { CommentSyntax, DocLike } from "../commentParser";
import type { AutoTranslateLine, AutoTranslateRequestUnit } from "./types";

/** 一个连续段里最多放多少行（超出就从段首再切）。 */
export const COMMENT_SEGMENT_MAX_LINES = 15;

/**
 * 按注释语义把文档切成请求单元。
 *
 * @param maxLines 单个连续段最多放多少行（默认 COMMENT_SEGMENT_MAX_LINES）。
 */
export function extractCommentRequestUnits(
  doc: DocLike,
  syntax: CommentSyntax,
  maxLines: number = COMMENT_SEGMENT_MAX_LINES
): AutoTranslateRequestUnit[] {
  const limit = Math.max(1, Math.trunc(maxLines) || 1);

  // 被保留的行：文本与手动翻译用的完全一致（同一个提取函数）。
  const kept: AutoTranslateLine[] = extractCommentLines(doc, syntax).map((line) => ({
    line: line.line,
    text: line.text,
  }));

  // 结构扫描：哪些源码行属于同一个多行块注释。
  const blockOfLine = scanBlockIds(doc, syntax.block);

  const units: AutoTranslateRequestUnit[] = [];
  /** 多行块注释里的行，按块 id 分组（不同块之间不合并）。 */
  const blockLines = new Map<number, AutoTranslateLine[]>();

  for (const line of kept) {
    const blockId = blockOfLine.get(line.line);
    if (blockId === undefined) {
      // 行注释与单行块注释：一行一个请求单元。
      units.push({ index: units.length, lines: [line] });
      continue;
    }
    const group = blockLines.get(blockId) ?? [];
    group.push(line);
    blockLines.set(blockId, group);
  }

  for (const group of blockLines.values()) {
    for (const segment of splitAtDiscardedLines(group)) {
      for (const part of splitByLimit(segment, limit)) {
        units.push({ index: units.length, lines: part });
      }
    }
  }

  units.sort((a, b) => a.lines[0].line - b.lines[0].line);
  // 排序之后单元序号要重排 —— 日志里报的序号得跟派发顺序一致。
  return units.map((unit, index) => ({ index, lines: unit.lines }));
}

/**
 * 标出每个源码行属于哪个多行块注释。
 *
 * 状态机与 commentParser.ts 的块注释扫描一致：只有「开启了未闭合的块注释」
 * 的行才会开始一个块，块内直到出现闭合标记为止。
 */
function scanBlockIds(
  doc: DocLike,
  block: { open: string; close: string } | undefined
): Map<number, number> {
  const blockOfLine = new Map<number, number>();
  if (!block) { return blockOfLine; }

  let inBlock = false;
  let blockId = 0;

  for (let i = 0; i < doc.lineCount; i += 1) {
    const raw = doc.lineAt(i).text;

    if (inBlock) {
      blockOfLine.set(i, blockId);
      if (raw.indexOf(block.close) !== -1) { inBlock = false; }
      continue;
    }

    if (opensUnclosedBlock(raw, block)) {
      blockId += 1;
      blockOfLine.set(i, blockId);
      inBlock = true;
    }
  }

  return blockOfLine;
}

/**
 * 把一个块里的行切成最大的连续段。
 *
 * 行号差大于 1 说明中间夹着被丢弃的行（内容为空的注释行）—— 那里是切点。
 */
function splitAtDiscardedLines(lines: AutoTranslateLine[]): AutoTranslateLine[][] {
  const sorted = [...lines].sort((a, b) => a.line - b.line);
  const segments: AutoTranslateLine[][] = [];
  let current: AutoTranslateLine[] = [];

  for (const line of sorted) {
    const previous = current[current.length - 1];
    if (previous && line.line - previous.line > 1) {
      segments.push(current);
      current = [];
    }
    current.push(line);
  }

  if (current.length > 0) { segments.push(current); }
  return segments;
}

/** 从段首起每 limit 行切一段，最后一段可能更短。 */
function splitByLimit(lines: AutoTranslateLine[], limit: number): AutoTranslateLine[][] {
  const parts: AutoTranslateLine[][] = [];
  for (let i = 0; i < lines.length; i += limit) {
    parts.push(lines.slice(i, i + limit));
  }
  return parts;
}
