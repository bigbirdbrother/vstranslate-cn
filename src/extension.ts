import * as vscode from "vscode";
import {
  translateWithOllama,
  getOllamaModels,
  getOllamaConfig,
  getOutputChannel,
  requestUiLabels,
} from "./ollamaClient";
import { OverlayManager } from "./overlayManager";
import { isSameAsSource } from "./translationParser";
import {
  CommentLine,
  extractCommentLines,
  expandRangeForBlocks,
} from "./commentParser";
import { getCommentSyntax } from "./languageConfig";
import { extractStrings, StringInfo } from "./stringParser";
import { AutoTranslateController } from "./autoTranslate/controller";
import { InMemoryTranslationCache } from "./autoTranslate/cache";
import { createAutoExtractor } from "./autoTranslate/autoExtractor";
import { computeChangedLines } from "./autoTranslate/changeLines";
import { PlaceholderTextProvider } from "./autoTranslate/placeholderTexts";
import {
  AUTO_TRANSLATE_SETTING_KEYS,
  CONFIG_SECTION,
  SETTING_AUTO_TRANSLATE,
  SETTING_AUTO_TRANSLATE_CONCURRENCY,
  SETTING_AUTO_TRANSLATE_REQUEST_INTERVAL,
  SETTING_OLLAMA_ENDPOINT,
  SETTING_OLLAMA_MODEL,
  settingName,
} from "./autoTranslate/constants";
import type {
  AutoTranslateEventSource,
  AutoTranslatePorts,
} from "./autoTranslate/ports";
import type {
  AutoTranslateDocument,
  AutoTranslateSettings,
} from "./autoTranslate/types";

// Binary file extensions to skip — everything else is fair game.
const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "tiff", "tif", "avif",
  "woff", "woff2", "ttf", "otf", "eot",
  "zip", "tar", "gz", "bz2", "xz", "7z", "rar",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "exe", "dll", "so", "dylib", "bin", "o", "a", "lib", "node",
  "mp3", "mp4", "wav", "ogg", "flac", "aac", "avi", "mov", "mkv", "webm",
  "vsix", "wasm", "pyc", "class", "jar",
]);

type TranslationResult = {
  translations: { line: number; text: string }[];
  infoByLine: Map<number, CommentLine>;
};

// Extracts comments from the given range of a document and sends them to Ollama.
// Returns translated lines (already-English lines filtered out) plus per-line
// metadata. Returns null if there is nothing to translate.
async function getTranslations(
  doc: vscode.TextDocument,
  range: vscode.Range
): Promise<TranslationResult | null> {
  const syntax = await getCommentSyntax(doc.languageId);
  const blockSyntax = syntax.block;
  let startLine = range.start.line;
  let endLine = range.end.line;

  // Expand the range to fully cover any block comments it partially touches
  if (blockSyntax) {
    const expanded = expandRangeForBlocks(doc, startLine, endLine, blockSyntax);
    startLine = expanded.startLine;
    endLine = expanded.endLine;
  }

  const lines: CommentLine[] = extractCommentLines(doc, syntax, { startLine, endLine });

  if (lines.length === 0) { return null; }

  let translations: { line: number; text: string }[] = [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "VSTranslate", cancellable: false },
    async (progress) => {
      progress.report({ message: "Translating…" });
      const originalByLine = new Map(lines.map((l) => [l.line, l.text]));
      const raw = await translateWithOllama(lines);
      translations = raw.filter(
        (t) => !isSameAsSource(t.text, originalByLine.get(t.line) ?? "")
      );
    }
  );

  if (translations.length === 0) { return null; }
  return { translations, infoByLine: new Map(lines.map((l) => [l.line, l])) };
}

// ---------------------------------------------------------------------------
// String translation pipeline (separate from comments)
// ---------------------------------------------------------------------------

interface StringEntry {
  id: number;
  line: number;
  info: StringInfo;
}

interface StringTranslationResult {
  entries: StringEntry[];
  translated: Map<number, string>; // id -> translated text
}

async function getStringTranslations(
  doc: vscode.TextDocument,
  range: vscode.Range
): Promise<StringTranslationResult | null> {
  const languageId = doc.languageId;
  const entries: StringEntry[] = [];
  let id = 0;

  for (let i = range.start.line; i <= range.end.line; i++) {
    for (const info of extractStrings(doc.lineAt(i).text, languageId)) {
      entries.push({ id: id++, line: i, info });
    }
  }

  if (entries.length === 0) { return null; }

  const translated = new Map<number, string>();
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "VSTranslate", cancellable: false },
    async (progress) => {
      progress.report({ message: "Translating strings…" });
      const payload = entries.map((e) => ({ line: e.id, text: e.info.text }));
      const raw = await translateWithOllama(payload);
      const entryById = new Map(entries.map((e) => [e.id, e]));
      for (const t of raw) {
        const entry = entryById.get(t.line);
        if (entry && !isSameAsSource(t.text, entry.info.text)) {
          translated.set(t.line, t.text);
        }
      }
    }
  );

  if (translated.size === 0) { return null; }
  return { entries, translated };
}

