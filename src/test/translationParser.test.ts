import { isSameAsSource, parseTranslationResponse } from "../translationParser";

describe("parseTranslationResponse", () => {
  it("parses the plain N|text format", () => {
    expect(parseTranslationResponse("1|第一行\n2|第二行")).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("unwraps a response wrapped in a whole pair of quotes", () => {
    expect(parseTranslationResponse('"1|第一行\n2|第二行"')).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("unwraps quotes around individual lines", () => {
    expect(parseTranslationResponse('"1|第一行"\n"2|第二行"')).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("strips markdown code fences", () => {
    expect(parseTranslationResponse("```text\n1|第一行\n```")).toEqual([
      { line: 1, text: "第一行" },
    ]);
  });

  it("handles CRLF and blank lines", () => {
    expect(parseTranslationResponse("1|第一行\r\n\r\n2|第二行\r\n")).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("ignores lines without a numeric line prefix", () => {
    expect(parseTranslationResponse("Here are the translations:\n1|第一行\nfoo|bar")).toEqual([
      { line: 1, text: "第一行" },
    ]);
  });

  it("keeps quotes that belong to the translated text", () => {
    expect(parseTranslationResponse('1|他说：“你好”')).toEqual([
      { line: 1, text: '他说：“你好”' },
    ]);
  });
});

describe("isSameAsSource", () => {
  it("译文与原文相同时为真（忽略大小写）", () => {
    expect(isSameAsSource("Hello", "hello")).toBe(true);
    expect(isSameAsSource("HELLO", "hello")).toBe(true);
  });

  it("译文与原文不同时为假", () => {
    expect(isSameAsSource("你好", "hello")).toBe(false);
  });

  it("原文为空时只有空译文算相同", () => {
    expect(isSameAsSource("", "")).toBe(true);
    expect(isSameAsSource("x", "")).toBe(false);
  });
});
