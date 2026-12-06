/**
 * Constants of the auto-translation pipeline.
 *
 * This module must not import vscode — the controller depends on it and has
 * to stay unit-testable without a vscode mock.
 */

/** Number of line entries translated in one request (one chunk). */
export const CHUNK_SIZE = 30;

/** Delay after the last edit before the document is translated again. */
export const EDIT_DEBOUNCE_MS = 1500;

/** 配置节名。 */
export const CONFIG_SECTION = "vstranslate";

/**
 * 配置项的相对名 —— 配合 `getConfiguration(CONFIG_SECTION)` 读取。
 *
 * 完整键（`vstranslate.xxx`）用于 `affectsConfiguration`，相对名（`xxx`）
 * 用于 `get` / `update`；两者由同一处推导，避免各写各的字面量。
 */
export function settingName(fullKey: string): string {
  return fullKey.slice(CONFIG_SECTION.length + 1);
}

/** 配置键：自动翻译开关。 */
export const SETTING_AUTO_TRANSLATE = "vstranslate.autoTranslate";
/** 配置键：行内浮层的锚点。 */
export const SETTING_OVERLAY_ANCHOR = "vstranslate.overlayAnchor";
/** 配置键：行内浮层的颜色。 */
export const SETTING_OVERLAY_COLOR = "vstranslate.overlayColor";
/** 配置键：Ollama 模型。 */
export const SETTING_OLLAMA_MODEL = "vstranslate.ollamaModel";
/** 配置键：Ollama endpoint。 */
export const SETTING_OLLAMA_ENDPOINT = "vstranslate.ollamaEndpoint";
/** 配置键：翻译提示词。 */
export const SETTING_TRANSLATION_PROMPT = "vstranslate.translationPrompt";
/** 配置键：自动翻译的并发数。 */
export const SETTING_AUTO_TRANSLATE_CONCURRENCY = "vstranslate.autoTranslateConcurrency";
/** 配置键：自动翻译的请求间隔。 */
export const SETTING_AUTO_TRANSLATE_REQUEST_INTERVAL = "vstranslate.autoTranslateRequestInterval";

/**
 * 自动翻译关心的配置键 —— 接线层用它逐项判断哪些配置变了，
 * 控制器按 key 分类响应。
 */
export const AUTO_TRANSLATE_SETTING_KEYS: readonly string[] = [
  SETTING_AUTO_TRANSLATE,
  SETTING_OVERLAY_ANCHOR,
  SETTING_OVERLAY_COLOR,
  SETTING_OLLAMA_MODEL,
  SETTING_OLLAMA_ENDPOINT,
  SETTING_TRANSLATION_PROMPT,
];

/**
 * 配置键 → 控制器的响应方式。
 *
 * 加一个自动翻译相关的配置时，响应方式在这里声明一次，
 * 控制器不再逐个 `keys.has(...)` 地判断。
 */

/** 这些配置变了就是自动翻译的开/关。 */
export const SETTINGS_TOGGLING_TRANSLATION: readonly string[] = [
  SETTING_AUTO_TRANSLATE,
];

/**
 * 这些配置变了就让翻译缓存整体失效、并撤掉已渲染的译文
 * （它们对旧配置已经过时）。
 */
export const SETTINGS_INVALIDATING_TRANSLATIONS: readonly string[] = [
  SETTING_OLLAMA_MODEL,
  SETTING_OLLAMA_ENDPOINT,
  SETTING_TRANSLATION_PROMPT,
];

/** 这些配置变了只影响行内浮层的外观（由 OverlayManager 负责重绘）。 */
export const SETTINGS_CHANGING_APPEARANCE: readonly string[] = [
  SETTING_OVERLAY_ANCHOR,
  SETTING_OVERLAY_COLOR,
];
