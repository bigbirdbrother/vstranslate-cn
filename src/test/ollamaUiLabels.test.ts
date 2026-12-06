import { buildUiLabelPrompt, getOllamaConfig } from "../ollamaClient";
import { __resetMock, __setConfigValue } from "./__mocks__/vscode";

// ---------------------------------------------------------------------------
// 本地化请求的提示词
// ---------------------------------------------------------------------------

describe("占位文案本地化 — 请求提示词", () => {
  beforeEach(() => {
    __resetMock();
  });

  test("正文是两个编号行", () => {
    const prompt = buildUiLabelPrompt([
      { line: 1, text: "Translating" },
      { line: 2, text: "Translation failed" },
    ]);

    expect(prompt).toContain("1|Translating");
    expect(prompt).toContain("2|Translation failed");
  });

  test("不使用用户配置的 translationPrompt", () => {
    __setConfigValue("vstranslate.translationPrompt", "Translate everything into French.");
    expect(getOllamaConfig().prompt).toContain("French");

    const prompt = buildUiLabelPrompt([
      { line: 1, text: "Translating" },
      { line: 2, text: "Translation failed" },
    ]);

    expect(prompt).not.toContain("French");
  });

  test("不强制译成简体中文", () => {
    const prompt = buildUiLabelPrompt([
      { line: 1, text: "Translating" },
      { line: 2, text: "Translation failed" },
    ]);

    expect(prompt).not.toContain("Simplified Chinese");
  });
});
