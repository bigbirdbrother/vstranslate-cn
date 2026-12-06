/**
 * 从一次文档变化里算出受影响的行号。
 *
 * 纯函数、无 vscode 依赖：接线层把 vscode 的 `contentChanges` 转换成这里
 * 的最小结构传进来，控制器因此知道「哪些行被改了」。
 *
 * 本模块不得 import vscode —— 它被接线层与测试共用。
 */

/** 一次内容变化的最小视图（vscode 的 `TextDocumentContentChangeEvent` 满足它）。 */
export interface ContentChangeLike {
  /** 被替换范围的起始行号（0 基）。 */
  readonly startLine: number;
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
 * 一次变化影响的是「被替换的那一行」加上「新插入的行」：插入多行时，新插入
 * 的行也算受影响的行。
 */
export function computeChangedLines(changes: readonly ContentChangeLike[]): number[] {
  const lines = new Set<number>();
  for (const change of changes) {
    const inserted = countNewlines(change.text);
    for (let offset = 0; offset <= inserted; offset += 1) {
      lines.add(change.startLine + offset);
    }
  }
  return [...lines].sort((a, b) => a - b);
}
