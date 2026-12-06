import { computeChangedLines } from "../autoTranslate/changeLines";

// ---------------------------------------------------------------------------
// 受影响的行号
// ---------------------------------------------------------------------------

describe("自动翻译 — 编辑影响的行号", () => {
  test("单行替换只影响被替换的那一行", () => {
    expect(computeChangedLines([{ startLine: 7, endLine: 7, text: "新的内容" }])).toEqual([7]);
  });

  test("插入多行时新插入的行也算受影响的行", () => {
    expect(computeChangedLines([{ startLine: 3, endLine: 3, text: "第一行\n第二行\n第三行" }]))
      .toEqual([3, 4, 5]);
  });

  test("插入不带换行的文本只影响当前行", () => {
    expect(computeChangedLines([{ startLine: 2, endLine: 2, text: "插入的内容" }])).toEqual([2]);
  });

  test("删除一行的内容只影响那一行", () => {
    expect(computeChangedLines([{ startLine: 5, endLine: 5, text: "" }])).toEqual([5]);
  });

  test("删除多行内容时被删除的每一行都算受影响的行", () => {
    expect(computeChangedLines([{ startLine: 5, endLine: 7, text: "" }])).toEqual([5, 6, 7]);
  });

  test("替换多行内容时被替换的每一行都算受影响的行", () => {
    expect(computeChangedLines([{ startLine: 2, endLine: 4, text: "新内容" }])).toEqual([2, 3, 4]);
  });

  test("删除多行后插入多行时两边的行都算受影响的行", () => {
    expect(computeChangedLines([{ startLine: 2, endLine: 4, text: "第一行\n第二行" }]))
      .toEqual([2, 3, 4]);
  });

  test("多个变化的受影响行取并集并升序", () => {
    expect(computeChangedLines([
      { startLine: 9, endLine: 9, text: "a" },
      { startLine: 1, endLine: 1, text: "b\nc" },
    ])).toEqual([1, 2, 9]);
  });

  test("没有变化时没有受影响的行", () => {
    expect(computeChangedLines([])).toEqual([]);
  });
});