// Builds a WorkspaceEdit that replaces string content (not the quotes) in-place.
// Replacements within each line are applied right-to-left to preserve offsets.
function buildStringEdit(
  uri: vscode.Uri,
  result: StringTranslationResult
): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  const entryById = new Map(result.entries.map((e) => [e.id, e]));
  const byLine = new Map<number, { info: StringInfo; translation: string }[]>();
  for (const [id, translation] of result.translated) {
    const entry = entryById.get(id);
    if (!entry) { continue; }
    const arr = byLine.get(entry.line) ?? [];
    arr.push({ info: entry.info, translation });
    byLine.set(entry.line, arr);
  }
  for (const [line, replacements] of byLine) {
    replacements.sort((a, b) => b.info.start - a.info.start); // right-to-left
    for (const { info, translation } of replacements) {
      const range = new vscode.Range(line, info.start + 1, line, info.end);
      edit.replace(uri, range, translation);
    }
  }
  return edit;
}

// Builds the overlay lines for the string overlay command.
// Multiple strings on the same source line are joined with " | ".
function buildStringOverlay(result: StringTranslationResult): { line: number; text: string }[] {
  const entryById = new Map(result.entries.map((e) => [e.id, e]));
  const byLine = new Map<number, string[]>();
  for (const [id, translation] of result.translated) {
    const entry = entryById.get(id);
    if (!entry) { continue; }
    const q = entry.info.quoteChar;
    const arr = byLine.get(entry.line) ?? [];
    arr.push(`${q}${translation}${q}`);
    byLine.set(entry.line, arr);
  }
  return [...byLine.entries()].map(([line, texts]) => ({ line, text: texts.join(" | ") }));
}

// Builds a WorkspaceEdit for a single document given translation results and mode.
function buildEdit(
  uri: vscode.Uri,
  doc: vscode.TextDocument,
  result: TranslationResult,
  mode: "replace" | "insert"
): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  for (const t of result.translations) {
    const info = result.infoByLine.get(t.line);
    if (!info) { continue; }
    const commentStart = info.prefixStart + info.prefix.length;
    // For block comments: replace only up to the closing delimiter so it is preserved.
    // For line comments: suffix is "" and suffixStart equals line length (same as before).
    const contentEnd = info.suffix ? info.suffixStart : doc.lineAt(t.line).text.length;
    const range = new vscode.Range(t.line, commentStart, t.line, contentEnd);
    let replacement: string;
    if (mode === "replace") {
      // Add a trailing space before */ so the result is /* translation */ not /* translation*/
      replacement = info.suffix ? ` ${t.text} ` : ` ${t.text}`;
    } else {
      // For block comments, nesting /* */ markers is not valid C/CSS syntax, so
      // keep the original as a parenthetical rather than re-using the prefix.
      replacement = info.suffix
        ? ` ${t.text} (${info.text}) `
        : ` ${t.text} ${info.prefix} ${info.text}`;
    }
    edit.replace(uri, range, replacement);
  }
  return edit;
}

// Shows a notification with an Undo button that restores original file contents
// via a WorkspaceEdit, bypassing the per-editor undo stack entirely.
function showUndoNotification(message: string, originals: Map<vscode.Uri, string>): void {
  vscode.window.showInformationMessage(message, "Undo").then(async (choice) => {
    if (choice !== "Undo") { return; }
    const edit = new vscode.WorkspaceEdit();
    for (const [uri, originalText] of originals) {
      const doc = await vscode.workspace.openTextDocument(uri);
      const fullRange = new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
      edit.replace(uri, fullRange, originalText);
    }
    await vscode.workspace.applyEdit(edit);
  });
}

const IGNORED_DIRS = new Set(["node_modules", "dist", "out", ".git", ".svn", ".hg", ".next", "build"]);

