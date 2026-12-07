/**
 * Ports of the auto-translation pipeline — every external capability the
 * controller needs, expressed without any vscode dependency.
 *
 * The controller only talks to these interfaces, so the whole auto-translation
 * flow is unit-testable with fake implementations.
 */

import type { LineTranslation } from "../translationParser";
import type {
  AutoTranslateDocument,
  AutoTranslateOverlay,
  AutoTranslateRequestUnit,
  AutoTranslateSettings,
} from "./types";

export type { AutoTranslateDocument } from "./types";

/** Something that can be released again (a VSCode-style disposable). */
export interface AutoTranslateDisposable {
  dispose(): void;
}

/** All external capabilities the controller depends on. */
export interface AutoTranslatePorts {
  /**
   * 翻译一批行：每解析出一行译文就立刻产出。
   *
   * @param signal 中止信号：中止时底层的 HTTP 请求会被中断，迭代结束。
   */
  translate(
    lines: { line: number; text: string }[],
    signal: AbortSignal
  ): AsyncIterable<LineTranslation>;
  /** Renders the automatic translation's inline overlays of a document (replace-all semantics). */
  renderOverlays(doc: AutoTranslateDocument, overlays: AutoTranslateOverlay[]): void;
  /** Clears the automatic translation's inline overlays of a document. */
  clearOverlays(doc: AutoTranslateDocument): void;
  /** Reads the current settings snapshot. */
  getSettings(): AutoTranslateSettings;
  /** Writes a diagnostic message to the output channel. */
  log(message: string): void;
  /** Timer port — tests inject a fake timer. */
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * 翻译缓存 —— 会话级内存缓存。
 *
 * 它不是 `AutoTranslatePorts` 的一部分：缓存由控制器通过构造参数注入，
 * 实现放在 `src/autoTranslate/cache.ts`（不写磁盘、不跨重启保留）。
 */

/** 一行译文的身份：文件 + 行号 + 该行内容。 */
export interface TranslationCacheKey {
  /** 文件 URI。 */
  readonly uri: string;
  /** 0 基行号。 */
  readonly line: number;
  /** 该行的原文内容。 */
  readonly content: string;
}

export interface TranslationCache {
  /** 取回该行在当前内容下的译文；未命中时是 undefined。 */
  get(key: TranslationCacheKey): string | undefined;
  /** 记下该行在当前内容下的译文。 */
  set(key: TranslationCacheKey, translation: string): void;
  /** 整体失效：模型、endpoint 或提示词变了时调用。 */
  clear(): void;
}

/** Source of the events the controller reacts to. */
export interface AutoTranslateEventSource {
  /** The document that is active right now (undefined when there is none). */
  getActiveDocument(): AutoTranslateDocument | undefined;
  /** The active editor changed (undefined means there is no active editor). */
  onDidChangeActiveDocument(
    callback: (doc: AutoTranslateDocument | undefined) => void
  ): AutoTranslateDisposable | void;
  /**
   * The content of a document changed.
   *
   * `changedLines` are the 0-based line numbers the change affected (in the
   * new document) — inserted lines count as changed too.
   */
  onDidChangeDocument(
    callback: (doc: AutoTranslateDocument, changedLines: readonly number[]) => void
  ): AutoTranslateDisposable | void;
  /**
   * Any vstranslate setting changed.
   *
   * The callback receives the keys that changed (full configuration keys,
   * e.g. `vstranslate.overlayColor`), so the controller can react to each
   * kind of change on its own.
   */
  onDidChangeSettings(
    callback: (changedKeys: readonly string[]) => void
  ): AutoTranslateDisposable | void;
  /**
   * A document was closed.
   *
   * The callback receives the URI of the closed document — the controller
   * drops everything it holds for it (the document view and its inline
   * overlays).
   */
  onDidCloseDocument(
    callback: (uri: string) => void
  ): AutoTranslateDisposable | void;
}

/**
 * 可插拔的提取策略 —— 队列 / 缓存 / 防抖与内容模式无关。
 *
 * 提取器直接给出请求单元：切分规则由内容模式（注释翻译 / 全文翻译）决定，
 * 控制器不再自己按固定行数切分。
 */
export interface LineExtractor {
  extract(
    doc: AutoTranslateDocument
  ): Promise<AutoTranslateRequestUnit[]> | AutoTranslateRequestUnit[];
}
