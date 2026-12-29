# omp-antigravity-bridge

[English](README.md) | 简体中文

把 Google Antigravity（`agy`）和 `omp` 接在一起：`agy` 可以当 `omp` 的子代理，也可以当会话的模型；双方能互发消息，也能请对方帮忙。任何一方都拿不到对方的原生工具。

## 机制

**agy 当子代理**

- **`agy` agent** — 功能：新增名为 `agy` 的 agent，用 Antigravity 模型和 agy 自己的工具完成任务，在 Agent Hub 里和其他子代理一样显示。时机：`task` 或 `fork_task` 把 agent 指定为 `agy` 时。实例：`task` 传入 `{"name": "AgyOne", "agent": "agy", "task": "…"}`。
- **模型绑定** — 功能：模型取自 `@omp-antigravity-bridge` 角色；角色没有绑定，或绑到了其他提供商的模型时，拒绝启动。时机：`agy` 子代理启动前。实例：`The agy agent has no Antigravity model configured (resolved to: @omp-antigravity-bridge).`
- **发给 agy 的消息** — 功能：把启动它的 agent 发来的消息送进 agy 正在进行的这一轮，不打断它手上的工作；agy 已经结束时，消息会唤醒它，之前的对话仍然保留。时机：`omp` 的 agent 写 `agent://<id>` 时。实例：agy 正在运行 `sleep 45` 时发去的暗号，会出现在它随后写的文件里。
- **agy 发出的消息（`SendMessage`）** — 功能：agy 给 `omp` 的 agent 发消息，送不到时报错。时机：agy 调用 `omp` MCP 服务的 `SendMessage` 时；每个 Antigravity 会话都带有这个服务。实例：`{"to": "Main", "message": "READY-41"}`。
- **交回结果（`SubmitResult`）** — 功能：这一轮结束时，把 agy 的结果交给启动它的 agent。时机：agy 在子代理会话里调用 `SubmitResult` 时。实例：`{"data": {"report": "…"}}` 会成为那次 `task` 调用的结果。

**请对方帮忙**

- **提问要写什么** — 功能：要求发起调用的模型在提问里写清现状和出处、要做什么、答案会影响什么、各选项的得失，以及风险；工具不检查写出的文本。时机：模型读取 `AskAntigravity` 或 `AskOmp` 的 `prompt` 参数说明时。实例：`Where things stand: the current facts, each with a source the reader can check`。
- **`AskAntigravity`** — 功能：把一项独立任务交给另一个 agy 进程并取回答案；`plan` 要求 agy 只审阅，`conversationId` 续接之前的运行，`includeContext` 附上当前对话，`background` 立即返回。时机：`omp` 的模型调用它时；会话本身用的就是 Antigravity 模型时会拒绝。实例：模型在这类调用前读取 `help://AskAntigravity/modes` 和 `help://AskAntigravity/runs` 里的细节。
- **`AskOmp`** — 功能：供 agy 使用的 MCP 服务，在当前工作区另起一个 `omp` 进程并返回它的回答，与已经打开的 `omp` 会话没有关系。时机：agy 调用 `AskOmp` 时；超过 150 秒还没有答案时，用 `AskOmpResult` 继续等。实例：`{"prompt": "…", "model": "anthropic/claude-haiku-5-5"}`；把返回的编号填进 `conversation` 就能接着问。

**agy 当会话模型**

- **`antigravity` 提供商** — 功能：在 `/model` 里提供 Antigravity 的模型和思考档位，每个会话对应一段 agy 对话。时机：会话使用 `antigravity/…` 模型时。实例：`omp --model antigravity/gemini-4-hydrogen`。
- **上下文交接** — 功能：把 agy 没有参与的轮次交给它，可以是摘要（`digest`），也可以是 96 KB 文本和 3 MiB 图片以内的历史（`sync`）。时机：会话切换到 Antigravity 模型时，或压缩之后。实例：把 `handoff` 设为 `sync`。
- **后台任务唤醒** — 功能：agy 启动的后台任务结束后唤醒模型，`/reload` 和 `/resume` 之后仍然有效。时机：agy 的一轮结束而后台任务还在运行时。实例：把 `backgroundWatch` 设为 `false` 可以关闭。
- **显示 agy 的步骤** — 功能：在思考文字里（`inline`）或用卡片（`cards`）显示 agy 用了哪些工具，并在底栏估算 token 用量。时机：agy 使用工具时。实例：``✓ run_command `sleep 45` ``。

