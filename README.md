# bugent

终端里的 coding agent。用 Bun 跑一个带工具循环的会话：读改文件、跑命令、打补丁、派子代理，并把对话落到本地 SQLite。默认进 TUI；也可以一次性执行，或通过 ACP 接到 IDE / 前端。

当前版本 **0.4.0**。需要 [Bun](https://bun.sh)。

## 用法

```bash
bun install
bun run start                  # 交互式 TUI（需要 TTY）
bun run src/index.ts -p "写个 hello"
bun run src/index.ts --plain   # 纯文本 REPL
bun run src/index.ts --mock    # 内置 mock，不需要网络和密钥
bun run src/index.ts acp       # ACP stdio 服务（stdout 只出 JSON-RPC）
```

常用选项：

| 选项 | 作用 |
| --- | --- |
| `-p, --prompt <text>` | 一次性执行后退出 |
| `-m, --model <ref>` | 纯模型名，或旧写法 `provider/model` |
| `--mock` | 使用内置 mock provider |
| `--plain` | 不用 TUI |
| `--mode <mode>` | `read-only` / `workspace-write`（默认）/ `no-sandbox` |
| `--no-sandbox` | 等价于 `--mode no-sandbox` |
| `--allow-network` | 启动时就允许联网（默认断网，失败后按次询问） |
| `--yes` | 跳过权限确认（危险） |
| `--resume <id>` | 恢复已保存的会话 |
| `--sessions` | 列出已保存会话后退出 |
| `--no-persist` | 不写入 SQLite |
| `--cwd <dir>` | 工作目录 |
| `--max-steps <n>` | 单轮最大模型-工具往返（默认 800） |

TUI 里 `Enter` 发送，`Ctrl+J` / `Alt+Enter` 换行，`/` 打开命令菜单。常用命令：`/context`、`/mode`、`/new`、`/exit`，以及下面的 `/goal`。

## 配置

按这个顺序找，先命中先用：

1. `~/.bugent/config.toml` — 没有就自动生成一份带注释的默认配置（权限 `0600`）
2. 项目里的 `bugent.config.toml` 或 `.bugent/config.toml`
3. 环境变量：`BUGENT_API_KEY` 或 `OPENAI_API_KEY`、`BUGENT_BASE_URL`、`BUGENT_MODEL`

运行时只读 TOML，不再动态 import `bugent.config.ts`。[`bugent.config.example.ts`](bugent.config.example.ts) 只是带类型的字段示意。TOML 字段同时接受 `snake_case` 和 `camelCase`。

Provider 用 `wire` 选协议，不绑死官方端点：

| `wire` | 协议 |
| --- | --- |
| `chat` | OpenAI Chat Completions 兼容 |
| `messages` | Anthropic Messages 兼容 |
| `responses` | OpenAI Responses |
| `mock` | 本地回显，无网络 |

旧写法 `endpoint = "openai-chat"` 仍然接受。`model` 是纯模型名，用哪个 provider 由 `provider` 决定；省略时取 `providers` 里的第一个。

会话库在 `~/.bugent/sessions.db`。系统提示词默认读 [`src/prompts/system.md`](src/prompts/system.md)，可用 `[agent] system_prompt_file` 覆盖（支持 `~`）。

## 权限和沙箱

档位是**默认批准范围**，不是隔离开关。沙箱始终按这个模型工作；批准一次只对这一次生效，不会把档位升上去。

| 档位 | 免问 | 逐次批准 |
| --- | --- | --- |
| `read-only` | 读 | 写工作区、写工作区外、联网 |
| `workspace-write` | 读 + 写工作区 | 写工作区外、联网 |
| `no-sandbox` | 全部免问 | — |

读工作区之外三档都允许。联网不绑在档位上：默认断网先真跑一次，失败后再拿真实报错询问。`--allow-network` / `sandbox.allow_network` 才是全程放行。

Linux 上有 `bwrap` 时，子进程走内核隔离（工作区可写范围、断网、独立 PID、环境变量白名单）。没有 `bwrap`（包括 Windows）时没有内核隔离，`exec` 会退回逐条确认。子进程环境变量默认白名单，API key 不会传进去；要放行就写 `sandbox.pass_env`。

`[permissions]` 的规则按顺序匹配，第一条命中即生效。`exec` 规则匹配的是**原始命令文本**，挡不住 `env`、`bash -c`、引号和换行变体。真正卡住写操作的是沙箱档位和按次授权；deny 只适合挡一条具体命令。旧配置里的 `tool = "bash"` 会匹配到现在的 `exec`。

授权窗口默认 60 秒无应答就拒绝。`[alert]` 可以把提醒打到蜂鸣器或声卡，默认关闭。

## 工具

模型通过这些工具改工作区，不靠 shell 重定向写文件：

- 文件：`read_file`、`write_file`、`edit_file`、`apply_patch`
- 命令：`exec`（可后台），`manage_task`
- 协作：`todo_write`、`ask_user`
- 子代理：`spawn_subagent`、`list_subagents`、`get_subagent`、`wait_subagent`、`send_subagent`、`followup_subagent`、`interrupt_subagent`、`get_subagent_output`、`apply_subagent_patch`
- Goal（见下）：`get_goal`、`create_goal`、`update_goal`、`update_plan`、`submit_checkpoint`、`final_audit`、`get_handoff`、`handoff_update`

子代理有三种：`reviewer` 和 `explorer` 只读；`worker` 只在隔离的 Git worktree 里写，补丁要父会话用 `apply_subagent_patch` 收回来。子输出不会自动灌进父上下文，父会话要自己 `wait_subagent` 再 `get_subagent_output`。

## Goal

长任务可以收成一份 Goal Contract：验收标准、计划、checkpoint、风险和 handoff。`/goal` 始终可用；`[goals] enabled` 默认是 `false`，自动续跑也默认关。

```text
/goal <目标>       初始化合约
/goal status       当前状态
/goal checkpoints  进度
/goal continue     写出 handoff，切到新的 context epoch
/goal finalize     最终审计
/goal pause|resume
/goal budget <n>   调整 token 预算
/goal edit         还没进入 planning 时改合约
/goal clear        清掉 Goal，保留对话
```

`create_goal` 在普通回合里是惰性的，只有 `/goal` 给过一次性授权才会真正建合约。

## Skills 和 MCP

Skills 渐进披露：上下文里先只有名字、描述和 load 工具名，模型调用 `skill__<name>__load` 才读 `SKILL.md` 正文。默认按这个顺序发现（后者覆盖同名）：

- `~/.bugent/skills`
- `~/.agents/skills`
- `<cwd>/.bugent/skills`
- `<cwd>/.agents/skills`

每个 skill 是一个带 `SKILL.md` 的目录，frontmatter 必须有 `name` 和 `description`。额外根目录、关掉默认根、按名字禁用，都写在 `[skills]`。

MCP 走 stdio。在 `[[mcp.servers]]` 里声明命令和能力（工作区读写、网络、额外路径、资源限制）。工具名会收成 `mcp` 前缀注册进同一套工具表。

## 开发

```bash
bun test                 # tests/
bun run typecheck        # tsgo --noEmit
bun run prompt:dump      # 导出工具 schema
bun run prompt:lab       # 提示词对照
bun run package:bugent   # 打独立可执行文件（内嵌 system prompt）
bun run build:aot        # 同上，AOT
```

源码大致按职责分：

| 目录 | 内容 |
| --- | --- |
| `src/core` | 会话、消息链、工具循环 |
| `src/provider` | Chat / Messages / Responses / mock 适配器 |
| `src/tools` | 内置工具 |
| `src/permission` | 档位、规则、授权窗口 |
| `src/sandbox` | bwrap 与环境变量白名单 |
| `src/agent` | 子代理监督、worktree、补丁回收 |
| `src/goal` | Goal 合约、handoff、审计 |
| `src/mcp`、`src/skills` | 外部工具与技能 |
| `src/store` | SQLite 会话与审计 |
| `src/tui` | 终端界面 |
| `src/acp` | ACP v1 + v2 stdio |
| `src/patch` | apply_patch 解析与应用 |
