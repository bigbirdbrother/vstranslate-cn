/**
 * 测试用的请求单元构造 —— 提取器在真实运行时怎么切分，测试替身不必重复
 * 那套规则：这里只提供几种固定形状，让每个用例专注自己的断言。
 */

import type { AutoTranslateRequestUnit } from "../../autoTranslate/types";

/** 所有行放进同一个请求单元。 */
export function oneUnit(
  lines: { line: number; text: string }[]
): AutoTranslateRequestUnit[] {
  if (lines.length === 0) { return []; }
  return [{ index: 0, lines }];
}

/** 一行一个请求单元。 */
export function singleLineUnits(
  lines: { line: number; text: string }[]
): AutoTranslateRequestUnit[] {
  return lines.map((line, index) => ({ index, lines: [line] }));
}

/** 每 size 行一个请求单元（最后一段可能更短）。 */
export function groupedUnits(
  lines: { line: number; text: string }[],
  size: number
): AutoTranslateRequestUnit[] {
  const units: AutoTranslateRequestUnit[] = [];
  for (let i = 0; i < lines.length; i += size) {
    units.push({ index: units.length, lines: lines.slice(i, i + size) });
  }
  return units;
}
