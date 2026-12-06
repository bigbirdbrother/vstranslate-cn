import * as vscode from "vscode";
import {
  translateWithOllama,
  getOllamaModels,
  getOutputChannel,
} from "./ollamaClient";
import { OverlayManager } from "./overlayManager";
import { CommentLine } from "./commentParser";
import { getCommentSyntax } from "./languageConfig";
import {
  buildCommentEditTargets,
  buildStringEditTargets,
  buildStringOverlayLines,
  collectCommentTargets,
  collectStringTargets,
  resolveManualRange,
  selectTranslatedLines,
  selectTranslatedStrings,
  StringEntry,
} from "./manualTranslation";
import { startAutoTranslate } from "./autoTranslate/wiring";
import { CONFIG_SECTION, relativeSettingName } from "./config";
import { SETTING_OLLAMA_MODEL } from "./autoTranslate/constants";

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
  const lines = collectCommentTargets(doc, syntax, range.start.line, range.end.line);

  if (lines.length === 0) { return null; }

  let translations: { line: number; text: string }[] = [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "VSTranslate", cancellable: false },
    async (progress) => {
      progress.report({ message: "Translating…" });
      const originalByLine = new Map(lines.map((l) => [l.line, l.text]));
      const raw = await translateWithOllama(lines);
      translations = selectTranslatedLines(raw, originalByLine);
    }
  );

  if (translations.length === 0) { return null; }
  return { translations, infoByLine: new Map(lines.map((l) => [l.line, l])) };
}

// ---------------------------------------------------------------------------
// String translation pipeline (separate from comments)
// ---------------------------------------------------------------------------

interface StringTranslationResult {
  entries: StringEntry[];
  translated: Map<number, string>; // id -> translated text
}

async function getStringTranslations(
  doc: vscode.TextDocument,
  range: vscode.Range
): Promise<StringTranslationResult | null> {
  const languageId = doc.languageId;
  const entries = collectStringTargets(doc, languageId, range.start.line, range.end.line);

  if (entries.length === 0) { return null; }

  let translated = new Map<number, string>();
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "VSTranslate", cancellable: false },
    async (progress) => {
      progress.report({ message: "Translating strings…" });
      const payload = entries.map((e) => ({ line: e.id, text: e.info.text }));
      const raw = await translateWithOllama(payload);
      translated = selectTranslatedStrings(entries, raw);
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
  for (const target of buildStringEditTargets(result.entries, result.translated)) {
    const range = new vscode.Range(target.line, target.start, target.line, target.end);
    edit.replace(uri, range, target.text);
  }
  return edit;
}

// Builds the overlay lines for the string overlay command.
// Multiple strings on the same source line are joined with " | ".
function buildStringOverlay(result: StringTranslationResult): { line: number; text: string }[] {
  return buildStringOverlayLines(result.entries, result.translated);
}

// Builds a WorkspaceEdit for a single document given translation results and mode.
function buildEdit(
  uri: vscode.Uri,
  doc: vscode.TextDocument,
  result: TranslationResult,
  mode: "replace" | "insert"
): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  const targets = buildCommentEditTargets(
    result.translations,
    result.infoByLine,
    mode,
    (line) => doc.lineAt(line).text
  );
  for (const target of targets) {
    const range = new vscode.Range(target.line, target.start, target.line, target.end);
    edit.replace(uri, range, target.text);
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
  const range = resolveManualRange(editor.selection, (line) => editor.document.lineAt(line).text.length);
  return new vscode.Range(range.startLine, range.startChar, range.endLine, range.endChar);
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
        .get<string>(relativeSettingName(SETTING_OLLAMA_MODEL), "");
      const items = models!.map((name) => ({
        label: name,
        description: name === currentModel ? "current" : undefined,
      }));

      const pick = await vscode.window.showQuickPick(items, { placeHolder: "Select an Ollama model" });
      if (!pick) { return; }

      await vscode.workspace
        .getConfiguration(CONFIG_SECTION)
        .update(relativeSettingName(SETTING_OLLAMA_MODEL), pick.label, vscode.ConfigurationTarget.Global);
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
            translations = selectTranslatedLines(raw, origByLine);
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

  const autoTranslate = startAutoTranslate(overlayManager);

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
    autoTranslate
  );
}

export function deactivate(): void {
  // Cleanup is handled via context.subscriptions
}
