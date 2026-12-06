/**
 * The controller of the automatic translation — the only new controller seam
 * of the auto-translation pipeline.
 *
 * It must not import vscode: every external capability arrives through the
 * injected ports, so the whole flow is unit-testable with fakes.
 */

import { OllamaConnectionError } from "../ollamaErrors";
import type { LineTranslation } from "../translationParser";
import { CHUNK_SIZE } from "./constants";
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
  AutoTranslateSettings,
} from "./types";

/**
 * File eligibility of the automatic translation: only real files on disk are
 * translated, and files VS Code could not recognize (plaintext) are skipped.
 */
export function isEligibleDocument(doc: AutoTranslateDocument): boolean {
  return doc.scheme === "file" && doc.languageId !== "plaintext";
}

/** One chunk of lines — a single request of the queue. */
export interface LineChunk {
  /** Zero-based chunk number, used in log messages. */
  index: number;
  /** The lines of this chunk, ordered by line number. */
  lines: AutoTranslateLine[];
}

/** Outcome of translating one chunk. */
type ChunkOutcome =
  | { status: "ok"; translations: LineTranslation[] }
  /** A single chunk failed — the queue continues with the next chunk. */
  | { status: "failed"; error: string }
  /** Ollama is unreachable — the whole queue is aborted. */
  | { status: "aborted"; error: string };

/**
 * Splits the lines into chunks of at most CHUNK_SIZE entries, keeping the
 * order of the lines (top to bottom).
 */
