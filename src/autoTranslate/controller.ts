/**
 * The controller of the automatic translation — the only new controller seam
 * of the auto-translation pipeline.
 *
 * It must not import vscode: every external capability arrives through the
 * injected ports, so the whole flow is unit-testable with fakes.
 */

import { OllamaConnectionError } from "../ollamaErrors";
import { isSameAsSource } from "../translationParser";
import type { LineTranslation } from "../translationParser";
import {
  CLOSED_DOCUMENT_MARKER_LIMIT,
  EDIT_DEBOUNCE_MS,
  SETTINGS_INVALIDATING_TRANSLATIONS,
  SETTINGS_TOGGLING_TRANSLATION,
} from "./constants";
import type {
  AutoTranslateDisposable,
  AutoTranslateEventSource,
  AutoTranslatePorts,
  LineExtractor,
  TranslationCache,
} from "./ports";
import type {
  AutoTranslateDocument,
  AutoTranslateLine,
  AutoTranslateOverlay,
  AutoTranslateRequestUnit,
  AutoTranslateSettings,
} from "./types";

/**
 * File eligibility of the automatic translation: only real files on disk are
 * translated, and files VS Code could not recognize (plaintext) are skipped.
 */
export function isEligibleDocument(doc: AutoTranslateDocument): boolean {
  return doc.scheme === "file" && doc.languageId !== "plaintext";
}

/**
 * 一次运行（一个文档的一次自动翻译）需要的上下文。
 *
 * 这些值在整趟队列里一直有效，打包在一起免得队列方法带一长串参数。
 */
interface RunContext {
  /** 运行代号：代号失效后不再派发新的请求单元。 */
  token: number;
  /** 取消信号：resolve 之后队列立刻停止派发。 */
  cancelled: Promise<void>;
  /** 本次运行的中止信号：取消时在途的 HTTP 请求被中断。 */
  abort: AbortController;
  /**
   * 派发时翻译缓存的世代。
   *
   * 世代变了就说明翻译条件变了（模型、endpoint 或提示词）：这一轮还在途的
   * 译文是按旧配置算出来的，不能再写进刚被清空的翻译缓存。
   */
  cacheEpoch: number;
  /** 派发时的行内容快照 —— 在途结果回来时用它校验这一行是否还是派发时的内容。 */
  contentSnapshot: Map<number, string>;
  /** 本次运行还没派发出去的行 —— 派发一个请求单元就移走它的行。 */
  undispatched: Set<number>;
}

/**
 * Outcome of translating one request unit.
 *
 * 译文是逐行应用的，所以这个结果只说明「这个请求单元整体怎么样」，
 * 不再携带译文本身。
 */
