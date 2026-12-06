# 工具约定

这份文档写的是**怎么干活**的约定：用什么工具读文件、怎么等子代理、评审的固定点
怎么记。术语用词见 `GLOSSARY.md`，票与分支见 `docs/agents/issue-tracker.md`
与 `docs/agents/worktree.md`。

约定只约束过程，不约束产品行为——所以它不住在 `AGENTS.md` 里（那里只有指针）。

## 读文件

用专用工具，不用 shell 管道：

| 目的 | 工具 | 不要用 |
|---|---|---|
| 读一个文件 | `read`（带行号，行号可点击引用） | `cat`、`sed -n`、`head`、`tail` |
| 找内容 | `grep` | `grep`/`rg` 跑在 bash 里 |
| 按名字找文件 | `glob` | `find`、`ls -R` |
| 改文件 | `edit`（局部）、`write`（整体重写） | `sed -i`、重定向 |
| 跑命令 | `bash` | —— |

`bash` 只留给 git / gh / npm / 构建这类没有专用工具的事。

为什么：管道读文件既费 token（要把整份文件灌进上下文）又丢行号（后面没法引用
具体位置）。上一轮会话里 157 次 bash 调用中有 37 次是这种管道读文件。

## 等子代理

子代理跑完时环境会推 `background-task-finished` 通知。**默认等通知。**

确实要提前取结果时：单次 `task_output(wait_ms=30000)`，不要连着轮询。

上一轮 22 个子代理任务被轮询了 114 次，占全部工具调用的 31.8%——其中多次只是在
等评审结果，而通知本来会自己来。

## 建票与依赖

票的阻塞关系用 tracker 的原生依赖边，不要只写在正文里：

```bash
gh issue create --title "..." --body-file <文件> --blocked-by <票号>,<票号>
gh issue edit <票号> --add-blocked-by <票号>
```

本机 `gh` 是 2.92，还没有 `--blocked-by` 标志（2.94+ 才有）。用 REST API 建边：

```bash
# 取阻塞者的数据库 id（不是票号，也不是 node_id）
gh api repos/<owner>/<repo>/issues/<票号> --jq .id
# 建边：<子票>/dependencies/blocked_by，参数是阻塞者的数据库 id
gh api --method POST repos/<owner>/<repo>/issues/<子票>/dependencies/blocked_by \
  -F issue_id=<阻塞者的数据库 id>
# 核对
gh api repos/<owner>/<repo>/issues/<子票> --jq .issue_dependencies_summary
```

正文里只留「为什么被挡」，依赖关系由上面的边表达。

## 评审的固定点

评审开始时把「固定点 → 目标」写下来，并写回票：

```
固定点：master @ 20f6384
目标：ticket/xxx @ abc1234
```

固定点只靠对话上下文记着的话，下一轮就找不回来了——上一轮的三轮评审分别用了
`master`@`ecad2f5`、`95fcee5`、`95fcee5`→`afdede2`，全靠人记。

评审的固定部分（仓库路径、取差异命令、术语要求、只读约束）写在
`docs/agents/review-brief.md`，prompt 里只留本轮的差异。

## 分支与 worktree

票据分支用 `ticket/` 前缀，用脚本建 worktree —— 见 `docs/agents/worktree.md`。
手写 `git worktree` 的坑都记在那里了。