// Recursively collects all file URIs under the given URI.
// If the URI is a file, returns [uri]. If a directory, recurses into it (skipping IGNORED_DIRS).
async function collectFiles(uri: vscode.Uri): Promise<vscode.Uri[]> {
  const stat = await vscode.workspace.fs.stat(uri);
  if (stat.type === vscode.FileType.File) {
    return [uri];
  }
  if (stat.type === vscode.FileType.Directory) {
    const entries = await vscode.workspace.fs.readDirectory(uri);
    const results: vscode.Uri[] = [];
    for (const [name, type] of entries) {
      if (name.startsWith(".") || IGNORED_DIRS.has(name)) { continue; }
      const child = vscode.Uri.joinPath(uri, name);
      if (type === vscode.FileType.Directory) {
        results.push(...await collectFiles(child));
      } else if (type === vscode.FileType.File) {
        results.push(child);
      }
    }
    return results;
  }
  return [];
}

// Returns the selection if non-empty, otherwise a range covering just the cursor line.
function getEffectiveRange(editor: vscode.TextEditor): vscode.Range {
  if (!editor.selection.isEmpty) { return editor.selection; }
  const line = editor.selection.active.line;
  return new vscode.Range(line, 0, line, editor.document.lineAt(line).text.length);
}

// Shows a hint when VS Code couldn't identify the file's language, which usually
// means no extension is installed for that file type and comment detection may
// have missed the file's actual comment syntax.
function warnIfUnrecognized(doc: vscode.TextDocument): void {
  if (doc.languageId === "plaintext") {
    vscode.window.showInformationMessage(
      "VSTranslate: No comments found. VS Code didn't recognize this file type — installing a language extension for it may help."
    );
  }
}

// ---------------------------------------------------------------------------
// 自动翻译的接线（自动翻译的行内浮层）
// ---------------------------------------------------------------------------

// Builds the live view of a document the auto-translation controller works on:
// lineAt delegates to the VS Code document, so the controller always reads the
// current content.
function toAutoDocument(doc: vscode.TextDocument): AutoTranslateDocument {
  return {
    uri: doc.uri.toString(),
    scheme: doc.uri.scheme,
    languageId: doc.languageId,
    get lineCount() { return doc.lineCount; },
    lineAt: (line: number) => ({ text: doc.lineAt(line).text }),
  };
}

// Finds the editor showing a document (by its URI string).
function findEditorByUri(uri: string): vscode.TextEditor | undefined {
  return vscode.window.visibleTextEditors.find(
    (editor) => editor.document.uri.toString() === uri
  );
}

// 占位文案本地化（ADR 0001）：目标语言由模型自身的系统提示词决定，
// 结果按 endpoint + model 缓存，请求失败回退写死的中文。
const placeholderTexts = new PlaceholderTextProvider(
  (words) => requestUiLabels(words),
  (message) => {
    getOutputChannel().appendLine(
      `[${new Date().toLocaleTimeString()}] 占位文案本地化失败：${message}`
    );
  }
);

// Reads the settings snapshot the auto-translation controller needs.
function readAutoTranslateSettings(): AutoTranslateSettings {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const ollama = getOllamaConfig();
  // 占位文案来自本地化缓存；本地化还没回来时是写死的中文。
  const texts = placeholderTexts.texts(ollama.endpoint, ollama.model);
  return {
    enabled: config.get<boolean>(settingName(SETTING_AUTO_TRANSLATE), false),
    // 并发数至少为 1，请求间隔不小于 0。
    concurrency: Math.max(
      1,
      Math.trunc(config.get<number>(settingName(SETTING_AUTO_TRANSLATE_CONCURRENCY), 1)) || 1
    ),
    requestIntervalMs: Math.max(
      0,
      Math.trunc(config.get<number>(settingName(SETTING_AUTO_TRANSLATE_REQUEST_INTERVAL), 0)) || 0
    ),
    translatingText: texts.translatingText,
    failedText: texts.failedText,
  };
}

// Prefetches the localized placeholder texts — only when the automatic
// translation is switched on (ADR 0001).
//
// `onReady` is called once the texts are in, so the placeholders that are
// already on screen switch to the target language.
function prefetchPlaceholderTexts(onReady?: () => void): void {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  if (!config.get<boolean>(settingName(SETTING_AUTO_TRANSLATE), false)) { return; }

  const ollama = getOllamaConfig();
  void placeholderTexts.prefetch(ollama.endpoint, ollama.model).then(() => {
    onReady?.();
  });
}

