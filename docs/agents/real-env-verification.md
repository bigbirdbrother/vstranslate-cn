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
  新装扩展时生效的默认模型是 `gpt-oss:20b`（`package.json` 里 `vstranslate.ollamaModel`
  的声明值）；`getOllamaConfig` 在设置项缺失时的兜底值是 `llama3`（`src/ollamaClient.ts:60`）。
  本机两个都没有，所以真机验证前要先改设置里的模型名，否则每个请求都会失败。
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

## 自动翻译的取消行为：怎么看（核实于 2026-12-07）

切换标签页会中止在途的流，被中止的行等不到译文 —— 占位要么被撤掉，要么一直悬着
（票 #30）。这个差异**只在旧文件仍然可见时看得出来**：单窗口切标签页不行，因为
切回来就换成了新一轮运行，新一轮按设计把所有未命中翻译缓存的行先设成「翻译中」
再逐行替换成译文，旧状态已经被换掉了。

**必须分屏**：同一个窗口里开两个编辑器组（`⌘\`），焦点从一组切到另一组会触发
`vscode.window.onDidChangeActiveTextEditor`（扩展的接线见 `src/autoTranslate/wiring.ts:137`），
而旧文件那一侧还留在屏幕上。两个独立窗口**不行** —— 跨窗口不触发，各窗口各跑各的。

做法：左边放一个注释够多的文件（几十行行注释，翻译要跑几秒），右边放另一个文件，
左边翻译途中点右边，然后看左边那一侧：没译成的那几行是「占位消失」还是「永远翻译中」。

顺带记住两条别误判的现象：

- 在文件里敲一个字会触发防抖重译，那一行**故意**保留「翻译中」直到重译完成 ——
  这是编辑路径的既定语义，不是取消路径的问题。
- 切回来看到「全部翻译中」是**新一轮运行**，不是上一轮的残留。判据：之前已经译出的
  那几行在新一轮里是**直接显示译文**的（翻译缓存命中，新一轮不给它们放占位）；
  只有被中止、没译成的行才是「翻译中」。

## 打包与安装

```bash
npx vsce package --no-dependencies
```

产物是仓库根目录下的 `vstranslate-cn-<版本>.vsix`。安装：编辑器里
「扩展」面板 → 右上角菜单 → 「从 VSIX 安装」。

A/B 对比（旧版本 vs 新版本）时，两个 vsix 不要互相覆盖安装到同一个目录：
先装旧的、验证、再装新的、验证。旧版本的包不在磁盘上时（仓库根目录的 vsix 已清理），可以从对应的 tag 或提交上重新打包：

```bash
git show <基线提交>:src/translationParser.ts > src/translationParser.ts
git show <基线提交>:src/autoTranslate/controller.ts > src/autoTranslate/controller.ts
npx vsce package --no-dependencies --out vstranslate-cn-0.7.0-base.vsix
git checkout -- src/translationParser.ts src/autoTranslate/controller.ts
```

`*.vsix` 在 `.gitignore` 里，放在仓库根目录不会污染 `git status`。

两个包的版本号一样时怎么分辨装的是哪个（`vstranslate-cn-0.7.0-base.vsix` 与
`vstranslate-cn-0.7.0-new.vsix` 就靠这个分）：

```bash
grep -c withdrawTranslatingPlaceholders ~/.trae-cn/extensions/bigbirdbrother.vstranslate-cn-0.7.0/out/autoTranslate/controller.js
```

新包 ≥1，旧包 0。装完要**重载窗口**。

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
