import * as vscode from "vscode";
import type { LineTranslation } from "./translationParser";
import type { AutoTranslateOverlay } from "./autoTranslate/types";
import {
  SETTINGS_CHANGING_APPEARANCE,
  SETTING_AUTO_TRANSLATE,
  SETTING_OVERLAY_ANCHOR,
  SETTING_OVERLAY_COLOR,
} from "./autoTranslate/constants";
import { CONFIG_SECTION, relativeSettingName } from "./config";

/** Inline overlay text longer than this is truncated with an ellipsis. */
const MAX_INLINE_LENGTH = 120;

/** Color of the "translating" placeholder. */
const TRANSLATING_COLOR = "#9A9A9A";

/** Color of the "error" placeholder. */
const ERROR_COLOR = "#F14C4C";

/** Command the error placeholder hover links to. */
const SHOW_LOGS_COMMAND = "command:vstranslate.showLogs";

/** State of the automatic translation's inline overlays in one editor. */
interface AutoOverlayState {
  editor: vscode.TextEditor;
  overlays: AutoTranslateOverlay[];
}

/**
 * Manages inline translation overlay decorations, similar to how GitLens
 * shows blame info after the end of a line.
 *
 * Two kinds of inline overlay share the rendering details:
 *
 * - the manual translation's inline overlays hold the result of a manual
 *   translation; they are cleared when the cursor moves or the selection
 *   changes;
 * - the automatic translation's inline overlays hold the automatic
 *   translations; they stay until they are explicitly cleared.
 *
 * A manual result wins on a line it covers — the automatic translation's
 * inline overlays skip those lines and restore them once the manual overlay
 * is cleared.
 */
export class OverlayManager {
  private manualDecorationType: vscode.TextEditorDecorationType;
  private autoDecorationType: vscode.TextEditorDecorationType;
  private activeEditor: vscode.TextEditor | undefined;
  /** Source lines carrying a manual overlay, per editor. */
  private manualLines = new Map<string, Set<number>>();
  /** The automatic translation's inline overlays, per editor — kept here so a manual clear can restore them. */
  private autoStates = new Map<string, AutoOverlayState>();
  /** Fallback identity for editors without a document URI. */
  private fallbackIds = new WeakMap<vscode.TextEditor, string>();
  private fallbackCounter = 0;

  constructor() {
    this.manualDecorationType = this.createDecorationType();
    this.autoDecorationType = this.createDecorationType();

    // Rebuild decoration types when settings change (e.g. color update)
    vscode.workspace.onDidChangeConfiguration((e) => {
      // 只影响行内浮层外观的配置（锚点、颜色）变了：重建 decoration type 并重绘。
      if (SETTINGS_CHANGING_APPEARANCE.some((key) => e.affectsConfiguration(key))) {
        this.manualDecorationType.dispose();
        this.manualDecorationType = this.createDecorationType();
        this.autoDecorationType.dispose();
        this.autoDecorationType = this.createDecorationType();
        this.clear();
        this.renderAllAutoOverlays();
      }

      // Switching the automatic translation off removes its inline overlays
      // right away — the manual translation's inline overlays stay.
      if (
        e.affectsConfiguration(SETTING_AUTO_TRANSLATE) &&
        !this.isAutoTranslateEnabled()
      ) {
        this.clearAllAutoOverlays();
      }
    });

    // A closed document's overlays are gone with it — drop the state so the
    // manager does not keep the closed editor alive.
    vscode.workspace.onDidCloseTextDocument((doc) => {
      this.forgetDocument(doc.uri.toString());
    });
  }

  /** Drops every piece of state held for a document (by its URI). */
  private forgetDocument(uri: string): void {
    this.autoStates.delete(uri);
    this.manualLines.delete(uri);
    if (this.activeEditor?.document?.uri?.toString() === uri) {
      this.activeEditor = undefined;
    }
  }

  private createDecorationType(): vscode.TextEditorDecorationType {
    return vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
  }

  /**
   * Show each translated line as an inline overlay at the end of its
   * corresponding source line in `editor`.
   */
  showTranslation(
    editor: vscode.TextEditor,
    translations: LineTranslation[]
  ): void {
    this.activeEditor = editor;
    this.manualLines.set(
      this.editorKey(editor),
      new Set(translations.map((t) => t.line))
    );

    const renderAtLineStart = this.isRenderAtLineStart();
    const color = this.getOverlayColor();

    const decorations: vscode.DecorationOptions[] = translations.map(({ line, text }) =>
      this.buildDecoration(
        editor,
        line,
        text,
        color,
        renderAtLineStart,
        new vscode.MarkdownString(`**VSTranslate**\n\n${text}`)
      )
    );

    editor.setDecorations(this.manualDecorationType, decorations);

    // The manual result wins on the lines it covers, so the automatic
    // translation's inline overlays have to be re-rendered without them.
    this.renderAutoOverlays(editor);
  }

  /** Remove the manual translation's inline overlays from the active editor; the automatic translation's inline overlays stay. */
  clear(): void {
    const editor = this.activeEditor;
    if (!editor) { return; }

    editor.setDecorations(this.manualDecorationType, []);
    this.manualLines.delete(this.editorKey(editor));

    // Restore the auto overlays the manual overlay was covering.
    this.renderAutoOverlays(editor);
  }

