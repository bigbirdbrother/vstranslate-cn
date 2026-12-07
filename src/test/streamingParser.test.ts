import { parseTranslationResponse } from "../translationParser";
import { createStreamingTranslationParser } from "../streamingParser";
import type { StreamingTranslationParser } from "../streamingParser";

// Ollama streams one JSON record per line. The helper builds that wire format
// from the pieces the model output was cut into.
function ndjson(pieces: string[]): string {
  const records = pieces.map((piece) =>
    JSON.stringify({ model: "test-model", response: piece, done: false }),
  );
  return `${records.join("\n")}\n`;
}

// Cuts a text into chunks of the given sizes, cycling through them — the
// chunk borders deliberately do not line up with any record or line border.
function cut(text: string, sizes: number[]): string[] {
  const chunks: string[] = [];
  let index = 0;
  let sizeIndex = 0;
  while (index < text.length) {
    const size = sizes[sizeIndex % sizes.length];
    chunks.push(text.slice(index, index + size));
    index += size;
    sizeIndex += 1;
  }
  return chunks;
}

function collect(parser: StreamingTranslationParser, chunks: string[]) {
  const result = [];
  for (const chunk of chunks) {
    result.push(...parser.push(chunk));
  }
  result.push(...parser.flush());
  return result;
}

describe("streaming translation parser", () => {
  const responses = [
    { name: "plain lines", text: "1|第一行\n2|第二行" },
    { name: "quotes around single lines", text: '"1|第一行"\n"2|第二行"' },
    { name: "quotes around the whole response", text: '"1|第一行\n2|第二行"' },
    { name: "Chinese quotes around the whole response", text: "“1|第一行\n2|第二行”" },
    { name: "Chinese quotes around a single line", text: "“1|第一行”" },
    { name: "corner brackets around the whole response", text: "「1|第一行\n2|第二行」" },
    { name: "a code fence", text: "```text\n1|第一行\n```" },
    { name: "a code fence around the whole quoted response", text: '```\n"1|第一行\n2|第二行"\n```' },
    { name: "a code fence around Chinese quotes", text: "```\n“1|第一行\n2|第二行”\n```" },
    { name: "a code fence around quotes on each line", text: '```\n"1|第一行"\n"2|第二行"\n```' },
    { name: "quoted response followed by a line without a number", text: '"1|第一行\n2|第二行"\ntrailing junk' },
  ];

  it.each(responses)("produces the same lines as the batch path: $name", ({ text }) => {
    const batch = parseTranslationResponse(text);
    expect(batch.length).toBeGreaterThan(0);

    const stream = collect(
      createStreamingTranslationParser(),
      cut(ndjson(cut(text, [1, 5, 2])), [3, 11, 7]),
    );
    expect(stream).toEqual(batch);
  });

  it("reassembles a JSON record that was cut into pieces", () => {
    const wire = ndjson(["1|第一行\n2|第二行"]);
    const result = collect(createStreamingTranslationParser(), cut(wire, [1, 2, 3, 5]));
    expect(result).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("reassembles response text that was cut in the middle of a line", () => {
    const pieces = ["1|第", "一行\n2|第二", "行"];
    const result = collect(
      createStreamingTranslationParser(),
      cut(ndjson(pieces), [4, 7]),
    );
    expect(result).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("flushes the last line when the stream ends", () => {
    const parser = createStreamingTranslationParser();
    const pushed = parser.push(ndjson(["1|第一行\n2|第二行"]));
    expect(pushed).toEqual([{ line: 1, text: "第一行" }]);
    expect(parser.flush()).toEqual([{ line: 2, text: "第二行" }]);
  });

  it("keeps a line whose number carries an extra quote", () => {
    const pieces = ['"1|第一行', "\n2|第二行"];
    const result = collect(
      createStreamingTranslationParser(),
      cut(ndjson(pieces), [3]),
    );
    expect(result).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("ignores a broken record and a record without text", () => {
    const wire = [
      "{not json}",
      JSON.stringify({ response: "", done: true }),
      JSON.stringify({ response: "1|第一行" }),
      "",
    ].join("\n");
    const result = collect(createStreamingTranslationParser(), [wire]);
    expect(result).toEqual([{ line: 1, text: "第一行" }]);
  });
});
