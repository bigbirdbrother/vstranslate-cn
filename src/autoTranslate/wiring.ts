/**
 * The wiring of the automatic translation — everything that connects the
 * auto-translation controller to VS Code.
 *
 * The controller itself knows nothing about vscode: it talks to ports and
 * event sources. This module provides those ports and event sources and
 * owns the placeholder texts (ADR 0001), so `extension.ts` only has to
 * register the commands and start the wiring.
 */

import * as vscode from "vscode";
import { getOllamaConfig, getOutputChannel, requestUiLabels, translateWithOllama } from "../ollamaClient";
import { OverlayManager } from "../overlayManager";
import { CONFIG_SECTION, settingName } from "../config";
import { AutoTranslateController } from "./controller";
import { InMemoryTranslationCache } from "./cache";
import { createAutoExtractor } from "./autoExtractor";
import { computeChangedLines } from "./changeLines";
import { PlaceholderTextProvider } from "./placeholderTexts";
import {
  AUTO_TRANSLATE_SETTING_KEYS,
  SETTING_AUTO_TRANSLATE,
  SETTING_AUTO_TRANSLATE_CONCURRENCY,
  SETTING_AUTO_TRANSLATE_REQUEST_INTERVAL,
  SETTING_OLLAMA_ENDPOINT,
  SETTING_OLLAMA_MODEL,
} from "./constants";
import type {
  AutoTranslateEventSource,
  AutoTranslatePorts,
} from "./ports";
import type {
  AutoTranslateDocument,
  AutoTranslateSettings,
} from "./types";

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

// The capabilities the controller gets from VS Code.
function createPorts(overlayManager: OverlayManager): AutoTranslatePorts {
  return {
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
}

// The events the controller reacts to.
function createEvents(): AutoTranslateEventSource {
  return {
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
    onDidCloseDocument: (callback) => {
      const subscription = vscode.workspace.onDidCloseTextDocument((doc) => {
        callback(doc.uri.toString());
      });
      return { dispose: () => subscription.dispose() };
    },
  };
}

/** The running automatic translation — disposed with the extension. */
export interface AutoTranslateWiring extends vscode.Disposable {
  /** The controller that drives the automatic translation. */
  readonly controller: AutoTranslateController;
}

/**
 * Starts the automatic translation: the controller, its ports and the
 * placeholder texts (ADR 0001).
 */
export function startAutoTranslate(overlayManager: OverlayManager): AutoTranslateWiring {
  const controller = new AutoTranslateController(
    createPorts(overlayManager),
    createEvents(),
    // 自动翻译的行提取：markdown 走全文翻译，其它语言走注释翻译。
    createAutoExtractor(),
    // 翻译缓存：会话级内存缓存，不写磁盘、不跨重启保留。
    new InMemoryTranslationCache()
  );
  controller.start();

  // 占位文案本地化（ADR 0001）：自动翻译开启时预取一次本地化文案。
  // 文案到达后刷新已渲染的占位 —— 不用重新翻译。
  prefetchPlaceholderTexts(() => { controller.refreshOverlayTexts(); });

  // 模型或 endpoint 变更时清空文案缓存并重新预取；
  // 自动翻译被重新开启时也会在这里预取一次。
  const placeholderConfigListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration(SETTING_OLLAMA_MODEL) ||
      event.affectsConfiguration(SETTING_OLLAMA_ENDPOINT)
    ) {
      placeholderTexts.invalidate();
    }
    prefetchPlaceholderTexts(() => { controller.refreshOverlayTexts(); });
  });

  return {
    controller,
    dispose: () => {
      placeholderConfigListener.dispose();
      controller.dispose();
    },
  };
}
