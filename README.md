# VSTranslate 中文版

基于本地 [Ollama](https://ollama.com/) 大模型的代码注释翻译扩展，在注释行尾以内联方式显示译文，数据不出本机。提示词完全外置，可自由修改目标语言和风格，**默认译为简体中文**。

> 本项目是 [samikool/vscode-translate-llm](https://github.com/samikool/vscode-translate-llm) 的非官方中文分支，遵循 MIT 许可。
> 相比上游，主要改动：新增 `vstranslate.translationPrompt` 配置项，把硬编码的英文提示词改为可在 `settings.json` 中编辑，修改后即时生效，无需重新构建；扩展标识改为独立 ID，避免与原插件冲突。
> 原插件只支持译为英文。

---

## 功能

- 把注释翻译成中文（或任意语言），以行内浮层形式显示在原文右侧，不修改文件
- 支持 `//`、`#`、`--`、`%`、`;`、`/* */`、`<!-- -->` 等常见注释风格
- 支持整行注释、代码行尾注释、多行块注释
- 自动跳过已是目标语言的行，只显示真正翻译过的内容（译文与原文相同即丢弃）
- 支持选区、当前行、整个文件、整个工作区翻译
- **自动翻译**（默认关闭）：文件成为活动编辑器时自动翻译并以行内浮层显示，无需选中、无需快捷键；编辑停顿后自动重译变化的部分，会话内按内容复用译文。代码文件做注释翻译，Markdown 文件做全文翻译
- 支持翻译字符串字面量（`vstranslate.strings` 菜单）
- 所有请求只发往本地 Ollama，无云端调用

---

## 环境要求

- 已安装并启动 [Ollama](https://ollama.com/)，且至少拉取了一个模型
- 编辑器为 VS Code 1.85.0 及以上（Trae、Cursor 等 VS Code 系编辑器同样可用）

```bash
ollama pull qwen2.5:7b-instruct
# 或使用专门的翻译模型
ollama pull hy-mt3-1.8b
```

翻译任务建议使用 instruct 系列模型；不建议用推理模型（如 deepseek-r1），它们容易把思考过程一并输出，破坏 `N|译文` 格式。

---

## 安装

**方式一：下载 VSIX（推荐）**

1. 从 [Releases](https://github.com/bigbirdbrother/vstranslate-cn/releases) 下载最新的 `.vsix`
2. 打开编辑器，进入扩展面板（`Ctrl+Shift+X`）
3. 点击右上角 `...` → **Install from VSIX...**，选择下载的文件

**方式二：从源码构建**

```bash
git clone https://github.com/bigbirdbrother/vstranslate-cn.git
cd vstranslate-cn
npm install
npm run compile
npx @vscode/vsce package
```

生成的 `.vsix` 用上面的方式安装即可。

---

## 配置

在 `settings.json` 中配置（`Cmd/Ctrl+Shift+P` → **Preferences: Open User Settings (JSON)**）：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `vstranslate.ollamaEndpoint` | `http://127.0.0.1:11434` | Ollama API 地址 |
| `vstranslate.ollamaModel` | `gpt-oss:20b` | 使用的模型名，建议改成你本地已有的模型 |
| `vstranslate.ollamaApiKey` | 空 | 如果 Ollama 需要鉴权则填写 |
| `vstranslate.ollamaTimeout` | `30` | 请求超时（秒），`-1` 表示不超时 |
| `vstranslate.overlayColor` | `#4EC9B0` | 内联译文的颜色（十六进制） |
| `vstranslate.overlayAnchor` | `lineEnd` | 译文显示位置：`lineEnd` 行尾；`lineStart` 行首（不会被 Git blame 等行尾标记挤到右侧） |
| `vstranslate.autoTranslate` | `false` | 自动翻译：文件成为活动编辑器时自动翻译注释（Markdown 走全文翻译），并以行内浮层显示（仅 `file` scheme，跳过 `plaintext`；失败只写输出通道，不弹窗） |
| `vstranslate.autoTranslateConcurrency` | `1` | 自动翻译同时在途的请求数。吞吐收益取决于 Ollama 服务端的并行能力：服务端环境变量 `OLLAMA_NUM_PARALLEL` 必须不小于这个并发数才有收益；扩展无法设置服务端环境变量，需要自己在 Ollama 服务端配置 |
| `vstranslate.autoTranslateRequestInterval` | `0` | 自动翻译相邻两次派发请求之间的间隔（毫秒）。`0` 表示不额外等待 |
| `vstranslate.translationPrompt` | 空（使用内置中文提示词） | 自定义提示词，留空则使用内置的“译为简体中文”提示词 |

想快速切换模型：`Cmd/Ctrl+Shift+P` → **VSTranslate: Select Ollama Model**，会从本地 Ollama 读取已安装模型列表。

---

## 自定义提示词与目标语言

默认提示词已是简体中文，一般无需配置。想要调整措辞、术语风格或改用其他语言时，在 `settings.json` 中设置 `vstranslate.translationPrompt` 即可，下面是等价的模板：

```json
{
  "vstranslate.ollamaModel": "qwen2.5:7b-instruct",
  "vstranslate.ollamaTimeout": 120,
  "vstranslate.translationPrompt": "You are a translation assistant. You will be given a list of lines, one per line, each prefixed with a number and a pipe character (e.g. \"1|some text\").\nTranslate each line into Simplified Chinese. Output ONLY the translated lines in the exact same format: \"N|translated text\".\nDo not add extra lines, explanations, or blank lines. If a line is already in Chinese, return it unchanged.\n\nLines to translate:\n"
}
```

规则说明：

- 待翻译内容以 `编号|原文` 的形式逐行拼接。默认拼在提示词末尾。
- 如果提示词里包含 `{{lines}}`，则用它出现的位置替换整段待翻译内容，方便你完全控制模板。
- 配置在每次翻译时实时读取，改完立即生效，不需要重启编辑器或重新打包。
- 输出必须保持 `N|译文` 格式，否则解析会失败（这是该扩展的工作方式）。

使用注意事项：

- 提示词里要保留“已是目标语言则原样返回”的要求，因为插件依靠“译文 == 原文”来过滤不需要显示的行。
- 更换目标语言时，把 `Simplified Chinese` 换成 `Japanese`、`English` 等即可。

---

## 使用

1. 把光标放在注释行，或选中包含注释的代码块

   ![选中文本](images/select-text.jpg)

2. 按 `Ctrl+Shift+T`（macOS：`Cmd+Shift+T`），或右键选择：

   - **Translate Comments (Overlay)** —— 以内联浮层显示译文，不修改文件
   - **Replace Comments with Translation** —— 用译文覆盖原注释
   - **Insert Translated Comments** —— 在原注释前插入译文

   ![右键菜单](images/translate.jpg)

3. 译文会以斜体显示在注释行尾

   ![内联译文](images/translated.jpg)

4. 移动光标或改变选区会自动清除浮层；手动清除：`Cmd/Ctrl+Shift+P` → **VSTranslate: Clear Translation Overlay**

**整个文件 / 整个工作区翻译**：`Cmd/Ctrl+Shift+P` → **VSTranslate: Translate File** / **VSTranslate: Translate Workspace**，完成后会提供撤销入口。

---

## 工作原理

1. 扫描选中行，提取注释内容（整行、行尾、块注释）
2. 选区只覆盖块注释的一部分时，自动扩展到完整块
3. 只把注释文本发给 Ollama，代码行完全忽略
4. 提示词要求模型对已是目标语言的行原样返回
5. 返回内容与原文相同的行被丢弃，只对真正发生翻译的行显示浮层

浮层通过 `TextEditorDecorationType` 渲染，相当于 GitLens 的 blame 注解，不会写入文件。

---

## 常见问题

**想看到具体发生了什么？**
在命令面板运行 **VSTranslate: Show Logs**，输出面板的 `VSTranslate` 频道会记录每次请求的模型、完整提示词、模型原始返回和解析结果，失败时直接看这里。

**译文没显示？**
- 检查 `ollama serve` 是否在运行，`curl http://127.0.0.1:11434/api/tags` 能否返回模型列表。
- 检查模型名是否拼写正确，建议先用 **VSTranslate: Select Ollama Model** 选一次。
- 如果注释本来就是中文，会被判定为“无需翻译”而不显示，这是预期行为。

**模型输出格式不对（没有 `N|` 前缀）？**
换用指令跟随能力更好的模型（qwen2.5、llama3.2、hy-mt3 等），或避免使用推理模型。提示词里务必保留输出格式要求。

**某几行没有译文？**
跨行句子（比如 JSDoc 多行注释）有时会被模型合并成一行输出。0.5.4 起会自动对缺失的行逐行补译，日志里会记录 `Missing translations ... retrying individually`。

**请求超时？**
调大 `vstranslate.ollamaTimeout`，首次加载模型或翻译整个文件时尤其需要。也可以在 Ollama 侧设置 `OLLAMA_KEEP_ALIVE` 让模型常驻内存。

---

## 开发

```bash
npm install
npm run compile   # TypeScript 编译
npm test          # Jest 单元测试
npx @vscode/vsce package
```

调试：在 VS Code 中打开项目，按 `F5` 启动扩展开发宿主。

---

## 许可与致谢

- 本项目基于 [samikool/vscode-translate-llm](https://github.com/samikool/vscode-translate-llm)，遵循 [MIT License](LICENSE.txt)。
- 原始版权归 samikool 所有；本分支在原许可基础上增加了提示词外置等改动，同样以 MIT 协议开源。
- 扩展图标沿用上游仓库资源（MIT 覆盖范围内），仅用于个人分支分发，不代表原作者官方发布。
- 本项目为非官方分支，与原作者无隶属关系；如原作者认为命名或展示方式不妥，可联系调整。
