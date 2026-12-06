/**
 * Configuration section of the extension.
 *
 * The section name and the derivation of the configuration keys live here and
 * nowhere else: the full key (`vstranslate.xxx`) is what
 * `affectsConfiguration` expects, the relative name (`xxx`) is what `get` and
 * `update` expect — both are derived from the same constant so that no code
 * has to spell the section name out again.
 */

/** 配置节名。 */
export const CONFIG_SECTION = "vstranslate";

/**
 * 拼出完整配置键（`vstranslate.xxx`）。
 *
 * 用于 `affectsConfiguration` 与「配置键 → 响应方式」的映射表。
 */
export function fullSettingKey(relativeName: string): string {
  return `${CONFIG_SECTION}.${relativeName}`;
}

/**
 * 配置项的相对名 —— 配合 `getConfiguration(CONFIG_SECTION)` 读取。
 *
 * 完整键（`vstranslate.xxx`）用于 `affectsConfiguration`，相对名（`xxx`）
 * 用于 `get` / `update`；两者由同一处推导，避免各写各的字面量。
 */
export function relativeSettingName(fullKey: string): string {
  return fullKey.slice(CONFIG_SECTION.length + 1);
}