  /**
   * Replace the automatic translation's inline overlays of `editor` with
   * `overlays` and render them. Lines covered by a manual translation's inline
   * overlay are skipped.
   */
  showAutoOverlays(
    editor: vscode.TextEditor,
    overlays: AutoTranslateOverlay[]
  ): void {
    this.autoStates.set(this.editorKey(editor), {
      editor,
      overlays: [...overlays],
    });
    this.renderAutoOverlays(editor);
  }

  /** Remove the automatic translation's inline overlays of a single editor. */
  clearAutoOverlays(editor: vscode.TextEditor): void {
    this.autoStates.delete(this.editorKey(editor));
    editor.setDecorations(this.autoDecorationType, []);
  }

  /** Remove the automatic translation's inline overlays of every editor. */
  clearAllAutoOverlays(): void {
    for (const state of this.autoStates.values()) {
      state.editor.setDecorations(this.autoDecorationType, []);
    }
    this.autoStates.clear();
  }

  dispose(): void {
    this.manualDecorationType.dispose();
    this.autoDecorationType.dispose();
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  /** Render the automatic translation's inline overlays of one editor, skipping the manually covered lines. */
  private renderAutoOverlays(editor: vscode.TextEditor): void {
    const key = this.editorKey(editor);
    const state = this.autoStates.get(key);
    const manualLines = this.manualLines.get(key);
    const renderAtLineStart = this.isRenderAtLineStart();

    const overlays = (state?.overlays ?? []).filter(
      (o) =>
        o.line >= 0 &&
        o.line < editor.document.lineCount &&
        !manualLines?.has(o.line)
    );

    editor.setDecorations(
      this.autoDecorationType,
      overlays.map((o) => this.buildAutoDecoration(editor, o, renderAtLineStart))
    );
  }

  /** Re-render the automatic translation's inline overlays of every editor that has one. */
  private renderAllAutoOverlays(): void {
    for (const state of this.autoStates.values()) {
      this.renderAutoOverlays(state.editor);
    }
  }

  private buildAutoDecoration(
    editor: vscode.TextEditor,
    overlay: AutoTranslateOverlay,
    renderAtLineStart: boolean
  ): vscode.DecorationOptions {
    const color =
      overlay.kind === "error"
        ? ERROR_COLOR
        : overlay.kind === "translating"
          ? TRANSLATING_COLOR
          : this.getOverlayColor();

    const hoverMessage =
      overlay.kind === "error"
        ? this.buildErrorHover(overlay)
        : new vscode.MarkdownString(`**VSTranslate**\n\n${overlay.text}`);

    return this.buildDecoration(
      editor,
      overlay.line,
      overlay.text,
      color,
      renderAtLineStart,
      hoverMessage
    );
  }

  /** Hover of an error placeholder: the error summary plus a link to the logs. */
  private buildErrorHover(overlay: AutoTranslateOverlay): vscode.MarkdownString {
    const summary = overlay.error ?? overlay.text;
    const hover = new vscode.MarkdownString(
      `**VSTranslate**\n\n${summary}\n\n[View logs](${SHOW_LOGS_COMMAND})`
    );
    hover.isTrusted = { enabledCommands: ["vstranslate.showLogs"] };
    return hover;
  }

  /** Builds one inline overlay decoration. */
  private buildDecoration(
    editor: vscode.TextEditor,
    line: number,
    text: string,
    color: string,
    renderAtLineStart: boolean,
    hoverMessage: vscode.MarkdownString
  ): vscode.DecorationOptions {
    const displayText =
      text.length > MAX_INLINE_LENGTH ? text.slice(0, MAX_INLINE_LENGTH) + "…" : text;

    const contentText = renderAtLineStart
      ? `[${displayText}]  `
      : `  [${displayText}]`;
    const position = renderAtLineStart
      ? new vscode.Position(line, 0)
      : editor.document.lineAt(line).range.end;

    return {
      range: new vscode.Range(position, position),
      renderOptions: renderAtLineStart
        ? { before: { contentText, color, fontStyle: "italic" } }
        : { after: { contentText, color, fontStyle: "italic" } },
      hoverMessage,
    };
  }

  // -------------------------------------------------------------------------
  // Settings and editor identity
  // -------------------------------------------------------------------------

  private getOverlayColor(): string {
    return vscode.workspace
      .getConfiguration(CONFIG_SECTION)
      .get<string>(relativeSettingName(SETTING_OVERLAY_COLOR), "#4EC9B0");
  }

  /** Whether the automatic translation is switched on. */
  private isAutoTranslateEnabled(): boolean {
    return vscode.workspace
      .getConfiguration(CONFIG_SECTION)
      .get<boolean>(relativeSettingName(SETTING_AUTO_TRANSLATE), false);
  }

  private isRenderAtLineStart(): boolean {
    return (
      vscode.workspace
        .getConfiguration(CONFIG_SECTION)
        .get<string>(relativeSettingName(SETTING_OVERLAY_ANCHOR), "lineEnd") === "lineStart"
    );
  }

  /** Stable identity of an editor, used to key the per-editor overlay state. */
  private editorKey(editor: vscode.TextEditor): string {
    const uri = editor.document?.uri?.toString();
    if (uri) { return uri; }

    let id = this.fallbackIds.get(editor);
    if (!id) {
      id = `editor#${++this.fallbackCounter}`;
      this.fallbackIds.set(editor, id);
    }
    return id;
  }
}
