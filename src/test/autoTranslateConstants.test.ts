import {
  AUTO_TRANSLATE_SETTING_KEYS,
  SETTING_AUTO_TRANSLATE,
  SETTING_AUTO_TRANSLATE_CONCURRENCY,
  SETTING_AUTO_TRANSLATE_REQUEST_INTERVAL,
  SETTING_OLLAMA_ENDPOINT,
  SETTING_OLLAMA_MODEL,
  SETTING_OVERLAY_ANCHOR,
  SETTING_OVERLAY_COLOR,
  SETTING_TRANSLATION_PROMPT,
} from "../autoTranslate/constants";
import { CONFIG_SECTION, fullSettingKey, relativeSettingName } from "../config";

/** 自动翻译用到的全部配置键。 */
const ALL_SETTING_KEYS = [
  SETTING_AUTO_TRANSLATE,
  SETTING_OVERLAY_ANCHOR,
  SETTING_OVERLAY_COLOR,
  SETTING_OLLAMA_MODEL,
  SETTING_OLLAMA_ENDPOINT,
  SETTING_TRANSLATION_PROMPT,
  SETTING_AUTO_TRANSLATE_CONCURRENCY,
  SETTING_AUTO_TRANSLATE_REQUEST_INTERVAL,
];

describe("自动翻译的配置键常量", () => {
  it("每个配置键都以配置节名开头", () => {
    for (const key of ALL_SETTING_KEYS) {
      expect(key.startsWith(`${CONFIG_SECTION}.`)).toBe(true);
    }
  });

  it("relativeSettingName 去掉配置节前缀，得到相对名", () => {
    expect(relativeSettingName(SETTING_OVERLAY_COLOR)).toBe("overlayColor");
    expect(relativeSettingName(SETTING_AUTO_TRANSLATE)).toBe("autoTranslate");
    expect(relativeSettingName(SETTING_AUTO_TRANSLATE_CONCURRENCY)).toBe("autoTranslateConcurrency");
  });

  it("fullSettingKey 用配置节名拼出完整键", () => {
    expect(fullSettingKey("overlayColor")).toBe(`${CONFIG_SECTION}.overlayColor`);
    expect(fullSettingKey("overlayColor")).toBe(SETTING_OVERLAY_COLOR);
  });

  it("配置键互不重复", () => {
    expect(new Set(ALL_SETTING_KEYS).size).toBe(ALL_SETTING_KEYS.length);
  });

  it("接线层监听的配置键都来自同一批常量", () => {
    for (const key of AUTO_TRANSLATE_SETTING_KEYS) {
      expect(ALL_SETTING_KEYS).toContain(key);
    }
  });
});