type RequestUnitOutcome =
  /** 这一单元跑完了 —— 收到的行已经逐行贴上，没收到的行已标为失败。 */
  | { status: "ok" }
  /** A single request unit failed — the queue continues with the next one. */
  | { status: "failed"; error: string }
  /** Ollama is unreachable — the whole queue is aborted. */
  | { status: "aborted"; error: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Translates a document automatically and shows the result as the inline
 * overlays of the automatic translation.
 *
 * The lines are grouped into request units by the extractor (注释翻译按注释
 * 语义切分，全文翻译按固定行数切分），dispatched from top to bottom. Every
 * line waiting for its translation shows a 翻译中占位 right away; each request
 * unit replaces its own placeholders when it comes back.
 *
 * At most `settings.concurrency` request units are in flight at the same time
 * and two adjacent dispatches are at least `settings.requestIntervalMs`
 * milliseconds apart. Request units may come back out of order — each one only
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
  /**
   * The document view behind every overlay state (clearing / re-rendering).
   */
  private readonly documents = new Map<string, AutoTranslateDocument>();
  /**
   * 每个文档的运行代号：代号一旦失效（切换标签页、关闭自动翻译、同文档
   * 重新翻译），该运行就不再派发新的请求单元 —— 已在途的请求单元不受影响，跑完后照样
   * 写进翻译缓存。
   */
  private readonly runTokens = new Map<string, number>();
  /**
   * 每个文档当前运行的中止信号：取消时在途的流被中断（HTTP 请求被打断）。
   */
  private readonly runAborts = new Map<string, AbortController>();
  /**
   * 每个文档还没派发出去的行：运行被取消时，这些行的占位会被撤掉 ——
   * 没有译文会替换它们，占位不能一直悬着。
   */
  private readonly undispatchedLines = new Map<string, Set<number>>();
  /**
   * 翻译缓存的世代：模型、endpoint 或提示词变了就加一。
   *
   * 在途的译文是按旧配置算出来的 —— 翻译条件变了之后它们不能再写进
   * 刚被清空的翻译缓存。派发时记下世代，回来时对不上就不写缓存。
   */
  private cacheEpoch = 0;
  /**
   * 每个文档当前运行的「取消信号」：取消时 resolve，唤醒正在等待并发槽位
   * 或请求间隔的队列，让它立刻停止派发。
   */
  private readonly cancelSignals = new Map<string, { token: number; resolve: () => void }>();
  /** 在途的请求单元任务（跨运行）：`whenIdle` 要等它们跑完。 */
  private readonly inFlightTasks = new Set<Promise<void>>();
  /**
   * 编辑防抖定时器（按 URI）：每次编辑都重置，停顿 EDIT_DEBOUNCE_MS 之后
   * 触发重新提取与重译。
   */
  private readonly debounceTimers = new Map<string, unknown>();
  /** 当前活动文档的 URI —— 切换标签页时用它取消上一个文件的队列。 */
  private activeUri: string | undefined;
  /**
   * 已经关闭的文档：控制器不再为它保留任何东西。
   * 同一个文件重新打开时（活动文档变化 / 编辑事件）会重新被记起。
   */
  private readonly closedUris = new Set<string>();
  constructor(
    private readonly ports: AutoTranslatePorts,
    private readonly events: AutoTranslateEventSource,
    private readonly extractor: LineExtractor,
    /** 翻译缓存（会话级内存缓存）—— 通过构造参数注入，不属于端口。 */
    private readonly cache: TranslationCache
  ) {}

  /** Subscribes to the event source and translates the current active document once. */
  start(): void {
    const subscription = this.events.onDidChangeActiveDocument((doc) => {
      const nextUri = doc?.uri;
      if (nextUri !== undefined) {
        // 文档重新打开了（同一个文件再次成为活动文档）：不再是「已关闭」。
        this.closedUris.delete(nextUri);
      }
      if (this.activeUri !== undefined && this.activeUri !== nextUri) {
        // 切换标签页：取消上一个文件未派发的请求单元（已在途的请求让它跑完），
        // 并撤掉那些不会再有译文的行的占位。
        this.cancelRun(this.activeUri);
        this.withdrawUndispatchedPlaceholders(this.activeUri);
      }
      this.activeUri = nextUri;
      this.schedule(doc);
    });
    if (subscription) {
      this.disposables.push(subscription);
    }

    const settingsSubscription = this.events.onDidChangeSettings((changedKeys) => {
      this.handleSettingsChanged(changedKeys);
    });
    if (settingsSubscription) {
      this.disposables.push(settingsSubscription);
    }

    const documentSubscription = this.events.onDidChangeDocument((doc, changedLines) => {
      this.handleDocumentChanged(doc, changedLines);
    });
    if (documentSubscription) {
      this.disposables.push(documentSubscription);
    }

    const closeSubscription = this.events.onDidCloseDocument((uri) => {
      this.handleDocumentClosed(uri);
    });
    if (closeSubscription) {
      this.disposables.push(closeSubscription);
    }

    const current = this.events.getActiveDocument();
    if (current) {
      this.activeUri = current.uri;
      this.schedule(current);
    }
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables = [];
    for (const handle of this.debounceTimers.values()) {
      this.ports.clearTimeout(handle);
    }
    this.debounceTimers.clear();
    this.cancelAllRuns();
  }

  /** Resolves once the running translation has finished. */
  async whenIdle(): Promise<void> {
    for (;;) {
      await this.pending;
      // 被取消的运行里还有在途的请求单元：它们跑完之后才算空闲。
      if (this.inFlightTasks.size === 0) { break; }
      await Promise.all([...this.inFlightTasks]);
    }
  }

  /**
   * Translates a single document and renders the result. Does nothing when the
   * automatic translation is switched off or the document is not eligible.
   */
  async translateDocument(doc: AutoTranslateDocument): Promise<void> {
    const settings = this.ports.getSettings();
    if (!settings.enabled) { return; }
    if (!isEligibleDocument(doc)) { return; }
    // 文档已经关闭：不再为它翻译。
    if (this.closedUris.has(doc.uri)) { return; }

    // 本次运行的新代号：同一个文档的旧运行立即失效（不再派发新的请求单元）。
    const { token, abort } = this.beginRun(doc.uri);
    const cancelled = this.registerCancelSignal(doc.uri, token);

    let units: AutoTranslateRequestUnit[];
    try {
      units = await this.extractor.extract(doc);
    } catch (err) {
      this.ports.log(`自动翻译失败（提取待翻译行 ${doc.uri}）：${errorMessage(err)}`);
      return;
    }
    // 提取期间文档被关掉了：不再为它翻译，也不把它记回来。
    if (this.closedUris.has(doc.uri)) {
      this.releaseCancelSignal(doc.uri, token);
      return;
    }
    const lines = units.flatMap((unit) => unit.lines);
    if (lines.length === 0) {
      // 没有待译行：仍然重建该文档的浮层状态并重渲染，把上一次的浮层与
      // 「翻译中占位」清掉 —— 否则注释被删光后旧译文会一直挂在编辑器上。
      this.overlayStates.set(doc.uri, new Map());
      this.documents.set(doc.uri, doc);
      this.render(doc);
      this.releaseCancelSignal(doc.uri, token);
      return;
    }

    // The queue is dispatched from top to bottom.
    const ordered = [...lines].sort((a, b) => a.line - b.line);

    // 派发时的行内容快照：在途结果应用前用它校验该行是否还是派发时的内容。
    const contentSnapshot = this.snapshotLineContents(doc, ordered);

    // 翻译缓存：命中的行直接显示译文（不经过翻译中占位），只有未命中的行入队。
    const state = new Map<number, AutoTranslateOverlay>();
    /** 命中翻译缓存的行：这些行不再送去翻译。 */
    const cached = new Set<number>();
    for (const line of ordered) {
      const hit = this.cache.get({ uri: doc.uri, line: line.line, content: line.text });
      if (hit !== undefined) {
        cached.add(line.line);
        state.set(line.line, {
          line: line.line,
          text: hit,
          kind: "translation",
        });
        continue;
      }
      state.set(line.line, {
        line: line.line,
        text: settings.translatingText,
        kind: "translating",
      });
    }
    this.overlayStates.set(doc.uri, state);
    this.documents.set(doc.uri, doc);
    this.render(doc);

    // 每个请求单元只送未命中缓存的行；整个单元都命中缓存就不发请求。
    const requestUnits: AutoTranslateRequestUnit[] = [];
    for (const unit of units) {
      const pending = unit.lines.filter((line) => !cached.has(line.line));
      if (pending.length === 0) { continue; }
      requestUnits.push({ index: unit.index, lines: pending });
    }
    // 还没派发出去的行：运行被取消时撤掉它们的占位（不会有译文来替换）。
    const undispatched = new Set(
      requestUnits.flatMap((unit) => unit.lines.map((line) => line.line))
    );
    this.undispatchedLines.set(doc.uri, undispatched);
    if (requestUnits.length === 0) { return; }

    await this.runQueue(doc, requestUnits, state, settings, {
      token,
      cancelled,
      abort,
      cacheEpoch: this.cacheEpoch,
      contentSnapshot,
      undispatched,
    });
  }

  /**
   * Runs the request unit queue.
   *
   * At most `settings.concurrency` request units are in flight at the same
   * time; two adjacent dispatches are at least `settings.requestIntervalMs`
   * milliseconds apart. Request units may come back out of order — each one
   * only replaces its own placeholders, the render port replaces the whole
   * set of the document every time.
   */
  private async runQueue(
    doc: AutoTranslateDocument,
    units: AutoTranslateRequestUnit[],
    state: Map<number, AutoTranslateOverlay>,
    settings: AutoTranslateSettings,
    run: RunContext
  ): Promise<void> {
    const concurrency = Math.max(1, Math.trunc(settings.concurrency) || 1);
    const intervalMs = Math.max(0, settings.requestIntervalMs);

    /** The request units that are currently in flight. */
    const inFlight = new Set<Promise<void>>();
    /** The index of the next request unit to dispatch. */
    let next = 0;
    /** Ollama is unreachable — the whole queue is aborted. */
    let aborted = false;

    /** Applies the outcome of one request unit to the overlay state. */
    const handleOutcome = (unit: AutoTranslateRequestUnit, outcome: RequestUnitOutcome): void => {
      if (outcome.status === "ok") {
        // 译文已经逐行贴上并重绘过了。
        return;
      }

      this.ports.log(
        `自动翻译失败（${doc.uri} 第 ${unit.index + 1} 个请求单元，共 ${unit.lines.length} 行）：${outcome.error}`
      );

      if (outcome.status === "aborted") {
        // Ollama is unreachable: abort the whole queue, every line that is
        // not translated becomes a failed placeholder.
        aborted = true;
        const remaining = units.slice(next);
        for (const rest of remaining) {
          this.markUnitFailed(rest, state, settings, outcome.error);
        }
        const pendingLines = remaining.reduce((sum, unit) => sum + unit.lines.length, 0);
        this.ports.log(
          `自动翻译中止（${doc.uri}）：Ollama 连接失败，剩余 ${pendingLines} 行未翻译`
        );
        // The render port replaces the whole set of the document, so every change
        // re-renders all overlays of the document.
        this.render(doc);
      }
    };

    /** Dispatches one request unit into a free concurrency slot. */
    const dispatch = (unit: AutoTranslateRequestUnit): void => {
      // 这一单元已经派发出去：它的行不再是「未派发行」。
      for (const line of unit.lines) {
        run.undispatched.delete(line.line);
      }
      const task = this.translateUnit(unit, doc, state, settings, run)
        .then((outcome) => { handleOutcome(unit, outcome); })
        .catch((err) => {
          this.ports.log(`自动翻译失败（${doc.uri}）：${errorMessage(err)}`);
        });
      inFlight.add(task);
      this.inFlightTasks.add(task);
      const forget = (): void => {
        inFlight.delete(task);
        this.inFlightTasks.delete(task);
      };
      task.then(forget, forget);
    };

    // The dispatch cadence: two adjacent dispatches are at least intervalMs
    // milliseconds apart. An interval of 0 does not wait at all.
    let cadence: Promise<void> = Promise.resolve();

    while (next < units.length) {
      // 取消：不再派发新的单元（已在途的单元不受影响）。
      if (!this.isRunActive(doc.uri, run.token)) { break; }

      // Wait until a concurrency slot is free.
      while (inFlight.size >= concurrency && !aborted) {
        await Promise.race([...inFlight, run.cancelled]);
        if (!this.isRunActive(doc.uri, run.token)) { break; }
      }
      if (aborted) { break; }
      if (!this.isRunActive(doc.uri, run.token)) { break; }

      // Wait until the interval since the last dispatch has passed.
      await Promise.race([cadence, run.cancelled]);
      if (aborted) { break; }
      if (!this.isRunActive(doc.uri, run.token)) { break; }

      const unit = units[next];
      next += 1;
      dispatch(unit);

      cadence = next < units.length && intervalMs > 0
        ? this.wait(intervalMs)
        : Promise.resolve();
    }

    // Wait for the request units that are still in flight. A cancelled run does
    // not wait: its in-flight units run on their own and write their result
    // into the translation cache.
    if (this.isRunActive(doc.uri, run.token)) {
      while (inFlight.size > 0) {
        await Promise.all([...inFlight]);
      }
    }

    // The cancel signal of this run is not needed anymore.
    this.releaseCancelSignal(doc.uri, run.token);
  }

  /**
   * Refreshes the placeholder texts of the already rendered overlays.
   *
   * The localized placeholder texts arrive asynchronously (they come from the
   * model itself, see ADR 0001). The caller calls this once they are in, so
   * the placeholders that are already on screen switch to the target
   * language without retranslating anything.
   */
  refreshOverlayTexts(): void {
    this.rerenderOverlays();
  }

  /**
   * Starts a new run for a document: the previous run of that document stops
   * dispatching new request units immediately.
   *
   * 每次运行有自己的中止信号：取消时在途的流会被中断。
   */
  private beginRun(uri: string): { token: number; abort: AbortController } {
    // 取消旧运行：新的运行会换掉整份浮层状态，旧占位不会悬着。
    this.cancelRun(uri);
    const token = this.runTokens.get(uri)!;
    const abort = new AbortController();
    this.runAborts.set(uri, abort);
    return { token, abort };
  }

  /**
   * Invalidates the current run of a document: it stops dispatching new
   * request units, but the request units already in flight keep running.
   *
   * 在途的流也会被中止：底层的 HTTP 请求被打断，迭代安静结束。
   */
  private cancelRun(uri: string): void {
    const token = (this.runTokens.get(uri) ?? 0) + 1;
    this.runTokens.set(uri, token);
    const abort = this.runAborts.get(uri);
    if (abort) {
      this.runAborts.delete(uri);
      abort.abort();
    }
    const signal = this.cancelSignals.get(uri);
    if (signal) {
      this.cancelSignals.delete(uri);
      signal.resolve();
    }
  }

  /** Cancels the run of every document that has one. */
  private cancelAllRuns(): void {
    for (const uri of [...this.runTokens.keys()]) {
      this.cancelRun(uri);
    }
  }

  /**
   * 撤掉某个文件还没派发出去的行上的「翻译中占位」。
   *
   * 运行被取消后，这些行不会再有译文 —— 占位不能一直悬着，
   * 否则用户看到的就是「永远翻译中」。已经在途的请求单元不受影响：
   * 它们回来时照常替换自己的占位。
   */
  private withdrawUndispatchedPlaceholders(uri: string): void {
    const undispatched = this.undispatchedLines.get(uri);
    if (!undispatched) { return; }
    const lines = [...undispatched];
    undispatched.clear();
    if (lines.length === 0) { return; }

    const state = this.overlayStates.get(uri);
    if (!state) { return; }
    let changed = false;
    for (const line of lines) {
      const overlay = state.get(line);
      if (overlay?.kind === "translating") {
        state.delete(line);
        changed = true;
      }
    }
    if (!changed) { return; }

    const doc = this.documents.get(uri);
    if (!doc) { return; }
    this.render(doc);
  }

  /** Whether the run with this token is still the current one of the document. */
  private isRunActive(uri: string, token: number): boolean {
    return this.runTokens.get(uri) === token;
  }

  /**
   * Releases the cancel signal of a run.
   *
   * The signal belongs to the run with this token — a newer run of the same
   * document has its own signal and is left alone.
   */
  private releaseCancelSignal(uri: string, token: number): void {
    const signal = this.cancelSignals.get(uri);
    if (signal && signal.token === token) {
      this.cancelSignals.delete(uri);
    }
  }

  /**
   * Registers the cancel signal of a run: resolving it wakes up a queue that
   * waits for a concurrency slot or for the request interval.
   */
  private registerCancelSignal(uri: string, token: number): Promise<void> {
    let resolve = (): void => { /* 立即被替换 */ };
    const promise = new Promise<void>((res) => { resolve = res; });
    this.cancelSignals.set(uri, { token, resolve });
    return promise;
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
   * Translates one request unit and applies its translations line by line.
   *
   * 每解析出一行译文就立刻：校验内容、处理与原文相同的情况、写翻译缓存、
   * 替换该行的行内浮层，并重绘一次 —— 用户看到的是译文一行一行出现，
   * 而不是整个请求单元的结果一次性贴上去。
   *
   * 迭代正常结束但没收到的行标成「翻译失败」；迭代抛错时，剩下没收到的行
   * 同样标成「翻译失败」（已经收到的行保留 —— 这是流式的自然结果）。
   */
  private async translateUnit(
    unit: AutoTranslateRequestUnit,
    doc: AutoTranslateDocument,
    state: Map<number, AutoTranslateOverlay>,
    settings: AutoTranslateSettings,
    run: RunContext
  ): Promise<RequestUnitOutcome> {
    /** 这一单元每一行的原文：用来判断译文是不是与原文相同。 */
    const originals = new Map(unit.lines.map((line) => [line.line, line.text]));
    /** 已经收到译文的行。 */
    const received = new Set<number>();

    try {
      const iterator = this.ports.translate(
        unit.lines.map((line) => ({ line: line.line, text: line.text })),
        run.abort.signal
      );

      for await (const translation of iterator) {
        const original = originals.get(translation.line);
        if (original === undefined) {
          // The model answered with a line that does not belong to this unit.
          continue;
        }
        received.add(translation.line);

        // 取消之后到达的译文不再贴到编辑器上：中止的流停止渲染。
        // 它仍然写进翻译缓存（键是派发时的内容）—— 撤销编辑后还能复用；
        // 翻译条件变了就由 cacheEpoch 挡住，不写进刚清空的缓存。
        const cancelled = run.abort.signal.aborted;
        this.applyTranslation(
          doc,
          translation,
          original,
          state,
          run.contentSnapshot,
          { show: !cancelled, cacheEpoch: run.cacheEpoch }
        );
        if (!cancelled) {
          // 每处理一行就重绘一次：译文是一行一行出现的。
          // 取消之后不再重绘：编辑器上保持中止前的样子。
          this.render(doc);
        }
      }
    } catch (err) {
      if (run.abort.signal.aborted) {
        // 取消不是失败：已经收到的译文保留，没收到的行不标「翻译失败」。
        return { status: "ok" };
      }
      const error = errorMessage(err);
      this.markMissingFailed(unit, state, settings, received, error);
      this.render(doc);
      if (err instanceof OllamaConnectionError) {
        return { status: "aborted", error };
      }
      return { status: "failed", error };
    }

    if (run.abort.signal.aborted) {
      // 取消不是失败：迭代是被中止打断的，不是「没译出来」。
      return { status: "ok" };
    }

    if (received.size === 0) {
      // The answer could not be parsed — the request unit failed, the queue goes on.
      const error = "响应中没有解析出任何译文";
      this.markUnitFailed(unit, state, settings, error);
      this.render(doc);
      return { status: "failed", error };
    }

    // 这一单元里没收到译文的行不能一直停在「翻译中占位」上：它们变成失败占位。
    const missing = unit.lines.filter((line) => !received.has(line.line));
    if (missing.length > 0) {
      this.markMissingFailed(unit, state, settings, received, "响应中没有该行的译文");
      this.render(doc);
    }
    return { status: "ok" };
  }

  /**
   * 应用一行译文：校验内容、处理与原文相同的情况、写翻译缓存、换行内浮层。
   *
   * `show` 为假时只写翻译缓存、不换行内浮层 —— 取消之后到达的译文
   * 不再贴到编辑器上，但翻译本身没有白做（键是派发时的内容，
   * 撤销编辑之后还能复用）。
   */
  private applyTranslation(
    doc: AutoTranslateDocument,
    translation: LineTranslation,
    original: string,
    state: Map<number, AutoTranslateOverlay>,
    contentSnapshot: Map<number, string>,
    options: { show: boolean; cacheEpoch: number }
  ): void {
    // A translation identical to the source adds nothing to the line.
    if (isSameAsSource(translation.text, original)) {
      if (options.show) {
        state.delete(translation.line);
      }
      // 无需翻译的行不进翻译缓存。
      return;
    }

    // 译文写回翻译缓存：下次遇到同样的内容直接复用。
    // 键用的是派发时的内容，内容变了的行之后不会误命中（撤销编辑仍能复用）。
    // 翻译条件变了（模型、endpoint 或提示词）就不再写：这一条是按旧配置算出来的。
    if (options.cacheEpoch === this.cacheEpoch) {
      this.cache.set(
        { uri: doc.uri, line: translation.line, content: original },
        translation.text
      );
    }

    if (!options.show) {
      return;
    }

    // 内容校验：这一行在派发之后被改过 → 丢弃这次译文，不贴到已改的行上。
    if (!this.lineContentUnchanged(doc, translation.line, contentSnapshot)) {
      return;
    }

    state.set(translation.line, {
      line: translation.line,
      text: translation.text,
      kind: "translation",
    });
  }

  /**
   * 把请求单元里还没收到译文的行标成「翻译失败」。
   */
  private markMissingFailed(
    unit: AutoTranslateRequestUnit,
    state: Map<number, AutoTranslateOverlay>,
    settings: AutoTranslateSettings,
    received: Set<number>,
    error: string
  ): void {
    for (const line of unit.lines) {
      if (received.has(line.line)) { continue; }
      state.set(line.line, {
        line: line.line,
        text: settings.failedText,
        kind: "error",
        error,
      });
    }
  }

  /**
   * 记录每一条注释行当前的源码行内容 —— 在途结果应用前用它校验这一行
   * 是否还是派发时的内容。
   */
  private snapshotLineContents(
    doc: AutoTranslateDocument,
    lines: AutoTranslateLine[]
  ): Map<number, string> {
    const snapshot = new Map<number, string>();
    for (const line of lines) {
      const text = this.currentLineText(doc, line.line);
      if (text !== undefined) { snapshot.set(line.line, text); }
    }
    return snapshot;
  }

  /** 读取某一行当前的源码行内容；行不存在时是 undefined。 */
  private currentLineText(doc: AutoTranslateDocument, line: number): string | undefined {
    try {
      return doc.lineAt(line).text;
    } catch {
      return undefined;
    }
  }

  /** 这一行在派发之后是否还是派发时的内容。 */
  private lineContentUnchanged(
    doc: AutoTranslateDocument,
    line: number,
    contentSnapshot: Map<number, string>
  ): boolean {
    const dispatched = contentSnapshot.get(line);
    if (dispatched === undefined) { return false; }
    const current = this.currentLineText(doc, line);
    return current !== undefined && current === dispatched;
  }

  /** Turns every line of a request unit into a failed placeholder. */
  private markUnitFailed(
    unit: AutoTranslateRequestUnit,
    state: Map<number, AutoTranslateOverlay>,
    settings: AutoTranslateSettings,
    error: string
  ): void {
    for (const line of unit.lines) {
      state.set(line.line, {
        line: line.line,
        text: settings.failedText,
        kind: "error",
        error,
      });
    }
  }

  /**
   * Reacts to an edit of a document.
   *
   * The affected lines switch to the 翻译中占位 right away: the old
   * translation belongs to the text before the edit and must not be shown
   * any more. The request units of the file that are not dispatched yet are
   * cancelled, and the document is translated again once the user stops
   * typing for EDIT_DEBOUNCE_MS milliseconds.
   */
  private handleDocumentChanged(
    doc: AutoTranslateDocument,
    changedLines: readonly number[]
  ): void {
    // 文档重新打开了（能编辑就说明它没关着）。
    this.closedUris.delete(doc.uri);

    const settings = this.ports.getSettings();
    if (!settings.enabled) { return; }
    if (!isEligibleDocument(doc)) { return; }

    // 编辑：该文件未派发的请求单元不再派发（已在途的单元不打断，跑完仍写翻译缓存）。
    // 占位先留着：防抖之后马上重译，新的运行会换掉它们。
    this.cancelRun(doc.uri);

    // 受影响的行立刻换成翻译中占位（不显示过时译文）。
    const state = this.overlayStates.get(doc.uri);
    if (state) {
      this.documents.set(doc.uri, doc);
      let touched = false;
      for (const line of changedLines) {
        if (!state.has(line)) { continue; }
        state.set(line, {
          line,
          text: settings.translatingText,
          kind: "translating",
        });
        touched = true;
      }
      if (touched) {
        this.render(doc);
      }
    }

    // 防抖：每次编辑都重置计时器，停顿之后重新提取并重译。
    this.scheduleDebounced(doc);
  }

  /**
   * Schedules the retranslation of an edited document.
   *
   * Every edit resets the timer: the document is translated again only after
   * the user stopped typing for EDIT_DEBOUNCE_MS milliseconds.
   */
  private scheduleDebounced(doc: AutoTranslateDocument): void {
    if (this.debounceTimers.has(doc.uri)) {
      this.ports.clearTimeout(this.debounceTimers.get(doc.uri));
    }
    const handle = this.ports.setTimeout(() => {
      this.debounceTimers.delete(doc.uri);
      this.schedule(doc);
    }, EDIT_DEBOUNCE_MS);
    this.debounceTimers.set(doc.uri, handle);
  }

  /**
   * Reacts to a document being closed.
   *
   * The controller drops everything it holds for that document: the document
   * view, the inline overlays' state and the not-yet-dispatched lines. A
   * pending debounced retranslation is dropped as well — otherwise it would
   * pull the closed document back in.
   *
   * The inline overlays themselves are cleared by the overlay manager, which
   * keeps its own state for the same document — each side cleans up its own.
   */
  private handleDocumentClosed(uri: string): void {
    // 记住它：重新打开之前不再为它翻译。
    this.closedUris.add(uri);
    // 标记只保留最近的若干个：长会话里不至于无界增长。
    while (this.closedUris.size > CLOSED_DOCUMENT_MARKER_LIMIT) {
      const oldest = this.closedUris.values().next().value;
      if (oldest === undefined) { break; }
      this.closedUris.delete(oldest);
    }

    // 挂起的防抖重译作废。
    const timer = this.debounceTimers.get(uri);
    if (timer !== undefined) {
      this.ports.clearTimeout(timer);
      this.debounceTimers.delete(uri);
    }

    // 取消该文件正在进行的运行（整个文档都被丢掉，不用单独撤占位）。
    this.cancelRun(uri);

    // 清掉控制器为它保留的一切。
    this.documents.delete(uri);
    this.forgetDocument(uri);
  }

  /**
   * Reacts to a configuration change.
   *
   * - `autoTranslate` off: the auto overlays are cleared right away and the
   *   queues are cancelled.
   * - `autoTranslate` on: the active document is translated once.
   * - `overlayAnchor` / `overlayColor`: nothing to do here — the appearance
   *   of the inline overlays is the OverlayManager's business, it re-renders
   *   them itself. No request is sent either way.
   * - `ollamaModel` / `ollamaEndpoint` / `translationPrompt`: the translation
   *   cache is invalidated, the old translations no longer apply and the runs
   *   still in flight are cancelled.
   */
  private handleSettingsChanged(changedKeys: readonly string[]): void {
    const keys = new Set(changedKeys);
    const settings = this.ports.getSettings();

    if (
      SETTINGS_TOGGLING_TRANSLATION.some((key) => keys.has(key)) &&
      !settings.enabled
    ) {
      // 关闭自动翻译：立即清除自动翻译的行内浮层并取消队列
      // （浮层整体清掉，占位不会悬着）。
      this.cancelAllRuns();
      this.clearOverlays({ forgetDocuments: true });
    }

    if (SETTINGS_INVALIDATING_TRANSLATIONS.some((key) => keys.has(key))) {
      // 翻译条件变了：翻译缓存整体失效。
      this.cache.clear();
      // 缓存的世代加一：在途的译文是按旧配置算出来的，不能再写进刚清空的缓存。
      this.cacheEpoch += 1;
      // 在途的流也中止掉：它们跑完也是白跑（旧配置的译文已经过时）。
      this.cancelAllRuns();
      // 已渲染的译文是按旧配置翻译的，对新配置已经过时 —— 撤掉它们。
      // 不为此自动发起新请求：用户下一次编辑或切换标签页时自然会重译。
      this.clearOverlays({ forgetDocuments: false });
    }

    if (SETTINGS_TOGGLING_TRANSLATION.some((key) => keys.has(key)) && settings.enabled) {
      // 打开自动翻译：对当前活动文档跑一次自动翻译。
      const doc = this.events.getActiveDocument();
      if (doc) {
        this.schedule(doc);
      }
    }
  }

  /**
   * 清掉某个文档的浮层状态与未派发行的记录。
   *
   * 文档视图本身要不要一起忘掉，由调用方决定（关闭自动翻译时忘掉，
   * 翻译条件变了时留着）。
   */
  private forgetDocument(uri: string): void {
    this.overlayStates.delete(uri);
    this.undispatchedLines.delete(uri);
  }

  /**
   * 清掉已渲染的行内浮层。
   *
   * `forgetDocuments` 为真时连文档视图一起忘掉（关闭自动翻译时），
   * 否则只撤掉浮层、文档还在（翻译条件变了时：旧译文对新配置已经过时，
   * 但文档本身仍然开着）。
   */
  private clearOverlays(options: { forgetDocuments: boolean }): void {
    for (const [uri, doc] of [...this.documents]) {
      this.ports.clearOverlays(doc);
      this.forgetDocument(uri);
    }
    if (options.forgetDocuments) {
      this.documents.clear();
    }
  }

  /** Renders the existing overlay states again (new look, no new request). */
  private rerenderOverlays(): void {
    for (const doc of this.documents.values()) {
      this.render(doc);
    }
  }

  /** Renders the whole overlay set of a document (replace-all semantics). */
  private render(doc: AutoTranslateDocument): void {
    const state = this.overlayStates.get(doc.uri);
    const overlays = [...(state?.values() ?? [])]
      .sort((a, b) => a.line - b.line)
      .map((overlay) => this.withCurrentPlaceholderText(overlay));
    this.ports.renderOverlays(doc, overlays);
  }

  /**
   * Replaces the placeholder text of an overlay with the current one.
   *
   * The placeholder texts are localized by the model itself and arrive
   * asynchronously (ADR 0001), so they are resolved when the overlay is
   * rendered — never frozen at the start of the translation.
   */
  private withCurrentPlaceholderText(overlay: AutoTranslateOverlay): AutoTranslateOverlay {
    if (overlay.kind === "translating") {
      return { ...overlay, text: this.ports.getSettings().translatingText };
    }
    if (overlay.kind === "error") {
      return { ...overlay, text: this.ports.getSettings().failedText };
    }
    return overlay;
  }
}
