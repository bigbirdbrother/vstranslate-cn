// Minimal vscode mock — only the APIs the unit tests actually touch.
// jest maps the "vscode" module to this file (see jest.config.js), so the
// runtime shape here must match what the real extension code calls.

export class Position {
  constructor(public readonly line: number, public readonly character: number) {}
}

export class Range {
  readonly start: Position;
  readonly end: Position;

  constructor(start: Position, end: Position);
  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number);
  constructor(a: Position | number, b: Position | number, c?: number, d?: number) {
    if (typeof a === "number") {
      this.start = new Position(a, b as number);
      this.end = new Position(c as number, d as number);
    } else {
      this.start = a;
      this.end = b as Position;
    }
  }
}

export enum DecorationRangeBehavior {
  OpenOpen = 0,
  ClosedClosed = 1,
  OpenClosed = 2,
  ClosedOpen = 3,
}

export class MarkdownString {
  value: string;
  isTrusted?: boolean | { enabledCommands: readonly string[] };
  supportHtml?: boolean;

  constructor(value = "") {
    this.value = value;
  }
}

export interface TextEditorDecorationType {
  readonly key: string;
  dispose(): void;
}

export interface ConfigurationChangeEvent {
  affectsConfiguration(section: string): boolean;
}

/** 文档关闭事件里的最小文档视图。 */
export interface ClosableDocument {
  uri: { toString(): string };
}

const configValues = new Map<string, unknown>();
const configurationListeners: ((e: ConfigurationChangeEvent) => void)[] = [];
const documentCloseListeners: ((doc: ClosableDocument) => void)[] = [];
const disposedDecorationTypes = new Set<string>();
let decorationCounter = 0;

export const workspace = {
  getConfiguration(section?: string) {
    return {
      get<T>(key: string, defaultValue?: T): T {
        const fullKey = section ? `${section}.${key}` : key;
        const value = configValues.get(fullKey);
        return (value === undefined ? defaultValue : value) as T;
      },
    };
  },

  onDidChangeConfiguration(listener: (e: ConfigurationChangeEvent) => void) {
    configurationListeners.push(listener);
    return {
      dispose() {
        const index = configurationListeners.indexOf(listener);
        if (index !== -1) { configurationListeners.splice(index, 1); }
      },
    };
  },

  onDidCloseTextDocument(listener: (doc: ClosableDocument) => void) {
    documentCloseListeners.push(listener);
    return {
      dispose() {
        const index = documentCloseListeners.indexOf(listener);
        if (index !== -1) { documentCloseListeners.splice(index, 1); }
      },
    };
  },
};

/** 输出通道：只记下日志行，测试可以断言。 */
export interface OutputChannel {
  append(value: string): void;
  appendLine(value: string): void;
  clear(): void;
  show(): void;
  hide(): void;
  dispose(): void;
}

const outputLines: string[] = [];

export const window = {
  createTextEditorDecorationType(_options?: unknown): TextEditorDecorationType {
    const key = `decoration-${++decorationCounter}`;
    return {
      key,
      dispose() {
        disposedDecorationTypes.add(key);
      },
    };
  },

  createOutputChannel(_name: string): OutputChannel {
    return {
      append: (value: string) => { outputLines.push(value); },
      appendLine: (value: string) => { outputLines.push(value); },
      clear: () => { outputLines.length = 0; },
      show: () => { /* 本票不涉及 */ },
      hide: () => { /* 本票不涉及 */ },
      dispose: () => { /* 本票不涉及 */ },
    };
  },
};

// ---------------------------------------------------------------------------
// Test helpers (not part of the real vscode API)
// ---------------------------------------------------------------------------

/** True once the decoration type was disposed — its decorations stop rendering. */
export function __isDecorationTypeDisposed(type: TextEditorDecorationType): boolean {
  return disposedDecorationTypes.has(type.key);
}

/** 记下来的输出通道日志行。 */
export function __outputLines(): string[] {
  return [...outputLines];
}

/** Sets a configuration value, e.g. `__setConfigValue("vstranslate.overlayColor", "#fff")`. */
export function __setConfigValue(key: string, value: unknown): void {
  configValues.set(key, value);
}

/** Fires the configuration-change listeners with the given affected sections. */
export function __fireConfigurationChange(affectedSections: string[]): void {
  const event: ConfigurationChangeEvent = {
    affectsConfiguration: (section: string) => affectedSections.includes(section),
  };
  for (const listener of [...configurationListeners]) {
    listener(event);
  }
}

/** Fires the document-close listeners for the given URI. */
export function __fireDocumentClose(uri: string): void {
  const doc: ClosableDocument = { uri: { toString: () => uri } };
  for (const listener of [...documentCloseListeners]) {
    listener(doc);
  }
}

/** Clears configuration values and listeners between tests. */
export function __resetMock(): void {
  configValues.clear();
  configurationListeners.length = 0;
  documentCloseListeners.length = 0;
  disposedDecorationTypes.clear();
  outputLines.length = 0;
}
