export interface LineTranslation {
  line: number;
  text: string;
}

/**
 * Whether a translation says the same as its source (case-insensitive).
 *
 * Such a line adds nothing to the reader, so it is skipped — the shared
 * rule for the automatic translation and the manual translation.
 */
export function isSameAsSource(translated: string, source: string): boolean {
  return translated.toLowerCase() === source.toLowerCase();
}

// Quote pairs some models wrap their answer (or single lines) in.
const QUOTE_PAIRS: [string, string][] = [
  ['"', '"'],
  ["'", "'"],
  ["\u201c", "\u201d"], // “ ”
  ["\u300c", "\u300d"], // 「 」
  ["\u300e", "\u300f"], // 『 』
];

// Every quote character of the pairs above, used to tolerate a stray quote.
const QUOTE_CHARS = new Set<string>(QUOTE_PAIRS.flatMap(([open, close]) => [open, close]));

// Strips the outer quotes of a text that is wrapped in them. Wrapping quotes
// are only removed when they actually come in pairs — an unbalanced quote
// belongs to the content, not to a wrapper.
function stripPairedQuotes(input: string): string {
  let text = input.trim();
  let changed = true;
  while (changed && text.length >= 2) {
    changed = false;
    for (const [open, close] of QUOTE_PAIRS) {
      if (text.startsWith(open) && text.endsWith(close)) {
        text = text.slice(open.length, text.length - close.length).trim();
        changed = true;
        break;
      }
    }
  }
  return text;
}

// A model may put one extra quote in front of the line number ("1|text).
// The number is still readable, so the quote is dropped instead of the line.
function stripOneLeadingQuote(input: string): string {
  const text = input.trim();
  if (text.length > 0 && QUOTE_CHARS.has(text[0])) {
    return text.slice(1).trim();
  }
  return text;
}

/**
 * Parses one line of the "N|translated text" format.
 *
 * The batch path and the streaming path share this function, so both read a
 * response the same way. Lines that do not follow the format are ignored —
 * the caller compares the result count against the requested lines to detect
 * formatting failures.
 */
export function parseTranslationLine(rawLine: string): LineTranslation | undefined {
  const line = stripPairedQuotes(rawLine);
  const separator = line.indexOf("|");
  if (separator === -1) { return undefined; }

  const lineNum = parseInt(stripOneLeadingQuote(line.slice(0, separator)), 10);
  if (isNaN(lineNum)) { return undefined; }

  const text = stripPairedQuotes(line.slice(separator + 1));
  if (!text) { return undefined; }

  return { line: lineNum, text };
}

/**
 * A response-level line parser.
 *
 * It is stateful because a model may wrap its whole answer in one pair of
 * quotes ("1|…\n2|…") — then the opening quote sits on the first line and the
 * closing quote on the last one. Only a parser that remembers the pair can
 * tell that apart from quotes around single lines ("1|…"\n"2|…").
 *
 * The closing quote of a wrapped answer can only be recognised on the last
 * line, so a wrapped answer holds that line back until the next one arrives
 * (`flush` releases it).
 */
export interface TranslationResponseParser {
  /** Feeds one line of the response; returns the translation it completes. */
  push(rawLine: string): LineTranslation | undefined;
  /** Ends the response; returns the translation that was still held back. */
  flush(): LineTranslation | undefined;
}

// A code fence line carries no translation, but it must not decide how the
// response is quoted either — the quotes may wrap the lines inside the fence.
function isCodeFenceLine(line: string): boolean {
  return line.startsWith("```");
}

// Detects whether the whole response is wrapped in one pair of quotes.
//
// A line that opens and closes its own quotes is a quoted line, not a
// wrapper — but only for the symmetric pairs: with "…" the closing quote of
// the wrapper looks exactly like the closing quote of the text, so the pair
// is only settled on the last line (see `flush`).
function detectResponseWrapper(line: string): { open: string; close: string } | undefined {
  for (const [open, close] of QUOTE_PAIRS) {
    if (!line.startsWith(open)) { continue; }
    if (open === close && line.length > 1 && line.endsWith(close)) { return undefined; }
    return { open, close };
  }
  return undefined;
}

export function createTranslationResponseParser(): TranslationResponseParser {
  let wrapper: { open: string; close: string } | undefined;
  let decided = false;
  let openingQuoteTaken = false;
  /** 整段包裹时，最后一行要等下一行到来才知道它是不是最后一行。 */
  let held: LineTranslation | undefined;

  /**
   * 整段包裹的收引号在响应的最后一个字符上 —— 只有最后一行会带着它。
   */
  const withoutClosingQuote = (translation: LineTranslation): LineTranslation | undefined => {
    if (!wrapper) { return translation; }
    if (!translation.text.endsWith(wrapper.close)) { return translation; }
    const text = translation.text.slice(0, translation.text.length - wrapper.close.length).trim();
    if (!text) { return undefined; }
    return { line: translation.line, text };
  };

  return {
    push(rawLine: string): LineTranslation | undefined {
      const line = rawLine.trim();
      if (!line) { return undefined; }

      // 围栏行不带译文 —— 它也不能决定「上一行是不是最后一行」。
      // 围栏可以出现在响应的任何位置（开头的 ``` 与结尾的 ```），
      // 所以这一判断在「是否已决定引号形态」之前做。
      if (isCodeFenceLine(line)) { return undefined; }

      if (!decided) {
        decided = true;
        wrapper = detectResponseWrapper(line);
      }

      let content = line;
      if (wrapper && !openingQuoteTaken) {
        openingQuoteTaken = true;
        content = content.slice(wrapper.open.length).trim();
      }

      const translation = parseTranslationLine(content);
      if (!wrapper) { return translation; }

      // 不是译文的行不能释放扣留的那一行 —— 扣留只由译文行与 flush 决定。
      // 少了这一句，围栏行或垃圾行会把扣留的末行提前放出去，
      // 末行上的收引号就来不及剥掉了。
      if (!translation) { return undefined; }

      // 整段包裹：这一行先留着 —— 下一行来了才知道它是不是最后一行，
      // 也就才知道它带的是不是整段包裹的收引号。
      const previous = held;
      held = translation;
      return previous;
    },

    flush(): LineTranslation | undefined {
      const last = held;
      held = undefined;
      if (!last) { return undefined; }
      return withoutClosingQuote(last);
    },
  };
}

// Parses the model response in the "N|translated text" format. Lines that do
// not follow the format are ignored — the caller compares the result count
// against the requested lines to detect formatting failures.
export function parseTranslationResponse(raw: string): LineTranslation[] {
  const result: LineTranslation[] = [];
  const parser = createTranslationResponseParser();

  // Split on "\n" only: the trailing "\r" of a CRLF response is removed by
  // the parser, so batch and streaming see exactly the same lines.
  for (const rawLine of raw.split("\n")) {
    const translation = parser.push(rawLine);
    if (translation) { result.push(translation); }
  }

  // 整段包裹的响应把最后一行留在解析器里 —— 冲刷它。
  const last = parser.flush();
  if (last) { result.push(last); }

  return result;
}
