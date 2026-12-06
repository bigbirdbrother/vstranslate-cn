/**
 * 翻译缓存 —— 会话级内存缓存。
 *
 * 缓存键是「文件 URI + 行号 + 该行内容的哈希」：内容变了就自动不命中，
 * 因此编辑之后没有变化的行还能复用旧译文。
 *
 * 缓存只存在于内存里：不写磁盘、不跨 VSCode 重启保留（新建一个实例就是
 * 一个全新的空缓存）。
 *
 * 本模块不得 import vscode —— 它被控制器与测试共用。
 */

import type { TranslationCache } from "./ports";

/**
 * 逐行内容的哈希（FNV-1a 32 位）。
 *
 * 纯函数、无依赖，便于单测：相同内容永远得到相同哈希，不同内容几乎总是
 * 得到不同哈希。
 */
export function hashLineContent(content: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < content.length; i += 1) {
    hash ^= content.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** 缓存键：文件 URI + 行号 + 该行内容的哈希。 */
export function translationCacheKey(uri: string, line: number, content: string): string {
  return `${uri}\n${line}\n${hashLineContent(content)}`;
}

/**
 * 翻译缓存的内存实现。
 *
 * 纯 `Map`，没有任何持久化：实例活着的时候条目就在，实例丢掉就没了。
 */
export class InMemoryTranslationCache implements TranslationCache {
  /** 已缓存的译文，按缓存键索引。 */
  private readonly entries = new Map<string, string>();

  /** 取回某一行在当前内容下的译文；未命中时是 undefined。 */
  get(uri: string, line: number, content: string): string | undefined {
    return this.entries.get(translationCacheKey(uri, line, content));
  }

  /** 记下某一行在当前内容下的译文。 */
  set(uri: string, line: number, content: string, translation: string): void {
    this.entries.set(translationCacheKey(uri, line, content), translation);
  }

  /** 整体失效：模型、endpoint 或提示词变了时调用。 */
  clear(): void {
    this.entries.clear();
  }
}
