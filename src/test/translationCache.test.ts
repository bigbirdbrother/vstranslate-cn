import {
  hashLineContent,
  InMemoryTranslationCache,
  translationCacheKey,
} from "../autoTranslate/cache";

// ---------------------------------------------------------------------------
// 逐行内容哈希
// ---------------------------------------------------------------------------

describe("翻译缓存 — 逐行内容哈希", () => {
  test("相同内容得到相同哈希", () => {
    expect(hashLineContent("// 注释")).toBe(hashLineContent("// 注释"));
  });

  test("不同内容得到不同哈希", () => {
    expect(hashLineContent("// 注释")).not.toBe(hashLineContent("// 另一条注释"));
  });

  test("空内容也有稳定的哈希", () => {
    expect(hashLineContent("")).toBe(hashLineContent(""));
    expect(hashLineContent("")).not.toBe(hashLineContent(" "));
  });

  test("缓存键由 URI、行号与内容哈希共同决定", () => {
    const key = translationCacheKey({ uri: "file:///a.ts", line: 3, content: "// 注释" });
    expect(key).toBe(translationCacheKey({ uri: "file:///a.ts", line: 3, content: "// 注释" }));
    expect(key).not.toBe(translationCacheKey({ uri: "file:///b.ts", line: 3, content: "// 注释" }));
    expect(key).not.toBe(translationCacheKey({ uri: "file:///a.ts", line: 4, content: "// 注释" }));
    expect(key).not.toBe(
      translationCacheKey({ uri: "file:///a.ts", line: 3, content: "// 另一条注释" })
    );
  });
});

// ---------------------------------------------------------------------------
// 会话级内存缓存
// ---------------------------------------------------------------------------

describe("翻译缓存 — 会话级内存缓存", () => {
  test("写入后按同样的 URI、行号与内容取回译文", () => {
    const cache = new InMemoryTranslationCache();
    cache.set({ uri: "file:///a.ts", line: 3, content: "// 注释" }, "译文");

    expect(cache.get({ uri: "file:///a.ts", line: 3, content: "// 注释" })).toBe("译文");
  });

  test("未写入的行取不到译文", () => {
    const cache = new InMemoryTranslationCache();

    expect(cache.get({ uri: "file:///a.ts", line: 3, content: "// 注释" })).toBeUndefined();
  });

  test("行内容变化后不再命中旧译文", () => {
    const cache = new InMemoryTranslationCache();
    cache.set({ uri: "file:///a.ts", line: 3, content: "// 注释" }, "译文");

    expect(cache.get({ uri: "file:///a.ts", line: 3, content: "// 改过的注释" })).toBeUndefined();
  });

  test("不同文件之间不共享条目", () => {
    const cache = new InMemoryTranslationCache();
    cache.set({ uri: "file:///a.ts", line: 3, content: "// 注释" }, "译文");

    expect(cache.get({ uri: "file:///b.ts", line: 3, content: "// 注释" })).toBeUndefined();
  });

  test("同一文件的不同行不共享条目", () => {
    const cache = new InMemoryTranslationCache();
    cache.set({ uri: "file:///a.ts", line: 3, content: "// 注释" }, "译文");

    expect(cache.get({ uri: "file:///a.ts", line: 4, content: "// 注释" })).toBeUndefined();
  });

  test("clear 之后所有条目都失效", () => {
    const cache = new InMemoryTranslationCache();
    cache.set({ uri: "file:///a.ts", line: 3, content: "// 注释" }, "译文");

    cache.clear();

    expect(cache.get({ uri: "file:///a.ts", line: 3, content: "// 注释" })).toBeUndefined();
  });

  test("新建实例查不到旧实例的条目（不跨实例保留）", () => {
    const first = new InMemoryTranslationCache();
    first.set({ uri: "file:///a.ts", line: 3, content: "// 注释" }, "译文");

    const second = new InMemoryTranslationCache();

    expect(second.get({ uri: "file:///a.ts", line: 3, content: "// 注释" })).toBeUndefined();
  });
});
