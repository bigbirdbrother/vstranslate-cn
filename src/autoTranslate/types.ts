/**
 * Pure types for the auto-translation pipeline.
 *
 * This module must not import vscode — the controller depends on it and has
 * to stay unit-testable without a vscode mock.
 */

/** A source line waiting to be translated. */
export interface AutoTranslateLine {
  /** 0-based line number inside the document. */
  line: number;
  /** Original text to translate (comment body or Markdown body line). */
  text: string;
}

/** 一个请求单元：一次翻译请求要送进去的行。 */
export interface AutoTranslateRequestUnit {
  /** 单元序号（日志用）。 */
  index: number;
  /** 单元内的行，按行号升序。 */
  lines: AutoTranslateLine[];
}

/** What an inline overlay of the automatic translation represents. */
export type OverlayKind = "translation" | "translating" | "error";

/** One inline overlay rendered by the automatic translation. */
export interface AutoTranslateOverlay {
  /** 0-based line number inside the document. */
  line: number;
  /** Text shown inline (translation, or the placeholder text). */
  text: string;
  kind: OverlayKind;
  /** Error summary, shown on hover when kind === "error". */
  error?: string;
}

/** Minimal view of a document the controller works on. */
export interface AutoTranslateDocument {
  /** Stable identity of the document (the document URI as a string). */
  uri: string;
  /** Document scheme: file / untitled / git / output … decides eligibility. */
  scheme: string;
  languageId: string;
  lineCount: number;
  lineAt(line: number): { text: string };
}

/**
 * Snapshot of the settings the controller needs.
 *
 * The look of the inline overlays (anchor, colors) is not part of it: the
 * rendering side reads the vscode configuration directly, so there is exactly
 * one source of truth for it.
 */
export interface AutoTranslateSettings {
  enabled: boolean;
  concurrency: number;
  requestIntervalMs: number;
  /** Localized "translating" placeholder text. */
  translatingText: string;
  /** Localized "failed" placeholder text. */
  failedText: string;
}
