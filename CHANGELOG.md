# Changelog

All notable changes to VSTranslate will be documented here.

---

## [0.7.0] — 2026-12-07

### 新增
- 自动翻译改为**流式**：模型每产出一行译文就立刻显示到对应的**行内浮层**上，不再等整块结果返回。译文按到达顺序出现，不强制从上到下
- 自动翻译的请求单元改为按注释语义切分：
  - 行注释与单行块注释每行一个请求
  - 多行块注释按空注释行 / 只有 `*` 没有内容的行切成连续段，一段超过 15 行时再按 15 行切
  - 相邻的两个独立注释块不会被合并
  - Markdown **全文翻译**仍保持每 30 行一个请求
- 流结束后仍对没有译文的行逐行补译，补出来的结果照样逐行显示；补译失败只写日志

### 变更
- 切换标签页、编辑、关闭文档、关闭自动翻译、修改模型 / 端点 / 提示词时，在途的流会被中止，已在途的译文不再贴到编辑器上
- 模型 / 端点 / 提示词变更时，除了清空**翻译缓存**，在途的旧配置译文也不再写进缓存
- 自动翻译的翻译端口改为异步迭代器并接收中止信号；手动翻译与占位文案本地化保持非流式

### 修复
- 整段响应被引号包裹时，最后一行的收引号不再被算进译文；中文引号（“…”）包裹时译文自带的引号不再丢失
- 号码前多一个引号（`"1|文本`）时不再丢掉整行
- 取消在途的流时，日志不再把 socket 中断记成「连接失败」

---

## [0.6.2] — 2026-12-06

### 修复
- 切换标签页取消某个文件的自动翻译后，尚未派发的行不再一直停在「翻译中占位」：占位被撤掉（已在途的请求照常返回结果并写入翻译缓存）
- 文档关闭后，自动翻译不再持有该文件的文档视图与浮层状态，挂起的重译也不会再把它带回来

### 变更
- 配置节名只在 `src/config.ts` 的 `CONFIG_SECTION` 一处定义
- 自动翻译的接线（端口、事件源、占位文案）抽到 `src/autoTranslate/wiring.ts`

---

## [0.6.1] — 2026-12-06

### 修复
- 占位文案本地化在只解析出一个 UI 词时整对回退写死的中文，不再出现「翻译中」配外文的混搭（部分小模型会把第一个词的编号原样写成字面量 `N`）

---

## [0.6.0] — 2026-12-06

### 新增
- **自动翻译**（opt-in，默认关闭）：文件成为活动编辑器时自动翻译文件内容，以**行内浮层**显示，无需选中、无需快捷键。开启方式：`vstranslate.autoTranslate`
  - 代码文件做**注释翻译**，Markdown 文件做**全文翻译**（跳过空行、YAML frontmatter、围栏代码块）
  - 等待译文时显示**翻译中占位**，失败显示错误占位（悬停可看错误摘要与日志链接），全程静默不弹窗
  - **翻译缓存**在会话内按「文件 + 逐行内容」复用译文，切换标签页不重复请求
  - 编辑停顿 1.5 秒后自动重译变化/新增的行，未变化的行复用缓存
- 新增 `vstranslate.autoTranslateConcurrency`（默认 1）：可配置并发数。吞吐收益取决于 Ollama 服务端并行能力，需要服务端 `OLLAMA_NUM_PARALLEL` ≥ 并发数才有提升，插件无法设置服务端环境变量
- 新增 `vstranslate.autoTranslateRequestInterval`（默认 0 毫秒）：可配置请求间隔，用于按需降压
- 「翻译中 / 翻译失败」占位文案由 Ollama 模型按其自身系统提示词本地化（见 ADR 0001），请求失败时回退中文

### 变更
- 行内浮层拆分为手动翻译与自动翻译两类：光标移动只清手动翻译的浮层，自动翻译的浮层保持显示
- 插件经 `onStartupFinished` 激活，未执行过命令也会注册监听器

---

## [0.5.4] — 2026-12-03

### 修复
- 修复跨行句子（如 JSDoc 多行注释）被模型合并成一行输出时，部分源行没有译文的问题：缺失行会自动单行重试补译，保证每行都有结果

