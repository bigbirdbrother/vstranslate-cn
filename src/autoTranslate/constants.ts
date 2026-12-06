/**
 * Constants of the auto-translation pipeline.
 *
 * This module must not import vscode — the controller depends on it and has
 * to stay unit-testable without a vscode mock.
 *
 * The configuration section itself lives in `src/config.ts`; the keys below
 * are derived from it.
 */

import { fullSettingKey } from "../config";

/** Number of line entries translated in one request (one chunk). */
export const CHUNK_SIZE = 30;

/** Delay after the last edit before the document is translated again. */
export const EDIT_DEBOUNCE_MS = 1500;

/**
 * 已关闭文档的标记上限 —— 超过后丢掉最旧的标记。
 *
 * 标记用来挡住「文档关了之后又被排进队列」的重译。它只在排队中或运行中的
 * 翻译还没结束时才被查到，标记太多时丢掉最旧的那个就够了；上限取 200 是
 * 为了让长会话也不至于无界增长，同时远大于一个会话里真正会排队重译的文件数。
 */
export const CLOSED_DOCUMENT_MARKER_LIMIT = 200;

/** 配置键：自动翻译开关。 */
export const SETTING_AUTO_TRANSLATE = fullSettingKey("autoTranslate");
/** 配置键：行内浮层的锚点。 */
export const SETTING_OVERLAY_ANCHOR = fullSettingKey("overlayAnchor");
/** 配置键：行内浮层的颜色。 */
export const SETTING_OVERLAY_COLOR = fullSettingKey("overlayColor");
/** 配置键：Ollama 模型。 */
export const SETTING_OLLAMA_MODEL = fullSettingKey("ollamaModel");
/** 配置键：Ollama endpoint。 */
export const SETTING_OLLAMA_ENDPOINT = fullSettingKey("ollamaEndpoint");
/** 配置键：翻译提示词。 */
export const SETTING_TRANSLATION_PROMPT = fullSettingKey("translationPrompt");
/** 配置键：自动翻译的并发数。 */
export const SETTING_AUTO_TRANSLATE_CONCURRENCY = fullSettingKey("autoTranslateConcurrency");
/** 配置键：自动翻译的请求间隔。 */
export const SETTING_AUTO_TRANSLATE_REQUEST_INTERVAL = fullSettingKey("autoTranslateRequestInterval");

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
