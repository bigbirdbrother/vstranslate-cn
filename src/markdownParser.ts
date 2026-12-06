/**
 * Markdown 正文行提取纯函数 —— 全文翻译的「哪一行要翻译」的判定。
 *
 * 这个模块**不得 import vscode**：它只处理纯文本，控制器与测试都能直接用。
 *
 * 术语（见 GLOSSARY.md）：Markdown 文件在自动翻译下走**全文翻译**，
 * 即正文逐行翻译，而不是提取注释。
 */

/** 一条待翻译的 Markdown 正文行。 */
export interface MarkdownLine {
  /** 文档中的 0 基行号。 */
  line: number;
  /** 待翻译的原文（该行的原文，不做 trim 改写）。 */
  text: string;
}

/** YAML frontmatter 的起始分隔行（只在文档开头成立）。 */
const FRONTMATTER_OPEN = "---";

/** YAML frontmatter 的结束分隔行（`---` 或 `...`）。 */
const FRONTMATTER_CLOSE = ["---", "..."];

/** 一个围栏标记：至少 3 个同字符（``` 或 ~~~）。 */
interface FenceMarker {
  /** 围栏字符（` 或 ~）。 */
  char: string;
  /** 围栏长度（至少 3）—— 结束标记不能比开始标记短。 */
  length: number;
}

/** 该行 trim 后是不是只有空白字符。 */
function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

/**
 * 取出该行 trim 后的围栏标记；不是围栏行时是 undefined。
 *
 * 标记是行首连续 3 个以上的同一个 ` 或 ~。
 */
function fenceMarkerOf(trimmed: string): FenceMarker | undefined {
  const char = trimmed[0];
  if (char !== "`" && char !== "~") { return undefined; }
  let length = 0;
  while (trimmed[length] === char) { length += 1; }
  if (length < 3) { return undefined; }
  return { char, length };
}

/** 这个标记能否结束以 `fence` 开始的围栏：同字符，且不短于开始标记。 */
function closesFence(marker: FenceMarker, fence: FenceMarker): boolean {
  return marker.char === fence.char && marker.length >= fence.length;
}

/**
 * 逐行提取 Markdown 正文里要翻译的行。
 *
 * 跳过的行：
 * - 空行（整行只有空白字符）；
 * - YAML frontmatter（**只在文档开头**成立：第 0 行 trim 后是 `---`，
 *   到下一个 trim 后为 `---` 或 `...` 的行为止，这一整段都不翻译，
 *   结束行本身也不翻译）；
 * - 围栏代码块（开启行、块内所有行、结束行都不翻译）。
 *
 * 其余的行原样输出：text 是该行的原文，不 trim、不解析行内标记。
 */
export function extractMarkdownBodyLines(lines: string[]): MarkdownLine[] {
  const result: MarkdownLine[] = [];
  let index = 0;

  // YAML frontmatter：只在文档开头成立（第 0 行 trim 后是 ---）。
  if (lines.length > 0 && lines[0].trim() === FRONTMATTER_OPEN) {
    index = 1;
    while (index < lines.length) {
      const trimmed = lines[index].trim();
      index += 1;
      if (FRONTMATTER_CLOSE.includes(trimmed)) { break; }
    }
    // 没有结束标记时，剩余内容整段都属于 frontmatter，不翻译。
  }

  /** 当前所处的围栏（undefined 表示不在围栏里）。 */
  let fence: FenceMarker | undefined;

  for (; index < lines.length; index += 1) {
    const raw = lines[index];
    const trimmed = raw.trim();
    const marker = fenceMarkerOf(trimmed);

    if (fence) {
      // 围栏内的行都不翻译；遇到能结束围栏的标记行时围栏结束
      // （结束行本身也不翻译）。
      if (marker && closesFence(marker, fence)) { fence = undefined; }
      continue;
    }

    if (marker) {
      // 开启围栏的行本身不翻译。
      fence = marker;
      continue;
    }

    if (isBlank(raw)) { continue; }

    result.push({ line: index, text: raw });
  }

  return result;
}
