# Changelog

All notable changes to VSTranslate will be documented here.

---

## [0.5.4] — 2026-12-03

### 修复
- 修复跨行句子（如 JSDoc 多行注释）被模型合并成一行输出时，部分源行没有译文的问题：缺失行会自动单行重试补译，保证每行都有结果

---

## [0.5.3] — 2026-12-03

### 新增
- `vstranslate.overlayAnchor` 配置：`lineEnd`（默认，行尾显示）或 `lineStart`（行首显示，不会被 Git blame 等行尾装饰挤到右侧）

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
