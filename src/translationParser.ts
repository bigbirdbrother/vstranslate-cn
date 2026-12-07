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
 */
export interface TranslationResponseParser {
  push(rawLine: string): LineTranslation | undefined;
}

// A code fence line carries no translation, but it must not decide how the
// response is quoted either — the quotes may wrap the lines inside the fence.
function isCodeFenceLine(line: string): boolean {
  return line.startsWith("```");
}

// Detects whether the whole response is wrapped in one pair of quotes. A line
// that opens and closes its own quotes is a quoted line, not a wrapper.
function detectResponseWrapper(line: string): { open: string; close: string } | undefined {
  for (const [open, close] of QUOTE_PAIRS) {
    if (!line.startsWith(open)) { continue; }
    if (line.length > 1 && line.endsWith(close)) { return undefined; }
    return { open, close };
  }
  return undefined;
}

export function createTranslationResponseParser(): TranslationResponseParser {
  let wrapper: { open: string; close: string } | undefined;
  let decided = false;
  let openingQuoteTaken = false;

  return {
    push(rawLine: string): LineTranslation | undefined {
      const line = rawLine.trim();
      if (!line) { return undefined; }

      if (!decided) {
        if (isCodeFenceLine(line)) { return undefined; }
        decided = true;
        wrapper = detectResponseWrapper(line);
      }

      let content = line;
      if (wrapper && !openingQuoteTaken) {
        openingQuoteTaken = true;
        content = content.slice(wrapper.open.length).trim();
      }

      const translation = parseTranslationLine(content);
      if (!translation) { return undefined; }

      // The closing quote of a wrapped response only shows up on the last
      // line, so it is stripped from the text of the line that carries it.
      if (wrapper && translation.text.endsWith(wrapper.close)) {
        const text = translation.text.slice(0, translation.text.length - wrapper.close.length).trim();
        if (!text) { return undefined; }
        return { line: translation.line, text };
      }

      return translation;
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

  return result;
}