## 权限

agy 的权限请求一律立即批准，`AskOmp` 以 `--approval-mode yolo` 运行 `omp`。双方修改文件、运行命令时都不会询问。

## 前置条件

- [`omp`](https://github.com/oh-my-omp)
- `agy` 1.5.3 或更高版本，并已用 `agy login` 登录

## 安装

```sh
omp plugin install git+https://github.com/oh-my-omp/omp-antigravity-bridge.git#release
```

要使用 `agy` agent，打开 `/model`，选择 "+ New role"，把角色命名为 `omp-antigravity-bridge`，再绑定一个 `antigravity/…` 模型。

要让 agy 能用 `AskOmp`，在 agy 里添加一次这个服务，之后所有 agy 会话都能使用：

```sh
agy mcp add --env BUN_BE_BUN=1 ask-omp -- omp ~/.omp/plugins/node_modules/omp-antigravity-bridge/src/ask-omp/server.ts
```

## 设置

在 `/settings` → Plugins 里修改，或运行 `omp plugin config set omp-antigravity-bridge <key> <value>`。项目可以在 `.omp/plugin-overrides.json` 里覆盖（`{"settings": {"omp-antigravity-bridge": {…}}}`），环境变量优先于前两者。

| 设置项 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `binary` | `AGY_BIN` | `""` | `agy` 的路径；留空时从 `PATH` 查找 |
| `nativeSteps` | `AGY_NATIVE_STEPS` | `inline` | 在思考文字里（`inline`）或用卡片（`cards`）显示 agy 的步骤 |
| `digest` | `AGY_DIGEST` | `true` | 把 agy 没有参与的轮次做成摘要交给它 |
| `handoff` | `AGY_HANDOFF` | `digest` | 上下文交接方式：`digest` 或 `sync` |
| `systemPrompt` | `AGY_SYSTEM_PROMPT` | `true` | 把 `omp` 的规则和附加提示词转给 agy |
| `askTool` | `AGY_ASK_TOOL` | `true` | 提供 `AskAntigravity`；下次启动生效 |
| `backgroundWatch` | `AGY_BACKGROUND_WATCH` | `true` | agy 的后台任务结束后唤醒模型 |
| `turnTimeoutMin` | `AGY_TURN_TIMEOUT_MIN` | `15` | agy 单轮最长时间（分钟） |
| `inactivityTimeoutMin` | `AGY_INACTIVITY_TIMEOUT_MIN` | `5` | 多少分钟没有输出就停止这一轮 |
| `acpSessionTimeoutMs` | `AGY_ACP_SESSION_TIMEOUT_MS` | `30000` | 打开 agy 对话的时限（毫秒） |
| `acpUsageEstimate` | `AGY_USAGE_ESTIMATE` | `estimate` | 在底栏显示估算的 token 用量：`estimate` 或 `off` |
| `defaultModel` | `AGY_DEFAULT_MODEL` | `gemini-4-hydrogen` | `AskAntigravity` 使用的模型 |
| `defaultThinking` | `AGY_DEFAULT_THINKING` | `medium` | `AskAntigravity` 的思考档位：`minimal`、`low`、`medium`、`high` 或 `xhigh` |
| `debug` | `AGY_DEBUG` | `false` | 记录全部事件 |

`omp` 的 agent 目录（默认 `~/.omp/agent`）下的 `antigravity-bridge/` 里还有两类文件：

- `prompt-append.md`：附加到发给 agy 的系统提示词里的文字。
- `logs/<YYYY-MM-DD>.ndjson`：最近 14 天的日志，已去除密钥。
