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