---

## [0.5.3] — 2026-12-03

### 新增
- `vstranslate.overlayAnchor` 配置：`lineEnd`（默认，行尾显示）或 `lineStart`（行首显示，不会被 Git blame 等行尾标记挤到右侧）

---

## [0.5.2] — 2026-12-03

### 修复
- 修复模型用引号包裹整段输出（如 `"22|译文\n23|译文"`）时，首行编号解析失败、末行译文带多余引号的问题
- 请求固定 `temperature: 0`，避免同一段注释时而成功、时而失败的随机性

### 新增
- 新增 `VSTranslate: Show Logs` 命令与 `VSTranslate` 输出通道，记录每次请求的提示词、模型原始响应和解析结果，便于排查

---

## [0.5.1] — 2026-12-03

### 新增
- `vstranslate.translationPrompt` 配置项：翻译提示词外置到 settings.json，修改后即时生效，无需重新构建
- 提示词支持 `{{lines}}` 占位符，可自定义待翻译内容的插入位置

### 变更
- 内置提示词的目标语言改为简体中文
- 扩展标识改为 `bigbirdbrother.vstranslate-cn`，避免与原插件冲突

---

## [0.5.0] — 2026-05-15

### Added
- Dynamic comment syntax detection: extension now reads language configuration from any installed VS Code extension, so any language with a registered comment syntax works automatically
- Translate Selection (Raw) command — translates any highlighted text directly, bypassing comment detection, with overlay/insert/replace modes
- Example files for XML (Portuguese), SQL (Turkish), and TOML (Polish)

### Changed
- Context menu reorganized into Comments and Strings submenus for a cleaner right-click experience
- File and workspace translation commands are now separate menu items (Replace / Insert) instead of a QuickPick dialog
- Unrecognized file types (opened as plaintext) now show a helpful hint to install a language extension when no comments are found

---

## [0.4.0] — 2026-05-05

### Added
- Translate comments and strings from the Explorer context menu (right-click files/folders)
- String literal translation pipeline
- Expanded language and file extension support

### Fixed
- Files are now auto-saved after bulk translation, preventing unsaved tab buildup
- Timeout error message now includes a hint to adjust the timeout setting

---

## [0.3.3] — 2026-05-01

### Fixed
- Extension icon now correctly packaged in CI by enabling git LFS fetch during checkout

---

## [0.3.2] — 2026-04-30

### Fixed
- Extension icon now displays correctly on the VS Code Marketplace (converted from JPEG to PNG)

---

## [0.3.1] — 2026-04-30

### Added
- Extension icon for the VS Code Marketplace

---

## [0.3.0] — 2026-04-30

### Added
- Block comment support: single-line `/* */`, multi-line `/* ... */`, and HTML `<!-- -->` comments are now detected and translated
- Configurable request timeout (`vstranslate.ollamaTimeout`, default 30s; `-1` for no timeout)
- **Select Ollama Model** command: queries your Ollama instance and lets you pick from available models via a Quick Pick menu
- Cursor-line auto-detection: triggering a translation with no selection now translates the comment on the current line
- Right-click context menu entries for all three translation modes (overlay, replace, insert)
- Range expansion: if a selection partially overlaps a multi-line block comment, the range is automatically expanded to cover the entire block

### Changed
- Examples folder updated to cover multiple coding languages (C, JavaScript, Java, Go, TypeScript, Rust, CSS, Ruby) with all comment styles each language supports

---

## [0.2.0] — 2026-04-11

### Added
- **Replace Comments** mode: overwrites original comment text in place with the translation
- **Insert Comments** mode: inserts the translation before the original comment text
- **Translate File** command: translates all comments in the active file with a mode picker and Undo notification
- **Translate Workspace** command: translates all recognized source files in the workspace with a cancellable progress bar and Undo notification

---

## [0.1.0] — 2026-04-11

### Added
- Initial release
- Inline overlay translations displayed as decorations next to each non-English comment line
- Supports line comment styles: `//`, `#`, `--`, `%`, `;`
- English comments are automatically skipped
- Configurable Ollama endpoint, model, API key, and overlay color
- `Ctrl+Shift+T` / `Cmd+Shift+T` keybinding
