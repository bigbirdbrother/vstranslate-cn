# 真机验证速查

自动翻译的很多行为只有在真实编辑器里才看得见。这份文档只写**已核实**的环境事实，
让下一次真机验证不用从几十次探索开始。

未核实的内容显式标注「未核实」——不要把猜测写进这里。

## 编辑器与日志

本机装了两个编辑器，日志目录各不相同：

| 编辑器 | 扩展宿主日志 |
|---|---|
| VS Code | `~/Library/Application Support/Code/logs/<时间戳>/window*/exthost/` |
| Trae CN | `~/Library/Application Support/Trae CN/logs/<时间戳>/window*/exthost/` |

最近一次会话的日志目录用 `ls -dt <编辑器>/logs/20* | head -1` 取。
注意**不能**用 `ls -t <编辑器>/logs | head -1`：Trae CN 的日志目录下还有一个
`aha_log` 条目，按时间排序时它会排在最前面，取到的不是会话目录。

扩展宿主自己的日志在 `exthost/exthost.log`；扩展的输出通道日志平铺在
`exthost/output_logging_<时间戳>/` 下，文件名形如 `<数字>-<频道名>.log`
（例如 `1-VSTranslate.log`）。VS Code 和 Trae CN 格式一致。

**扩展自己的日志走输出通道**，不在 exthost.log 里 —— 命令 `VSTranslate: Show Logs`
（`vstranslate.showLogs`）直接打开它。排查翻译问题先看这个通道。

## 已安装的扩展目录

| 编辑器 | 目录 |
|---|---|
| VS Code | `~/.vscode/extensions/` |
| Trae CN | `~/.trae-cn/extensions/`（核实于 2026-12-07） |

本机 `~/.vscode/extensions/` 下没有安装本扩展的记录（核实于 2026-12-07）——
真机验证走的是打包安装，见下。

## Ollama

- 端点：`http://localhost:11434`（默认值，见 `src/ollamaClient.ts` 的 `getOllamaConfig`）。
- 本机模型：**只有 `hy-mt3-1.8b:latest`**（核实于 2026-12-07）。
  扩展的默认模型是 `llama3`——本机没有这个模型，所以真机验证前要先改设置里的模型名，
  否则每个请求都会失败。
- 超时：`vstranslate.ollamaTimeout`，单位秒，默认 30；`-1` 表示不超时。

模型列表可以用 `ollama list` 核对，用扩展命令 `VSTranslate: Select Model` 切换。

## 流式响应的真机形态（核实于 2026-12-07）

对着本机 Ollama 发的 `stream: true` 请求，响应是**逐行 JSON**（NDJSON），每条记录
一个 `response` 字段，字段里是模型输出的一段（不一定是一整行）。

同一段提示词的两条链路，产出完全一致（都是 3 行干净译文）：

- 流式：32 条 NDJSON 记录、4304 字节，解析器逐行产出 3 行；
- 批量：一次性返回同样的内容，解析出同样的 3 行。

**这个模型会把整段回答用一对引号包起来**（`"1|…\n2|…"`），批量路径的「整段外层
引号剥离」就是为这种输出准备的 —— 真机输出与改动前的解析结果逐字一致。

验证方式：把 `src/streamingParser.ts` 与 `src/translationParser.ts`（两个都不依赖
vscode）编译出来，对着 `localhost:11434` 直接发请求。**没有**验证的部分：在真实
编辑器里跑扩展、看行内浮层逐行出现的观感 —— 那需要打包安装，见下。

## 打包与安装

```bash
npx vsce package --no-dependencies
```

产物是仓库根目录下的 `vstranslate-cn-<版本>.vsix`。安装：编辑器里
「扩展」面板 → 右上角菜单 → 「从 VSIX 安装」。

A/B 对比（旧版本 vs 新版本）时，两个 vsix 不要互相覆盖安装到同一个目录：
先装旧的、验证、再装新的、验证。旧版本的包不在磁盘上（仓库根目录的 vsix 已清理），
需要时从对应的 tag 或提交上重新打包。

## 触发错误占位而不动译文缓存

错误占位（`kind: "error"` 的行内浮层）由请求失败产生。**用超时触发，不要换模型** ——
换模型会清空翻译缓存（`SETTINGS_INVALIDATING_TRANSLATIONS` 包含模型、端点、提示词），
缓存一清就分不清「错误占位没出现」和「译文其实命中了缓存」。

> 换模型 / 端点 / 提示词除了清空翻译缓存，还会**中止在途的流**（模型、端点或提示词
> 变了，在途的译文就是按旧配置算出来的），并把已渲染的行内浮层整个撤掉 ——
> 包括「翻译中占位」。这一步不会自动重译，用户下一次编辑或切换标签页时才重译。

做法：把 `vstranslate.ollamaTimeout` 调成一个很小的值（比如 1 秒），让请求超时；
验证完调回去。

错误占位上的 hover 有一个「View logs」链接，指向输出通道。

## Trae CN 下扩展的实际行为

- 扩展正常加载并注册命令（核实于 2026-12-07），`VSTranslate: Show Logs`
  （`vstranslate.showLogs`）可用。
- 输出通道日志文件名格式与 VS Code 一致：`output_logging_<时间戳>/` 下
  `<数字>-VSTranslate.log`（见上）。
- 扩展已安装在 `~/.trae-cn/extensions/` 下（核实于 2026-12-07）。
  插件目录里的内容随安装/卸载变动，不要把目录清单当成稳定事实——
  要确认当前装的是哪个版本，直接 `ls ~/.trae-cn/extensions/ | grep vstranslate`。
