/**
 * The controller of the automatic translation — the only new controller seam
 * of the auto-translation pipeline.
 *
 * It must not import vscode: every external capability arrives through the
 * injected ports, so the whole flow is unit-testable with fakes.
 */

import type { LineTranslation } from "../translationParser";
import type {
  AutoTranslateDisposable,
  AutoTranslateEventSource,
  AutoTranslatePorts,
  LineExtractor,
} from "./ports";
import type {
  AutoTranslateDocument,
  AutoTranslateLine,
  AutoTranslateOverlay,
} from "./types";

/**
 * File eligibility of the automatic translation: only real files on disk are
 * translated, and files VS Code could not recognize (plaintext) are skipped.
 */
export function isEligibleDocument(doc: AutoTranslateDocument): boolean {
  return doc.scheme === "file" && doc.languageId !== "plaintext";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Translates a document automatically and shows the result as auto-channel
 * inline overlays.
 */
export class AutoTranslateController {
  /** The translation currently in flight (or the last one that ran). */
  private pending: Promise<void> = Promise.resolve();
  /** Subscriptions held on the event source. */
  private disposables: AutoTranslateDisposable[] = [];

  constructor(
    private readonly ports: AutoTranslatePorts,
    private readonly events: AutoTranslateEventSource,
    private readonly extractor: LineExtractor
  ) {}

  /** Subscribes to the event source and translates the current active document once. */
  start(): void {
    const subscription = this.events.onDidChangeActiveDocument((doc) => {
      this.schedule(doc);
    });
    if (subscription) {
      this.disposables.push(subscription);
    }

    const current = this.events.getActiveDocument();
    if (current) {
      this.schedule(current);
    }
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables = [];
  }

  /** Resolves once the running translation has finished. */
  async whenIdle(): Promise<void> {
    await this.pending;
  }

  /**
   * Translates a single document and renders the result. Does nothing when the
   * automatic translation is switched off or the document is not eligible.
   */
  async translateDocument(doc: AutoTranslateDocument): Promise<void> {
    const settings = this.ports.getSettings();
    if (!settings.enabled) { return; }
    if (!isEligibleDocument(doc)) { return; }

    let lines: AutoTranslateLine[];
    try {
      lines = await this.extractor.extract(doc);
    } catch (err) {
      this.ports.log(`自动翻译失败（提取注释 ${doc.uri}）：${errorMessage(err)}`);
      return;
    }
    if (lines.length === 0) { return; }

    let translations: LineTranslation[];
    try {
      translations = await this.ports.translate(lines);
    } catch (err) {
      // The automatic flow never shows a notification — failures only reach
      // the output channel.
      this.ports.log(`自动翻译失败（${doc.uri}）：${errorMessage(err)}`);
      return;
    }

    const originalByLine = new Map(lines.map((l) => [l.line, l.text]));
    const overlays: AutoTranslateOverlay[] = [];
    for (const translation of translations) {
      const original = originalByLine.get(translation.line) ?? "";
      // A translation identical to the source adds nothing to the line.
      if (translation.text.toLowerCase() === original.toLowerCase()) { continue; }
      overlays.push({ line: translation.line, text: translation.text, kind: "translation" });
    }
    if (overlays.length === 0) { return; }

    this.ports.renderOverlays(doc, overlays);
  }

  /** Queues a translation behind the running one, so the order stays stable. */
  private schedule(doc: AutoTranslateDocument | undefined): void {
    this.pending = this.pending.then(() => this.handleActiveDocument(doc));
  }

  private async handleActiveDocument(doc: AutoTranslateDocument | undefined): Promise<void> {
    if (!doc) { return; }
    try {
      await this.translateDocument(doc);
    } catch (err) {
      this.ports.log(`自动翻译失败（${doc.uri}）：${errorMessage(err)}`);
    }
  }
}
