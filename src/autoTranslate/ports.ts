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
  AutoTranslateLine,
  AutoTranslateOverlay,
  AutoTranslateSettings,
} from "./types";

export type { AutoTranslateDocument } from "./types";

/** Something that can be released again (a VSCode-style disposable). */
export interface AutoTranslateDisposable {
  dispose(): void;
}

/** All external capabilities the controller depends on. */
export interface AutoTranslatePorts {
  /** Translates a batch of numbered lines; the result matches translateWithOllama. */
  translate(lines: { line: number; text: string }[]): Promise<LineTranslation[]>;
  /** Renders the auto channel overlays of a document (replace-all semantics). */
  renderOverlays(doc: AutoTranslateDocument, overlays: AutoTranslateOverlay[]): void;
  /** Clears the auto channel overlays of a document. */
  clearOverlays(doc: AutoTranslateDocument): void;
  /** Reads the current settings snapshot. */
  getSettings(): AutoTranslateSettings;
  /** Writes a diagnostic message to the output channel. */
  log(message: string): void;
  /** Timer port — tests inject a fake timer. */
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Source of the events the controller reacts to. */
export interface AutoTranslateEventSource {
  /** The document that is active right now (undefined when there is none). */
  getActiveDocument(): AutoTranslateDocument | undefined;
  /** The active editor changed (undefined means there is no active editor). */
  onDidChangeActiveDocument(
    callback: (doc: AutoTranslateDocument | undefined) => void
  ): AutoTranslateDisposable | void;
  /** The content of a document changed. */
  onDidChangeDocument(
    callback: (doc: AutoTranslateDocument) => void
  ): AutoTranslateDisposable | void;
  /** Any vstranslate setting changed. */
  onDidChangeSettings(callback: () => void): AutoTranslateDisposable | void;
}

/** Pluggable line extraction strategy — keeps queue/cache/debounce content-agnostic. */
export interface LineExtractor {
  extract(doc: AutoTranslateDocument): Promise<AutoTranslateLine[]> | AutoTranslateLine[];
}
