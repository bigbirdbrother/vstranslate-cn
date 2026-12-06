import * as vscode from "vscode";
import { OverlayManager } from "../overlayManager";
import type { AutoTranslateOverlay } from "../autoTranslate/types";
import {
  __fireConfigurationChange,
  __isDecorationTypeDisposed,
  __resetMock,
  __setConfigValue,
} from "./__mocks__/vscode";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

interface FakeEditor {
  document: {
    uri: { toString(): string };
    lineCount: number;
    lineAt(line: number): { text: string; range: vscode.Range };
  };
  /** Decorations currently applied, keyed by the decoration type they belong to. */
  decorations: Map<vscode.TextEditorDecorationType, vscode.DecorationOptions[]>;
  setDecorations(
    type: vscode.TextEditorDecorationType,
    options: vscode.DecorationOptions[]
  ): void;
}

function fakeEditor(uri: string, lines: string[]): FakeEditor {
  const decorations = new Map<vscode.TextEditorDecorationType, vscode.DecorationOptions[]>();
  return {
    document: {
      uri: { toString: () => uri },
      lineCount: lines.length,
      lineAt: (line: number) => {
        const text = lines[line] ?? "";
        return {
          text,
          range: new vscode.Range(
            new vscode.Position(line, 0),
            new vscode.Position(line, text.length)
          ),
        };
      },
    },
    decorations,
    setDecorations: (type, options) => {
      decorations.set(type, options);
    },
  };
}

function asEditor(fake: FakeEditor): vscode.TextEditor {
  return fake as unknown as vscode.TextEditor;
}

/** Decorations that still render — disposed decoration types stop rendering. */
function liveDecorations(fake: FakeEditor): vscode.DecorationOptions[] {
  for (const [type] of [...fake.decorations]) {
    if (__isDecorationTypeDisposed(type)) {
      fake.decorations.delete(type);
    }
  }
  return [...fake.decorations.values()].flat();
}

/** All overlay texts currently rendered in the editor, for both manual and automatic translation. */
function renderedTexts(fake: FakeEditor): string[] {
  const texts: string[] = [];
  for (const option of liveDecorations(fake)) {
    texts.push(
      option.renderOptions?.before?.contentText ??
        option.renderOptions?.after?.contentText ??
        ""
    );
  }
  return texts;
}

/** The single rendered overlay (as a decoration) in the editor. */
function singleDecoration(fake: FakeEditor): vscode.DecorationOptions {
  const options = liveDecorations(fake);
  expect(options).toHaveLength(1);
  return options[0];
}

/** Hover text of a decoration (the overlay manager always uses a MarkdownString). */
function hoverText(decoration: vscode.DecorationOptions): string {
  const hover = decoration.hoverMessage as unknown as vscode.MarkdownString | undefined;
  return hover?.value ?? "";
}

function autoOverlay(overrides: Partial<AutoTranslateOverlay> = {}): AutoTranslateOverlay {
  return { line: 0, text: "自动译文", kind: "translation", ...overrides };
}

beforeEach(() => {
  __resetMock();
});

// ---------------------------------------------------------------------------
// 手动翻译的行内浮层
// ---------------------------------------------------------------------------