export function chunkLines(lines: AutoTranslateLine[]): LineChunk[] {
  const chunks: LineChunk[] = [];
  for (let i = 0; i < lines.length; i += CHUNK_SIZE) {
    chunks.push({ index: chunks.length, lines: lines.slice(i, i + CHUNK_SIZE) });
  }
  return chunks;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Translates a document automatically and shows the result as auto-channel
 * inline overlays.
 *
 * The lines are translated in chunks of CHUNK_SIZE entries, dispatched from
 * top to bottom. Every line waiting for its translation shows a 翻译中占位
 * right away; each chunk replaces its own placeholders when it comes back.
 *
 * At most `settings.concurrency` chunks are in flight at the same time and
 * two adjacent dispatches are at least `settings.requestIntervalMs`
 * milliseconds apart. Chunks may come back out of order — each chunk only
 * replaces its own placeholders, the document is re-rendered as a whole.
 */
export class AutoTranslateController {
  /** The translation currently in flight (or the last one that ran). */
  private pending: Promise<void> = Promise.resolve();
  /** Subscriptions held on the event source. */
  private disposables: AutoTranslateDisposable[] = [];
  /**
   * The overlays currently shown per document. The render port replaces the
   * whole set of a document, so the controller keeps the state and re-renders
   * it after every change.
   */
  private readonly overlayStates = new Map<string, Map<number, AutoTranslateOverlay>>();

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

    // The queue is dispatched from top to bottom.
    const ordered = [...lines].sort((a, b) => a.line - b.line);
    const chunks = chunkLines(ordered);

    // Every line waiting for its translation shows a 翻译中占位 right away.
    const state = new Map<number, AutoTranslateOverlay>();
    for (const line of ordered) {
      state.set(line.line, {
        line: line.line,
        text: settings.translatingText,
        kind: "translating",
      });
    }
    this.overlayStates.set(doc.uri, state);
    this.render(doc);

    await this.runQueue(doc, chunks, state, settings);
  }

  /**
   * Runs the chunk queue.
   *
   * At most `settings.concurrency` chunks are in flight at the same time;
   * two adjacent dispatches are at least `settings.requestIntervalMs`
   * milliseconds apart. Chunks may come back out of order — each chunk only
   * replaces its own placeholders, the render port replaces the whole set of
   * the document every time.
   */
  private async runQueue(
    doc: AutoTranslateDocument,
    chunks: LineChunk[],
    state: Map<number, AutoTranslateOverlay>,
    settings: AutoTranslateSettings
  ): Promise<void> {
    const concurrency = Math.max(1, Math.trunc(settings.concurrency) || 1);
    const intervalMs = Math.max(0, settings.requestIntervalMs);

    /** The chunks that are currently in flight. */
    const inFlight = new Set<Promise<void>>();
    /** The index of the next chunk to dispatch. */
    let next = 0;
    /** Ollama is unreachable — the whole queue is aborted. */
    let aborted = false;

    /** Applies the outcome of one chunk to the overlay state. */
    const handleOutcome = (chunk: LineChunk, outcome: ChunkOutcome): void => {
      if (outcome.status === "ok") {
        this.applyTranslations(chunk, outcome.translations, state, settings);
      } else {
        this.markChunkFailed(chunk, state, settings, outcome.error);
        this.ports.log(
          `自动翻译失败（${doc.uri} 第 ${chunk.index + 1} 块，共 ${chunk.lines.length} 行）：${outcome.error}`
        );

        if (outcome.status === "aborted") {
          // Ollama is unreachable: abort the whole queue, every line that is
          // not translated becomes a failed placeholder.
          aborted = true;
          const remaining = chunks.slice(next);
          for (const rest of remaining) {
            this.markChunkFailed(rest, state, settings, outcome.error);
          }
          const pendingLines = remaining.reduce((sum, c) => sum + c.lines.length, 0);
          this.ports.log(
            `自动翻译中止（${doc.uri}）：Ollama 连接失败，剩余 ${pendingLines} 行未翻译`
          );
        }
      }

      // The render port replaces the whole set of the document, so every change
      // re-renders all overlays of the document.
      this.render(doc);
    };

    /** Dispatches one chunk into a free concurrency slot. */
    const dispatch = (chunk: LineChunk): void => {
      const task = this.translateChunk(chunk)
        .then((outcome) => { handleOutcome(chunk, outcome); })
        .catch((err) => {
          this.ports.log(`自动翻译失败（${doc.uri}）：${errorMessage(err)}`);
        });
      inFlight.add(task);
      const forget = (): void => { inFlight.delete(task); };
      task.then(forget, forget);
    };

    // The dispatch cadence: two adjacent dispatches are at least intervalMs
    // milliseconds apart. An interval of 0 does not wait at all.
    let cadence: Promise<void> = Promise.resolve();

    while (next < chunks.length) {
      // Wait until a concurrency slot is free.
      while (inFlight.size >= concurrency && !aborted) {
        await Promise.race([...inFlight]);
      }
      if (aborted) { break; }

      // Wait until the interval since the last dispatch has passed.
      await cadence;
      if (aborted) { break; }

      const chunk = chunks[next];
      next += 1;
      dispatch(chunk);

      cadence = next < chunks.length && intervalMs > 0
        ? this.wait(intervalMs)
        : Promise.resolve();
    }

    // Wait for the chunks that are still in flight.
    while (inFlight.size > 0) {
      await Promise.all([...inFlight]);
    }
  }

  /** Waits for the given milliseconds through the timer port (tests inject a fake timer). */
  private wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.ports.setTimeout(() => resolve(), ms);
    });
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

  /**
   * Translates one chunk. A connection failure aborts the queue, every other
   * failure only skips the chunk.
   */
  private async translateChunk(chunk: LineChunk): Promise<ChunkOutcome> {
    try {
      const translations = await this.ports.translate(
        chunk.lines.map((line) => ({ line: line.line, text: line.text }))
      );
      if (translations.length === 0) {
        // The answer could not be parsed — the chunk failed, the queue goes on.
        return { status: "failed", error: "响应中没有解析出任何译文" };
      }
      return { status: "ok", translations };
    } catch (err) {
      if (err instanceof OllamaConnectionError) {
        return { status: "aborted", error: errorMessage(err) };
      }
      return { status: "failed", error: errorMessage(err) };
    }
  }

  /** Replaces the placeholders of a chunk with the translations it returned. */
  private applyTranslations(
    chunk: LineChunk,
    translations: LineTranslation[],
    state: Map<number, AutoTranslateOverlay>,
    settings: AutoTranslateSettings
  ): void {
    const originalByLine = new Map(chunk.lines.map((line) => [line.line, line.text]));
    const translated = new Set<number>();

    for (const translation of translations) {
      const original = originalByLine.get(translation.line);
      if (original === undefined) {
        // The model answered with a line that does not belong to this chunk.
        continue;
      }
      translated.add(translation.line);

      // A translation identical to the source adds nothing to the line.
      if (translation.text.toLowerCase() === original.toLowerCase()) {
        state.delete(translation.line);
        continue;
      }
      state.set(translation.line, {
        line: translation.line,
        text: translation.text,
        kind: "translation",
      });
    }

    // Lines of the chunk the model did not translate must not stay in the
    // 翻译中占位 state forever — they become failed placeholders.
    for (const line of chunk.lines) {
      if (!translated.has(line.line)) {
        state.set(line.line, {
          line: line.line,
          text: settings.failedText,
          kind: "error",
          error: "响应中没有该行的译文",
        });
      }
    }
  }

  /** Turns every line of a chunk into a failed placeholder. */
  private markChunkFailed(
    chunk: LineChunk,
    state: Map<number, AutoTranslateOverlay>,
    settings: AutoTranslateSettings,
    error: string
  ): void {
    for (const line of chunk.lines) {
      state.set(line.line, {
        line: line.line,
        text: settings.failedText,
        kind: "error",
        error,
      });
    }
  }

  /** Renders the whole overlay set of a document (replace-all semantics). */
  private render(doc: AutoTranslateDocument): void {
    const state = this.overlayStates.get(doc.uri);
    const overlays = [...(state?.values() ?? [])].sort((a, b) => a.line - b.line);
    this.ports.renderOverlays(doc, overlays);
  }
}
