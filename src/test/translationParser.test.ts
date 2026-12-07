import {
  createTranslationResponseParser,
  isSameAsSource,
  parseTranslationLine,
  parseTranslationResponse,
} from "../translationParser";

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

  it("unwraps a response wrapped in Chinese quotes without eating the text quotes", () => {
    expect(parseTranslationResponse("“1|他说：“你好”\n2|第二行”")).toEqual([
      { line: 1, text: "他说：“你好”" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("unwraps a single line wrapped in Chinese quotes", () => {
    expect(parseTranslationResponse("“1|第一行”")).toEqual([
      { line: 1, text: "第一行" },
    ]);
  });

  it("unwraps a response wrapped in corner brackets", () => {
    expect(parseTranslationResponse("「1|第一行\n2|第二行」")).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
    expect(parseTranslationResponse("『1|第一行\n2|第二行』")).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });

  it("keeps the closing quote of a wrapped response off the last line only", () => {
    expect(parseTranslationResponse('"1|第一行\n2|他说"你好"\n3|第三行"')).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: '他说"你好"' },
      { line: 3, text: "第三行" },
    ]);
  });

  it("does not drop a line whose number carries an extra quote", () => {
    // 号码前多一个引号时，旧实现会丢掉整行 —— 票 #20 要求不丢行。
    expect(parseTranslationResponse('"1|第一行')).toEqual([
      { line: 1, text: "第一行" },
    ]);
    expect(parseTranslationResponse("“1|第一行")).toEqual([
      { line: 1, text: "第一行" },
    ]);
    expect(parseTranslationResponse('"1|第一行\n2|第二行')).toEqual([
      { line: 1, text: "第一行" },
      { line: 2, text: "第二行" },
    ]);
  });
});

describe("parseTranslationLine", () => {
  it("parses the plain N|text format", () => {
    expect(parseTranslationLine("1|第一行")).toEqual({ line: 1, text: "第一行" });
  });

  it("strips a pair of quotes around the line", () => {
    expect(parseTranslationLine('"1|第一行"')).toEqual({ line: 1, text: "第一行" });
  });

  it("tolerates one quote in front of the line number", () => {
    expect(parseTranslationLine('"1|第一行')).toEqual({ line: 1, text: "第一行" });
  });

  it("keeps the quotes that belong to the translated text", () => {
    expect(parseTranslationLine('1|他说：“你好”')).toEqual({ line: 1, text: '他说：“你好”' });
  });

  it("returns undefined for a line that does not follow the format", () => {
    expect(parseTranslationLine("no pipe here")).toBeUndefined();
    expect(parseTranslationLine("foo|bar")).toBeUndefined();
    expect(parseTranslationLine("1|")).toBeUndefined();
  });
});

describe("createTranslationResponseParser", () => {
  it("parses lines that carry a pair of quotes each", () => {
    const parser = createTranslationResponseParser();
    expect(parser.push('"1|第一行"')).toEqual({ line: 1, text: "第一行" });
    expect(parser.push('"2|第二行"')).toEqual({ line: 2, text: "第二行" });
  });

  it("unwraps a response that is wrapped in one pair of quotes", () => {
    const parser = createTranslationResponseParser();
    // 整段包裹时，最后一行要等下一行来了才知道它带着收引号 ——
    // 所以这一行先留着，下一行来了才交出去。
    expect(parser.push('"1|第一行')).toBeUndefined();
    expect(parser.push('2|第二行"')).toEqual({ line: 1, text: "第一行" });
    expect(parser.flush()).toEqual({ line: 2, text: "第二行" });
  });

  it("unwraps a response wrapped in Chinese quotes without eating the text quotes", () => {
    const parser = createTranslationResponseParser();
    expect(parser.push("“1|他说：“你好”")).toBeUndefined();
    expect(parser.push("2|第二行”")).toEqual({ line: 1, text: "他说：“你好”" });
    expect(parser.flush()).toEqual({ line: 2, text: "第二行" });
  });

  it("skips blank lines and lines without a number", () => {
    const parser = createTranslationResponseParser();
    expect(parser.push("")).toBeUndefined();
    expect(parser.push("Here are the translations:")).toBeUndefined();
    expect(parser.push("1|第一行")).toEqual({ line: 1, text: "第一行" });
  });

  it("ignores code fences without deciding how the response is quoted", () => {
    const parser = createTranslationResponseParser();
    expect(parser.push("```text")).toBeUndefined();
    expect(parser.push('"1|第一行')).toBeUndefined();
    expect(parser.push('2|第二行"')).toEqual({ line: 1, text: "第一行" });
    expect(parser.flush()).toEqual({ line: 2, text: "第二行" });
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