describe("OverlayManager — 手动翻译的行内浮层", () => {
  test("手动翻译的行内浮层渲染在对应源码行", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["const a = 1;", "// hello"]);

    manager.showTranslation(asEditor(editor), [{ line: 1, text: "你好" }]);

    expect(renderedTexts(editor)).toEqual(["  [你好]"]);
  });

  test("clear() 清除手动翻译的行内浮层", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["const a = 1;", "// hello"]);

    manager.showTranslation(asEditor(editor), [{ line: 1, text: "你好" }]);
    manager.clear();

    expect(renderedTexts(editor)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 自动翻译的行内浮层
// ---------------------------------------------------------------------------

describe("OverlayManager — 自动翻译的行内浮层", () => {
  test("自动翻译的行内浮层独立渲染", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["const a = 1;", "// hello"]);

    manager.showAutoOverlays(asEditor(editor), [autoOverlay({ line: 1, text: "自动译文" })]);

    expect(renderedTexts(editor)).toEqual(["  [自动译文]"]);
  });

  test("光标移动清除手动翻译的行内浮层时，自动翻译的行内浮层保留", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["// a", "// b"]);

    manager.showAutoOverlays(asEditor(editor), [autoOverlay({ line: 1, text: "自动译文" })]);
    manager.showTranslation(asEditor(editor), [{ line: 0, text: "手动译文" }]);

    manager.clear();

    expect(renderedTexts(editor)).toEqual(["  [自动译文]"]);
  });

  test("同一行的手动翻译结果覆盖自动翻译的行内浮层", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["// a"]);

    manager.showAutoOverlays(asEditor(editor), [autoOverlay({ line: 0, text: "自动译文" })]);
    manager.showTranslation(asEditor(editor), [{ line: 0, text: "手动译文" }]);

    expect(renderedTexts(editor)).toEqual(["  [手动译文]"]);
  });

  test("手动翻译的行内浮层清除后，自动翻译的行内浮层在同一行恢复", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["// a"]);

    manager.showAutoOverlays(asEditor(editor), [autoOverlay({ line: 0, text: "自动译文" })]);
    manager.showTranslation(asEditor(editor), [{ line: 0, text: "手动译文" }]);
    manager.clear();

    expect(renderedTexts(editor)).toEqual(["  [自动译文]"]);
  });

  test("自动翻译的行内浮层同时支持多个编辑器", () => {
    const manager = new OverlayManager();
    const first = fakeEditor("file:///a.ts", ["// a"]);
    const second = fakeEditor("file:///b.ts", ["// b"]);

    manager.showAutoOverlays(asEditor(first), [autoOverlay({ line: 0, text: "甲译文" })]);
    manager.showAutoOverlays(asEditor(second), [autoOverlay({ line: 0, text: "乙译文" })]);

    expect(renderedTexts(first)).toEqual(["  [甲译文]"]);
    expect(renderedTexts(second)).toEqual(["  [乙译文]"]);
  });

  test("clearAutoOverlays 只清除指定编辑器的自动翻译行内浮层", () => {
    const manager = new OverlayManager();
    const first = fakeEditor("file:///a.ts", ["// a"]);
    const second = fakeEditor("file:///b.ts", ["// b"]);

    manager.showAutoOverlays(asEditor(first), [autoOverlay({ line: 0, text: "甲译文" })]);
    manager.showAutoOverlays(asEditor(second), [autoOverlay({ line: 0, text: "乙译文" })]);

    manager.clearAutoOverlays(asEditor(first));

    expect(renderedTexts(first)).toEqual([]);
    expect(renderedTexts(second)).toEqual(["  [乙译文]"]);
  });

  test("clearAllAutoOverlays 清除所有编辑器的自动翻译行内浮层", () => {
    const manager = new OverlayManager();
    const first = fakeEditor("file:///a.ts", ["// a"]);
    const second = fakeEditor("file:///b.ts", ["// b"]);

    manager.showAutoOverlays(asEditor(first), [autoOverlay({ line: 0, text: "甲译文" })]);
    manager.showAutoOverlays(asEditor(second), [autoOverlay({ line: 0, text: "乙译文" })]);

    manager.clearAllAutoOverlays();

    expect(renderedTexts(first)).toEqual([]);
    expect(renderedTexts(second)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 自动翻译行内浮层的渲染细节
// ---------------------------------------------------------------------------

describe("OverlayManager — 自动翻译行内浮层的渲染细节", () => {
  test("自动翻译的行内浮层遵循锚点设置渲染在行首", () => {
    __setConfigValue("vstranslate.overlayAnchor", "lineStart");
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["const a = 1;"]);

    manager.showAutoOverlays(asEditor(editor), [autoOverlay({ line: 0, text: "自动译文" })]);

    const decoration = singleDecoration(editor);
    expect(decoration.renderOptions?.before?.contentText).toBe("[自动译文]  ");
    expect(decoration.renderOptions?.after).toBeUndefined();
    expect(decoration.range.start.line).toBe(0);
    expect(decoration.range.start.character).toBe(0);
  });

  test("自动翻译的行内浮层超过 120 字符截断并加省略号，悬停显示全文", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["const a = 1;"]);
    const longText = "译".repeat(130);

    manager.showAutoOverlays(asEditor(editor), [autoOverlay({ line: 0, text: longText })]);

    const decoration = singleDecoration(editor);
    const inline = decoration.renderOptions?.after?.contentText ?? "";
    expect(inline).toBe(`  [${"译".repeat(120)}…]`);
    expect(hoverText(decoration)).toContain(longText);
  });

  test("翻译中占位使用灰色斜体", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["const a = 1;"]);

    manager.showAutoOverlays(
      asEditor(editor),
      [autoOverlay({ line: 0, text: "翻译中…", kind: "translating" })]
    );

    const decoration = singleDecoration(editor);
    expect(decoration.renderOptions?.after?.color).toBe("#9A9A9A");
    expect(decoration.renderOptions?.after?.fontStyle).toBe("italic");
  });

  test("错误占位使用红色，悬停给出错误摘要与日志链接", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["const a = 1;"]);

    manager.showAutoOverlays(
      asEditor(editor),
      [autoOverlay({ line: 0, text: "翻译失败", kind: "error", error: "连接超时" })]
    );

    const decoration = singleDecoration(editor);
    expect(decoration.renderOptions?.after?.color).toBe("#F14C4C");
    expect(hoverText(decoration)).toContain("连接超时");
    expect(hoverText(decoration)).toContain("command:vstranslate.showLogs");
  });

  test("颜色配置变化后自动翻译的行内浮层按新颜色重绘", () => {
    const manager = new OverlayManager();
    const editor = fakeEditor("file:///a.ts", ["const a = 1;"]);

    manager.showAutoOverlays(asEditor(editor), [autoOverlay({ line: 0, text: "自动译文" })]);
    __setConfigValue("vstranslate.overlayColor", "#FF0000");
    __fireConfigurationChange(["vstranslate.overlayColor"]);

    expect(singleDecoration(editor).renderOptions?.after?.color).toBe("#FF0000");
  });
});
