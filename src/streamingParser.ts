import { createTranslationResponseParser } from "./translationParser";
import type { LineTranslation } from "./translationParser";

/**
 * Incremental parser for the NDJSON responses of a streaming translation.
 *
 * The stream arrives in arbitrary fragments: a fragment can cut a JSON record
 * in half, cut the translated text in half, or cut an "N|text" line in half.
 * Three buffers absorb that, one per level of nesting:
 *
 * - `jsonBuffer` holds the NDJSON text that has not yet formed a full record;
 * - `textBuffer` holds the model output of the records read so far, up to the
 *   last complete line;
 * - the line parser reads the "N|text" lines of that output.
 */
export interface StreamingTranslationParser {
  /** Feeds a fragment of the stream, returns the translations it completes. */
  push(chunk: string): LineTranslation[];
  /** Ends the stream, returns the translations that were still buffered. */
  flush(): LineTranslation[];
}

// Reads the translated text out of one NDJSON record. A record that cannot be
// read carries nothing, so it is skipped instead of ending the stream.
function readResponseText(record: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) { return undefined; }

  const response = (parsed as { response?: unknown }).response;
  if (typeof response !== "string" || response.length === 0) { return undefined; }
  return response;
}

export function createStreamingTranslationParser(): StreamingTranslationParser {
  let jsonBuffer = "";
  let textBuffer = "";
  const lineParser = createTranslationResponseParser();

  // Feeds the complete lines of the model output to the line parser.
  const readCompleteLines = (): LineTranslation[] => {
    const result: LineTranslation[] = [];
    let index = textBuffer.indexOf("\n");
    while (index !== -1) {
      const line = textBuffer.slice(0, index);
      textBuffer = textBuffer.slice(index + 1);
      const translation = lineParser.push(line);
      if (translation) { result.push(translation); }
      index = textBuffer.indexOf("\n");
    }
    return result;
  };

  const readRecord = (record: string): LineTranslation[] => {
    const text = readResponseText(record);
    if (text === undefined) { return []; }
    textBuffer += text;
    return readCompleteLines();
  };

  return {
    push(chunk: string): LineTranslation[] {
      jsonBuffer += chunk;
      const result: LineTranslation[] = [];

      let index = jsonBuffer.indexOf("\n");
      while (index !== -1) {
        const record = jsonBuffer.slice(0, index);
        jsonBuffer = jsonBuffer.slice(index + 1);
        result.push(...readRecord(record));
        index = jsonBuffer.indexOf("\n");
      }

      return result;
    },

    flush(): LineTranslation[] {
      const result: LineTranslation[] = [];

      // A last record without its newline still belongs to the stream.
      const rest = jsonBuffer.trim();
      jsonBuffer = "";
      if (rest) { result.push(...readRecord(rest)); }

      // What is left of the model output is the last line of the response.
      const tail = textBuffer;
      textBuffer = "";
      if (tail) {
        const translation = lineParser.push(tail);
        if (translation) { result.push(translation); }
      }

      // A response wrapped in one pair of quotes holds its last line back
      // until the response ends — that is where the closing quote shows up.
      const last = lineParser.flush();
      if (last) { result.push(last); }

      return result;
    },
  };
}