export function activate(context: vscode.ExtensionContext): void {
  const overlayManager = new OverlayManager();

  // Command 1: overlay (non-destructive)
  const translateCommand = vscode.commands.registerCommand(
    "vstranslate.translate",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) { vscode.window.showErrorMessage("VSTranslate: No active editor."); return; }

      try {
        const result = await getTranslations(editor.document, getEffectiveRange(editor));
        if (result) {
          overlayManager.showTranslation(editor, result.translations);
        } else {
          warnIfUnrecognized(editor.document);
        }
      } catch (err) {
        vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  );

  // Command 2: replace comment text with the translation
  const replaceCommand = vscode.commands.registerCommand(
    "vstranslate.replaceComments",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) { vscode.window.showErrorMessage("VSTranslate: No active editor."); return; }

      try {
        const result = await getTranslations(editor.document, getEffectiveRange(editor));
        if (!result) { warnIfUnrecognized(editor.document); return; }
        await vscode.workspace.applyEdit(buildEdit(editor.document.uri, editor.document, result, "replace"));
      } catch (err) {
        vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  );

  // Command 3: insert translation before the original comment text
  const insertCommand = vscode.commands.registerCommand(
    "vstranslate.insertComments",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) { vscode.window.showErrorMessage("VSTranslate: No active editor."); return; }

      try {
        const result = await getTranslations(editor.document, getEffectiveRange(editor));
        if (!result) { warnIfUnrecognized(editor.document); return; }
        await vscode.workspace.applyEdit(buildEdit(editor.document.uri, editor.document, result, "insert"));
      } catch (err) {
        vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  );

  async function translateFileWithMode(mode: "replace" | "insert"): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { vscode.window.showErrorMessage("VSTranslate: No active editor."); return; }
    try {
      const doc = editor.document;
      const originalText = doc.getText();
      const fileRange = new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
      const result = await getTranslations(doc, fileRange);
      if (!result) { warnIfUnrecognized(doc); return; }
      await vscode.workspace.applyEdit(buildEdit(doc.uri, doc, result, mode));
      await doc.save();
      showUndoNotification("File translated. Undo?", new Map([[doc.uri, originalText]]));
    } catch (err) {
      vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function translateWorkspaceWithMode(mode: "replace" | "insert"): Promise<void> {
    const confirmed = await vscode.window.showWarningMessage(
      "This will modify all text files in the workspace. Continue?",
      { modal: true },
      "Yes"
    );
    if (confirmed !== "Yes") { return; }

    const uris = await vscode.workspace.findFiles(
      "**/*",
      "{**/node_modules/**,**/dist/**,**/out/**,**/.git/**}"
    );
    const filtered = uris.filter((uri) => {
      const ext = uri.fsPath.split(".").pop()?.toLowerCase() ?? "";
      return !BINARY_EXTENSIONS.has(ext);
    });

    if (filtered.length === 0) {
      vscode.window.showInformationMessage("VSTranslate: No text files found in workspace.");
      return;
    }

    const originals = new Map<vscode.Uri, string>();
    let failedFile: string | undefined;

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "VSTranslate: Translating workspace", cancellable: true },
      async (progress, token) => {
        for (let i = 0; i < filtered.length; i++) {
          if (token.isCancellationRequested) { break; }
          const uri = filtered[i];
          const fileName = uri.fsPath.split(/[\\/]/).pop() ?? uri.fsPath;
          progress.report({ message: `${fileName} (${i + 1} of ${filtered.length})`, increment: (1 / filtered.length) * 100 });
          try {
            const doc = await vscode.workspace.openTextDocument(uri);
            const fileRange = new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
            const result = await getTranslations(doc, fileRange);
            if (!result) { continue; }
            const originalText = doc.getText();
            await vscode.workspace.applyEdit(buildEdit(uri, doc, result, mode));
            await doc.save();
            originals.set(uri, originalText);
          } catch {
            failedFile = fileName;
            break;
          }
        }
      }
    );

    if (failedFile) {
      vscode.window.showErrorMessage(`VSTranslate: Failed on "${failedFile}".`);
      if (originals.size > 0) {
        showUndoNotification(`${originals.size} file(s) were modified before the failure. Undo?`, originals);
      }
    } else if (originals.size > 0) {
      showUndoNotification(`Translated ${originals.size} file(s). Undo?`, originals);
    } else {
      vscode.window.showInformationMessage("VSTranslate: No non-English comments found in workspace.");
    }
  }

  // Commands 4-7: file and workspace translation, mode baked into the command
  const replaceFileCommand = vscode.commands.registerCommand(
    "vstranslate.replaceFile", () => translateFileWithMode("replace")
  );
  const insertFileCommand = vscode.commands.registerCommand(
    "vstranslate.insertFile", () => translateFileWithMode("insert")
  );
  const replaceWorkspaceCommand = vscode.commands.registerCommand(
    "vstranslate.replaceWorkspace", () => translateWorkspaceWithMode("replace")
  );
  const insertWorkspaceCommand = vscode.commands.registerCommand(
    "vstranslate.insertWorkspace", () => translateWorkspaceWithMode("insert")
  );

  // Command: translate all strings in the current file (replace in-place)
  const translateStringsFileCommand = vscode.commands.registerCommand(
    "vstranslate.translateStringsFile",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) { vscode.window.showErrorMessage("VSTranslate: No active editor."); return; }

      const confirmed = await vscode.window.showWarningMessage(
        "This will replace all string values in the file. Program behavior may change. Continue?",
        { modal: true },
        "Replace"
      );
      if (confirmed !== "Replace") { return; }

      try {
        const doc = editor.document;
        const originalText = doc.getText();
        const fileRange = new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
        const result = await getStringTranslations(doc, fileRange);
        if (!result) { return; }
        await vscode.workspace.applyEdit(buildStringEdit(doc.uri, result));
        await doc.save();
        showUndoNotification("Strings translated. Undo?", new Map([[doc.uri, originalText]]));
      } catch (err) {
        vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  );

  // Command: translate all strings in the workspace (replace in-place)
  const translateStringsWorkspaceCommand = vscode.commands.registerCommand(
    "vstranslate.translateStringsWorkspace",
    async () => {
      const confirmed = await vscode.window.showWarningMessage(
        "This will replace string values in all recognized source files. Program behavior may change. Continue?",
        { modal: true },
        "Replace"
      );
      if (confirmed !== "Replace") { return; }

      const uris = await vscode.workspace.findFiles(
        "**/*",
        "{**/node_modules/**,**/dist/**,**/out/**,**/.git/**}"
      );
      const filtered = uris.filter((uri) => {
        const ext = uri.fsPath.split(".").pop()?.toLowerCase() ?? "";
        return !BINARY_EXTENSIONS.has(ext);
      });

      if (filtered.length === 0) {
        vscode.window.showInformationMessage("VSTranslate: No text files found in workspace.");
        return;
      }

      const originals = new Map<vscode.Uri, string>();
      let failedFile: string | undefined;

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "VSTranslate: Translating workspace strings",
          cancellable: true,
        },
        async (progress, token) => {
          for (let i = 0; i < filtered.length; i++) {
            if (token.isCancellationRequested) { break; }

            const uri = filtered[i];
            const fileName = uri.fsPath.split(/[\\/]/).pop() ?? uri.fsPath;
            progress.report({ message: `${fileName} (${i + 1} of ${filtered.length})`, increment: (1 / filtered.length) * 100 });

            try {
              const doc = await vscode.workspace.openTextDocument(uri);
              const fileRange = new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
              const result = await getStringTranslations(doc, fileRange);
              if (!result) { continue; }

              const originalText = doc.getText();
              await vscode.workspace.applyEdit(buildStringEdit(uri, result));
              await doc.save();
              originals.set(uri, originalText);
            } catch {
              failedFile = fileName;
              break;
            }
          }
        }
      );

      if (failedFile) {
        vscode.window.showErrorMessage(`VSTranslate: Failed on "${failedFile}".`);
        if (originals.size > 0) {
          showUndoNotification(
            `${originals.size} file(s) were modified before the failure. Undo?`,
            originals
          );
        }
      } else if (originals.size > 0) {
        showUndoNotification(`Translated strings in ${originals.size} file(s). Undo?`, originals);
      } else {
        vscode.window.showInformationMessage("VSTranslate: No non-English strings found in workspace.");
      }
    }
  );

  // Command: overlay string translations (non-destructive)
  const translateStringsCommand = vscode.commands.registerCommand(
    "vstranslate.translateStrings",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) { vscode.window.showErrorMessage("VSTranslate: No active editor."); return; }

      try {
        const result = await getStringTranslations(editor.document, getEffectiveRange(editor));
        if (result) {
          overlayManager.showTranslation(editor, buildStringOverlay(result));
        }
      } catch (err) {
        vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  );

  // Command: replace string content with translation (destructive — requires confirmation)
  const replaceStringsCommand = vscode.commands.registerCommand(
    "vstranslate.replaceStrings",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) { vscode.window.showErrorMessage("VSTranslate: No active editor."); return; }

      const confirmed = await vscode.window.showWarningMessage(
        "Replacing string values may change program behavior. Continue?",
        { modal: true },
        "Replace"
      );
      if (confirmed !== "Replace") { return; }

      try {
        const result = await getStringTranslations(editor.document, getEffectiveRange(editor));
        if (!result) { return; }
        await vscode.workspace.applyEdit(buildStringEdit(editor.document.uri, result));
      } catch (err) {
        vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  );

  // Explorer command: translate comments in selected files/folders
  const explorerTranslateCommentsCommand = vscode.commands.registerCommand(
    "vstranslate.explorerTranslateComments",
    async (clickedUri: vscode.Uri, selectedUris: vscode.Uri[]) => {
      const roots = selectedUris?.length > 0 ? selectedUris : [clickedUri];

      const allFiles = (await Promise.all(roots.map(collectFiles))).flat();
      const filtered = allFiles.filter((uri) => {
        const ext = uri.fsPath.split(".").pop()?.toLowerCase() ?? "";
        return !BINARY_EXTENSIONS.has(ext);
      });

      if (filtered.length === 0) {
        vscode.window.showErrorMessage("VSTranslate: None of the selected files are text files.");
        return;
      }

      const pick = await vscode.window.showQuickPick(
        [
          { label: "Replace Comments with Translation", mode: "replace" as const },
          { label: "Insert Translated Comments", mode: "insert" as const },
        ],
        { placeHolder: "How should the translations be applied?" }
      );
      if (!pick) { return; }

      const originals = new Map<vscode.Uri, string>();
      let failedFile: string | undefined;

      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "VSTranslate: Translating comments", cancellable: true },
        async (progress, token) => {
          for (let i = 0; i < filtered.length; i++) {
            if (token.isCancellationRequested) { break; }
            const uri = filtered[i];
            const fileName = uri.fsPath.split(/[\\/]/).pop() ?? uri.fsPath;
            progress.report({ message: `${fileName} (${i + 1} of ${filtered.length})`, increment: (1 / filtered.length) * 100 });
            try {
              const doc = await vscode.workspace.openTextDocument(uri);
              const fileRange = new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
              const result = await getTranslations(doc, fileRange);
              if (!result) { continue; }
              const originalText = doc.getText();
              await vscode.workspace.applyEdit(buildEdit(uri, doc, result, pick.mode));
              await doc.save();
              originals.set(uri, originalText);
            } catch {
              failedFile = fileName;
              break;
            }
          }
        }
      );

      if (failedFile) {
        vscode.window.showErrorMessage(`VSTranslate: Failed on "${failedFile}".`);
        if (originals.size > 0) {
          showUndoNotification(`${originals.size} file(s) were modified before the failure. Undo?`, originals);
        }
      } else if (originals.size > 0) {
        showUndoNotification(`Translated ${originals.size} file(s). Undo?`, originals);
      } else {
        vscode.window.showInformationMessage("VSTranslate: No non-English comments found in the selected files.");
      }
    }
  );

  // Explorer command: translate strings in selected files/folders
  const explorerTranslateStringsCommand = vscode.commands.registerCommand(
    "vstranslate.explorerTranslateStrings",
    async (clickedUri: vscode.Uri, selectedUris: vscode.Uri[]) => {
      const roots = selectedUris?.length > 0 ? selectedUris : [clickedUri];

      const allFiles = (await Promise.all(roots.map(collectFiles))).flat();
      const filtered = allFiles.filter((uri) => {
        const ext = uri.fsPath.split(".").pop()?.toLowerCase() ?? "";
        return !BINARY_EXTENSIONS.has(ext);
      });

      if (filtered.length === 0) {
        vscode.window.showErrorMessage("VSTranslate: None of the selected files are text files.");
        return;
      }

      const confirmed = await vscode.window.showWarningMessage(
        `This will replace string values in ${filtered.length} file(s). Program behavior may change. Continue?`,
        { modal: true },
        "Replace"
      );
      if (confirmed !== "Replace") { return; }

      const originals = new Map<vscode.Uri, string>();
      let failedFile: string | undefined;

      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "VSTranslate: Translating strings", cancellable: true },
        async (progress, token) => {
          for (let i = 0; i < filtered.length; i++) {
            if (token.isCancellationRequested) { break; }
            const uri = filtered[i];
            const fileName = uri.fsPath.split(/[\\/]/).pop() ?? uri.fsPath;
            progress.report({ message: `${fileName} (${i + 1} of ${filtered.length})`, increment: (1 / filtered.length) * 100 });
            try {
              const doc = await vscode.workspace.openTextDocument(uri);
              const fileRange = new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
              const result = await getStringTranslations(doc, fileRange);
              if (!result) { continue; }
              const originalText = doc.getText();
              await vscode.workspace.applyEdit(buildStringEdit(uri, result));
              await doc.save();
              originals.set(uri, originalText);
            } catch {
              failedFile = fileName;
              break;
            }
          }
        }
      );

      if (failedFile) {
        vscode.window.showErrorMessage(`VSTranslate: Failed on "${failedFile}".`);
        if (originals.size > 0) {
          showUndoNotification(`${originals.size} file(s) were modified before the failure. Undo?`, originals);
        }
      } else if (originals.size > 0) {
        showUndoNotification(`Translated strings in ${originals.size} file(s). Undo?`, originals);
      } else {
        vscode.window.showInformationMessage("VSTranslate: No non-English strings found in the selected files.");
      }
    }
  );

  const clearCommand = vscode.commands.registerCommand(
    "vstranslate.clearOverlay",
    () => { overlayManager.clear(); }
  );

  // Command: pick a model from the ones available on the configured Ollama instance
  const selectModelCommand = vscode.commands.registerCommand(
    "vstranslate.selectModel",
    async () => {
      let models: string[];
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "VSTranslate", cancellable: false },
          async (progress) => {
            progress.report({ message: "Fetching models from Ollama…" });
            models = await getOllamaModels();
          }
        );
      } catch (err) {
        vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      if (models!.length === 0) {
        vscode.window.showInformationMessage("VSTranslate: No models found on the Ollama instance.");
        return;
      }

      const currentModel = vscode.workspace
        .getConfiguration(CONFIG_SECTION)
        .get<string>(settingName(SETTING_OLLAMA_MODEL), "");
      const items = models!.map((name) => ({
        label: name,
        description: name === currentModel ? "current" : undefined,
      }));

      const pick = await vscode.window.showQuickPick(items, { placeHolder: "Select an Ollama model" });
      if (!pick) { return; }

      await vscode.workspace
        .getConfiguration(CONFIG_SECTION)
        .update(settingName(SETTING_OLLAMA_MODEL), pick.label, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(`VSTranslate: Model set to "${pick.label}".`);
    }
  );

  // Command: translate the exact highlighted text — no comment parsing, pure fallback
  const translateRawCommand = vscode.commands.registerCommand(
    "vstranslate.translateRaw",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) { vscode.window.showErrorMessage("VSTranslate: No active editor."); return; }
      if (editor.selection.isEmpty) { vscode.window.showErrorMessage("VSTranslate: No text selected."); return; }

      const pick = await vscode.window.showQuickPick(
        [
          { label: "Show Translation (Overlay)", mode: "overlay" as const },
          { label: "Insert Translation Below", mode: "insert" as const },
          { label: "Replace with Translation", mode: "replace" as const },
        ],
        { placeHolder: "How should the translation be applied?" }
      );
      if (!pick) { return; }

      try {
        const { document: doc, selection } = editor;
        const lines: { line: number; text: string }[] = [];

        for (let i = selection.start.line; i <= selection.end.line; i++) {
          const full = doc.lineAt(i).text;
          let text: string;
          if (selection.start.line === selection.end.line) {
            text = full.slice(selection.start.character, selection.end.character);
          } else if (i === selection.start.line) {
            text = full.slice(selection.start.character);
          } else if (i === selection.end.line) {
            text = full.slice(0, selection.end.character);
          } else {
            text = full;
          }
          if (text.trim().length > 0) {
            lines.push({ line: i, text: text.trim() });
          }
        }

        if (lines.length === 0) { return; }

        let translations: { line: number; text: string }[] = [];
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "VSTranslate", cancellable: false },
          async (progress) => {
            progress.report({ message: "Translating…" });
            const origByLine = new Map(lines.map((l) => [l.line, l.text]));
            const raw = await translateWithOllama(lines);
            translations = raw.filter(
              (t) => !isSameAsSource(t.text, origByLine.get(t.line) ?? "")
            );
          }
        );

        if (translations.length === 0) {
          vscode.window.showInformationMessage("VSTranslate: Selection appears to already be in English.");
          return;
        }

        if (pick.mode === "overlay") {
          overlayManager.showTranslation(editor, translations);
        } else if (pick.mode === "replace") {
          const translatedText = translations.map((t) => t.text).join("\n");
          const edit = new vscode.WorkspaceEdit();
          edit.replace(doc.uri, selection, translatedText);
          await vscode.workspace.applyEdit(edit);
        } else {
          // Insert translated lines as new lines directly after the selection,
          // indented to match the first selected line.
          const indent = doc.lineAt(selection.start.line).text.match(/^(\s*)/)?.[1] ?? "";
          const insertText = translations.map((t) => `${indent}${t.text}`).join("\n") + "\n";
          const insertPos = new vscode.Position(selection.end.line + 1, 0);
          const edit = new vscode.WorkspaceEdit();
          edit.insert(doc.uri, insertPos, insertText);
          await vscode.workspace.applyEdit(edit);
        }
      } catch (err) {
        vscode.window.showErrorMessage(`VSTranslate: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  );

  // Auto-clear overlay when the user moves the cursor or changes the selection
  const selectionChangeListener = vscode.window.onDidChangeTextEditorSelection(
    () => { overlayManager.clear(); }
  );

  const showLogsCommand = vscode.commands.registerCommand(
    "vstranslate.showLogs",
    () => getOutputChannel().show(true)
  );

  // -------------------------------------------------------------------------
  // 自动翻译的接线（自动翻译的行内浮层）
  // -------------------------------------------------------------------------

  const autoPorts: AutoTranslatePorts = {
    translate: (lines) => translateWithOllama(lines),
    renderOverlays: (doc, overlays) => {
      const editor = findEditorByUri(doc.uri);
      if (!editor) { return; }
      overlayManager.showAutoOverlays(editor, overlays);
    },
    clearOverlays: (doc) => {
      const editor = findEditorByUri(doc.uri);
      if (!editor) { return; }
      overlayManager.clearAutoOverlays(editor);
    },
    getSettings: readAutoTranslateSettings,
    // 自动流程不弹进度通知、不弹错误弹窗，失败只写输出通道。
    log: (message) => {
      getOutputChannel().appendLine(`[${new Date().toLocaleTimeString()}] ${message}`);
    },
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  const autoEvents: AutoTranslateEventSource = {
    getActiveDocument: () => {
      const editor = vscode.window.activeTextEditor;
      return editor ? toAutoDocument(editor.document) : undefined;
    },
    onDidChangeActiveDocument: (callback) => {
      const subscription = vscode.window.onDidChangeActiveTextEditor((editor) => {
        callback(editor ? toAutoDocument(editor.document) : undefined);
      });
      return { dispose: () => subscription.dispose() };
    },
    onDidChangeDocument: (callback) => {
      const subscription = vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length === 0) { return; }
        // 受影响的行号（插入多行时新插入的行也算进去）。
        const changedLines = computeChangedLines(
          event.contentChanges.map((change) => ({
            startLine: change.range.start.line,
            endLine: change.range.end.line,
            text: change.text,
          }))
        );
        callback(toAutoDocument(event.document), changedLines);
      });
      return { dispose: () => subscription.dispose() };
    },
    onDidChangeSettings: (callback) => {
      const subscription = vscode.workspace.onDidChangeConfiguration((event) => {
        // 逐项判断哪些自动翻译关心的配置变了，控制器按 key 分类响应。
        const changed = AUTO_TRANSLATE_SETTING_KEYS.filter((key) =>
          event.affectsConfiguration(key)
        );
        if (changed.length > 0) { callback(changed); }
      });
      return { dispose: () => subscription.dispose() };
    },
  };

  const autoTranslateController = new AutoTranslateController(
    autoPorts,
    autoEvents,
    // 自动翻译的行提取：markdown 走全文翻译，其它语言走注释翻译。
    createAutoExtractor(),
    // 翻译缓存：会话级内存缓存，不写磁盘、不跨重启保留。
    new InMemoryTranslationCache()
  );
  autoTranslateController.start();

  // 占位文案本地化（ADR 0001）：自动翻译开启时预取一次本地化文案。
  // 文案到达后刷新已渲染的占位 —— 不用重新翻译。
  prefetchPlaceholderTexts(() => { autoTranslateController.refreshOverlayTexts(); });

  // 模型或 endpoint 变更时清空文案缓存并重新预取；
  // 自动翻译被重新开启时也会在这里预取一次。
  const placeholderConfigListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration(SETTING_OLLAMA_MODEL) ||
      event.affectsConfiguration(SETTING_OLLAMA_ENDPOINT)
    ) {
      placeholderTexts.invalidate();
    }
    prefetchPlaceholderTexts(() => { autoTranslateController.refreshOverlayTexts(); });
  });

  context.subscriptions.push(
    translateCommand,
    replaceCommand,
    insertCommand,
    replaceFileCommand,
    insertFileCommand,
    replaceWorkspaceCommand,
    insertWorkspaceCommand,
    translateStringsFileCommand,
    translateStringsWorkspaceCommand,
    translateStringsCommand,
    replaceStringsCommand,
    explorerTranslateCommentsCommand,
    explorerTranslateStringsCommand,
    clearCommand,
    selectModelCommand,
    translateRawCommand,
    showLogsCommand,
    selectionChangeListener,
    overlayManager,
    autoTranslateController,
    placeholderConfigListener
  );
}

export function deactivate(): void {
  // Cleanup is handled via context.subscriptions
}
