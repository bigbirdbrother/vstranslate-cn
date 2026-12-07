# 真机验证速查

自动翻译的很多行为只有在真实编辑器里才看得见。这份文档只写**已核实**的环境事实，
让下一次真机验证不用从几十次探索开始。

未核实的内容显式标注「未核实」——不要把猜测写进这里。

## 编辑器与日志

本机装了三个编辑器，日志目录各不相同：

| 编辑器 | 扩展宿主日志 |
|---|---|
| VS Code | `~/Library/Application Support/Code/logs/<时间戳>/window*/exthost/` |
| Trae | `~/Library/Application Support/Trae/logs/<时间戳>/window*/exthost/` |
| Trae CN | `~/Library/Application Support/Trae CN/logs/<时间戳>/window*/exthost/` |

最近一次会话的日志目录用 `ls -dt <编辑器>/logs/20* | head -1` 取。
注意**不能**用 `ls -t <编辑器>/logs | head -1`：Trae CN 与 Trae 的日志目录下
还有一个 `aha_log` 条目，按时间排序时它会排在最前面，取到的不是会话目录。

扩展宿主自己的日志在 `exthost/exthost.log`；每个扩展的输出通道日志在
`exthost/output_logging_<时间戳>/` 下按扩展名分目录。

**扩展自己的日志走输出通道**，不在 exthost.log 里 —— 命令 `VSTranslate: Show Logs`
（`vstranslate.showLogs`）直接打开它。排查翻译问题先看这个通道。

## 已安装的扩展目录

| 编辑器 | 目录 |
|---|---|
| VS Code | `~/.vscode/extensions/` |
| Trae CN | 未核实（本机没有 `~/.trae/extensions`，Trae CN 的扩展目录未确认） |

本机 `~/.vscode/extensions/` 下没有安装本扩展的记录（核实于 2026-12-07）——
真机验证走的是打包安装，见下。

## Ollama

- 端点：`http://localhost:11434`（默认值，见 `src/ollamaClient.ts` 的 `getOllamaConfig`）。
- 本机模型：**只有 `hy-mt3-1.8b:latest`**（核实于 2026-12-07）。
  扩展的默认模型是 `llama3`——本机没有这个模型，所以真机验证前要先改设置里的模型名，
  否则每个请求都会失败。
- 超时：`vstranslate.ollamaTimeout`，单位秒，默认 30；`-1` 表示不超时。

模型列表可以用 `ollama list` 核对，用扩展命令 `VSTranslate: Select Model` 切换。

## 打包与安装

```bash
npx vsce package --no-dependencies
```

产物是仓库根目录下的 `vstranslate-cn-<版本>.vsix`。安装：编辑器里
「扩展」面板 → 右上角菜单 → 「从 VSIX 安装」。

A/B 对比（旧版本 vs 新版本）时，两个 vsix 不要互相覆盖安装到同一个目录：
先装旧的、验证、再装新的、验证。`git log` 里 PR #11、#12 之前打的包还在磁盘上，
可以直接拿来当旧版本。

## 触发错误占位而不动译文缓存

错误占位（`kind: "error"` 的行内浮层）由请求失败产生。**用超时触发，不要换模型** ——
换模型会清空翻译缓存（`SETTINGS_INVALIDATING_TRANSLATIONS` 包含模型、端点、提示词），
缓存一清就分不清「错误占位没出现」和「译文其实命中了缓存」。

做法：把 `vstranslate.ollamaTimeout` 调成一个很小的值（比如 1 秒），让请求超时；
验证完调回去。

错误占位上的 hover 有一个「View logs」链接，指向输出通道。

## 未核实

- Trae CN 的扩展安装目录（本机未确认）。
- Trae CN 下本扩展的输出通道日志文件名是否与 VS Code 一致。
- 在 Trae / Trae CN 里安装本扩展后的实际行为 —— 本轮真机验证是在 VS Code 里做的。
