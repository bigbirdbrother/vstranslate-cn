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

function stripCodeFence(text: string): string {
  if (!text.startsWith("```")) { return text; }
  return text.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();
}

// Model behaviour differs: it may wrap the whole answer ("1|…\n2|…") or each
// line individually ("1|…"\n"2|…"). Only strip the outer pair when the answer
// is not already quoted line by line, otherwise the first and last quote would
// be removed from the wrong place.
function stripResponseWrapper(input: string): string {
  const text = stripCodeFence(input.trim());
  const lines = text.split(/\r?\n/);
  const firstLine = lines[0]?.trim() ?? "";

  for (const [open, close] of QUOTE_PAIRS) {
    if (!(text.startsWith(open) && text.endsWith(close))) { continue; }
    if (open === close && firstLine.length > 1 && firstLine.endsWith(close)) {
      return text;
    }
    return text.slice(open.length, text.length - close.length).trim();
  }

  return text;
}

function stripLineQuotes(input: string): string {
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

// Parses the model response in the "N|translated text" format. Lines that do
// not follow the format are ignored — the caller compares the result count
// against the requested lines to detect formatting failures.
export function parseTranslationResponse(raw: string): LineTranslation[] {
  const result: LineTranslation[] = [];

  for (const rawLine of stripResponseWrapper(raw).split(/\r?\n/)) {
    const line = stripLineQuotes(rawLine);
    if (!line) { continue; }

    const idx = line.indexOf("|");
    if (idx === -1) { continue; }

    const lineNum = parseInt(line.slice(0, idx).trim(), 10);
    const text = stripLineQuotes(line.slice(idx + 1));
    if (!isNaN(lineNum) && text) {
      result.push({ line: lineNum, text });
    }
  }

  return result;
}
