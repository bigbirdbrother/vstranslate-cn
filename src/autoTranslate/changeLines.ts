/**
 * 从一次文档变化里算出受影响的行号。
 *
 * 纯函数、无 vscode 依赖：接线层把 vscode 的 `contentChanges` 转换成这里
 * 的最小结构传进来，控制器因此知道「哪些行被改了」。
 *
 * 本模块不得 import vscode —— 它被接线层与测试共用。
 */

/** 一次内容变化的最小视图（接线层从 vscode 的变化事件转换而来）。 */
export interface ContentChangeLike {
  /** 被替换范围的起始行号（0 基）。 */
  readonly startLine: number;
  /** 被替换范围的结束行号（0 基）。 */
  readonly endLine: number;
  /** 替换成的新文本。 */
  readonly text: string;
}

/** 文本里的换行符个数。 */
function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) { count += 1; }
  }
  return count;
}

/**
 * 受影响的行号（0 基，升序）。
 *
 * 一次变化影响的是：
 * - 被替换范围覆盖的行（`startLine` … `endLine`）：多行删除时，被删掉的
 *   每一行都受影响，不能只算首行；
 * - 新插入文本占的行：从 `startLine` 起，新文本有几个换行就占几行。
 */
export function computeChangedLines(changes: readonly ContentChangeLike[]): number[] {
  const lines = new Set<number>();
  for (const change of changes) {
    // 被替换范围覆盖的行。
    const lastLine = Math.max(change.startLine, change.endLine);
    for (let line = change.startLine; line <= lastLine; line += 1) {
      lines.add(line);
    }

    // 新插入文本占的行。
    const inserted = countNewlines(change.text);
    for (let offset = 0; offset <= inserted; offset += 1) {
      lines.add(change.startLine + offset);
    }
  }
  return [...lines].sort((a, b) => a - b);
}
