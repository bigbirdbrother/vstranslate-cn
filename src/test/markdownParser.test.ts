import { extractMarkdownBodyLines } from "../markdownParser";

// ---------------------------------------------------------------------------
// extractMarkdownBodyLines —— Markdown 正文行提取纯函数
// ---------------------------------------------------------------------------

describe("extractMarkdownBodyLines — 空行", () => {
  test("整行只有空白的行不翻译", () => {
    const lines = extractMarkdownBodyLines(["正文", "   ", "", "\t", "标题"]);
    expect(lines).toEqual([
      { line: 0, text: "正文" },
      { line: 4, text: "标题" },
    ]);
  });

  test("空文档没有可翻译的行", () => {
    expect(extractMarkdownBodyLines([])).toEqual([]);
  });
});

describe("extractMarkdownBodyLines — YAML frontmatter", () => {
  test("文档开头的 frontmatter 整段跳过（结束行本身也不翻译）", () => {
    const lines = extractMarkdownBodyLines([
      "---",
      "title: 示例",
      "tags: [a, b]",
      "---",
      "# 标题",
      "正文",
    ]);
    expect(lines).toEqual([
      { line: 4, text: "# 标题" },
      { line: 5, text: "正文" },
    ]);
  });

  test("frontmatter 以 ... 结束也算结束", () => {
    const lines = extractMarkdownBodyLines([
      "---",
      "title: 示例",
      "...",
      "正文",
    ]);
    expect(lines).toEqual([{ line: 3, text: "正文" }]);
  });

  test("没有 frontmatter 时第一行照常翻译", () => {
    const lines = extractMarkdownBodyLines(["# 标题", "正文"]);
    expect(lines).toEqual([
      { line: 0, text: "# 标题" },
      { line: 1, text: "正文" },
    ]);
  });

  test("frontmatter 不在文档开头时不生效（那一行是普通正文）", () => {
    const lines = extractMarkdownBodyLines([
      "# 标题",
      "---",
      "title: 示例",
      "---",
      "正文",
    ]);
    expect(lines).toEqual([
      { line: 0, text: "# 标题" },
      { line: 1, text: "---" },
      { line: 2, text: "title: 示例" },
      { line: 3, text: "---" },
      { line: 4, text: "正文" },
    ]);
  });

  test("frontmatter 没有结束标记时，剩余内容整段不翻译", () => {
    const lines = extractMarkdownBodyLines(["---", "title: 示例", "正文"]);
    expect(lines).toEqual([]);
  });
});

describe("extractMarkdownBodyLines — 围栏代码块", () => {
  test("``` 围栏内的行与围栏行本身都不翻译", () => {
    const lines = extractMarkdownBodyLines([
      "正文",
      "```js",
      "const a = 1;",
      "```",
      "更多正文",
    ]);
    expect(lines).toEqual([
      { line: 0, text: "正文" },
      { line: 4, text: "更多正文" },
    ]);
  });

  test("~~~ 围栏内的行与围栏行本身都不翻译", () => {
    const lines = extractMarkdownBodyLines([
      "正文",
      "~~~",
      "echo hi",
      "~~~",
      "更多正文",
    ]);
    expect(lines).toEqual([
      { line: 0, text: "正文" },
      { line: 4, text: "更多正文" },
    ]);
  });

  test("围栏内出现另一种标记时仍是围栏内容，不翻译", () => {
    const lines = extractMarkdownBodyLines([
      "```",
      "~~~",
      "const a = 1;",
      "```",
      "正文",
    ]);
    expect(lines).toEqual([{ line: 4, text: "正文" }]);
  });

  test("围栏未闭合时，剩余内容整段不翻译", () => {
    const lines = extractMarkdownBodyLines([
      "正文",
      "```js",
      "const a = 1;",
      "const b = 2;",
    ]);
    expect(lines).toEqual([{ line: 0, text: "正文" }]);
  });

  test("缩进的围栏行同样开启围栏", () => {
    const lines = extractMarkdownBodyLines([
      "  ```js",
      "  const a = 1;",
      "  ```",
      "正文",
    ]);
    expect(lines).toEqual([{ line: 3, text: "正文" }]);
  });

  test("少于 3 个标记的行不是围栏", () => {
    const lines = extractMarkdownBodyLines(["``", "~~", "正文"]);
    expect(lines).toEqual([
      { line: 0, text: "``" },
      { line: 1, text: "~~" },
      { line: 2, text: "正文" },
    ]);
  });

  test("围栏的结束标记必须与开始标记同字符且不更短", () => {
    // 开始标记是 4 个反引号，结束标记只有 3 个 —— 不结束围栏。
    const lines = extractMarkdownBodyLines([
      "````",
      "```",
      "正文",
      "````",
      "更多正文",
    ]);
    expect(lines).toEqual([{ line: 4, text: "更多正文" }]);
  });

  test("更长的同字符标记可以结束围栏", () => {
    const lines = extractMarkdownBodyLines([
      "```",
      "代码",
      "````",
      "更多正文",
    ]);
    expect(lines).toEqual([{ line: 3, text: "更多正文" }]);
  });
});

describe("extractMarkdownBodyLines — 其余行原样输出", () => {
  test("保留原文（不 trim、不解析行内标记），行号正确", () => {
    const lines = extractMarkdownBodyLines([
      "# 标题",
      "  - 列表项 **加粗** `代码`",
      "普通段落",
    ]);
    expect(lines).toEqual([
      { line: 0, text: "# 标题" },
      { line: 1, text: "  - 列表项 **加粗** `代码`" },
      { line: 2, text: "普通段落" },
    ]);
  });
});
