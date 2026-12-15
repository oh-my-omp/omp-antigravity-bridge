# omp-antigravity-bridge

面向 `oh-my-omp`（`omp`）的原生 Antigravity（`agy acp`）扩展，将 Google Antigravity 接入为一级模型提供商、MCP 工具宿主、后台任务监听器与单次委托工具。

## 功能特性

- **原生 `antigravity` 提供商**：通过持久化的 `agy acp` 会话调用 Antigravity 模型，支持思考深度档位、会话复用、动态模型发现、`leanAgent` 精简代理模式与 `usage.contextTokens` 精确修正。
- **MCP 工具桥接**：通过本地 Streamable HTTP MCP 服务将 `omp` 工具与技能（`activate_skill`）暴露给 `agy`（`all`、`codemode`、`mcp`、`none`），支持慢调用升级与 `bridge_poll_result` 长轮询、会话级工具隐藏以及 `direct-tools.txt` 自定义直连工具。
- **默认拒绝审批门（`antigravity_native_approval`）**：将默认拒绝的 `PreToolUse` hook 合并进私有 ACP home，将 `agy` 原生变更操作接入 `omp` 的 `tools.approvalMode`、`tools.approval` 与 `tools.restrictedFolders` 策略。
- **上下文交接（`digest` 与 `sync`）**：支持自门控 G1 增量摘要与 96 KB 文本 / 3 MiB 图片预算的完整 `sync` 同步模式、压缩自动轮换、`prompt-append.md` 附加提示词及切模型交接提示。
- **后台任务监听唤醒（`backgroundWatch`）**：监控 `agy` 原生后台任务日志并在任务结束后自动唤醒模型，支持跨 `/reload` 与 `/resume` 续接。
- **原生 JSX 渲染**：支持将 `agy` 原生工具步骤以内联思考流（`inline`）或原生 JSX 卡片（`cards`）形式展示，并提供底部实时 ACP 用量估算状态。
- **委托与网页工具**：完整参数版 `AskAntigravity`（`mode`、`effort`、`digest`、`includeContext`、`background`），以及默认关闭、严格校验原生步骤的 `agy_web_search` / `agy_read_url`。
- **工具帮助 topic（`help://`）**：功能：每个工具的说明只保留一句用途和一份 topic 索引，其余调用指引作为 topic 由模型按需读取。时机：调用前按需读取——选择 `plan` 或 `accept-edits`、或要用 `includeContext` 共享对话前读 `help://AskAntigravity/modes`；续接已有对话或发起后台运行前读 `help://AskAntigravity/runs`；依赖回答前、或调用因未验证或被拒而失败后读 `help://agy_web_search/verification` 与 `help://agy_read_url/verification`。实例：`help://agy_web_search/verification` 写明只有观察到已完成的 `search_web` 步骤才接受回答，且会话提供方是 antigravity 时调用会被拒绝。
- **`/agy` 命令**：内置健康诊断、状态查看、子代理花名册、每日日志、配额、账号、产物、任务、工具可见性与交互式设置菜单。

## 前置条件

- [`omp`](https://github.com/oh-my-omp)（`oh-my-omp`）
- `agy` CLI `>= 1.5.3`
- 已在 `agy` 中完成 Google 账号登录：

```sh
agy login
# 或：agy acp --login
agy login --status
```

## 安装

```sh
omp plugin install /path/to/omp-antigravity-bridge
# 或
omp plugin install git+https://github.com/oh-my-omp/omp-antigravity-bridge.git
```

## 配置项

配置项是 `omp-antigravity-bridge` 的 `omp` 插件设置，在其 `package.json` 的 `omp.settings` 中声明。全局设置用 `omp plugin config set omp-antigravity-bridge <key> <value>` 或下文的 `/agy` 切换命令；按项目设置写在 `.omp/plugin-overrides.json`（`{"settings": {"omp-antigravity-bridge": {…}}}`）；按进程设置用对应的 `AGY_*` 环境变量，它优先于前两者。无效值会记一条警告并改用下一个来源；设置文件读不出来时同样如此。

| 设置项 | 环境变量 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `binary` | `AGY_BIN` | `string` | `""` | `agy` 可执行文件路径；留空时从 `PATH` 查找 `agy` |
| `bridgeTools` | `AGY_BRIDGE_TOOLS` | `enum` | `"all"` | 通过 MCP 桥接暴露给 `agy` 的 `omp` 工具范围：`all`、`codemode`、`mcp` 或 `none` |
| `nativeSteps` | `AGY_NATIVE_STEPS` | `enum` | `"inline"` | `agy` 原生 ACP 工具步骤展示方式：`inline`（思考流内联）或 `cards`（JSX 卡片） |
| `approvalsGateMode` | `AGY_APPROVALS_GATE_MODE` | `enum` | `"auto"` | 审批门启用模式：`auto`、`dedicated` 或 `off` |
| `approvalsMode` | `AGY_APPROVALS_MODE` | `enum` | `"inherit"` | 审批决策模式：`inherit`（跟随 `omp` 设置）、`ask`、`allow` 或 `deny` |
| `digest` | `AGY_DIGEST` | `boolean` | `true` | 是否包含 `omp` 侧轮次与摘要的上下文摘要 |
| `handoff` | `AGY_HANDOFF` | `enum` | `"digest"` | 跨提供商上下文交接模式：`digest` 或 `sync` |
| `systemPrompt` | `AGY_SYSTEM_PROMPT` | `boolean` | `true` | 是否向 `agy` 转发相关 `omp` 系统提示词块（规则、技能、附加提示词） |
| `askTool` | `AGY_ASK_TOOL` | `boolean` | `true` | 是否注册 `AskAntigravity` 单次委托工具 |
| `webTools` | `AGY_WEB_TOOLS` | `boolean` | `false` | 是否注册 opt-in 的 `agy_web_search` 与 `agy_read_url` 工具 |
| `backgroundWatch` | `AGY_BACKGROUND_WATCH` | `boolean` | `true` | 是否监听 `agy` 原生后台任务并在结束后唤醒模型 |
| `leanAgent` | `AGY_LEAN_AGENT` | `boolean` | `false` | 是否以精简桥接提示词模式运行 ACP |
| `readOnly` | `AGY_READ_ONLY` | `boolean` | `false` | 是否拒绝 `agy` 原生变更操作 |
| `turnTimeoutMin` | `AGY_TURN_TIMEOUT_MIN` | `number` | `15` | 单轮总超时时间（分钟；等待 `omp` 工具调用期间暂停计时） |
| `inactivityTimeoutMin` | `AGY_INACTIVITY_TIMEOUT_MIN` | `number` | `5` | 空闲卡死超时时间（分钟；等待 `omp` 工具调用期间暂停计时） |
| `acpSessionTimeoutMs` | `AGY_ACP_SESSION_TIMEOUT_MS` | `number` | `30000` | ACP `session/new` 与 `session/load` RPC 超时时间（毫秒） |
| `acpUsageEstimate` | `AGY_USAGE_ESTIMATE` | `enum` | `"estimate"` | ACP 未返回精确用量时的回退及底部估算显示：`estimate` 或 `off` |
| `defaultModel` | `AGY_DEFAULT_MODEL` | `string` | `"gemini-4-hydrogen"` | `AskAntigravity` 默认模型 |
| `defaultThinking` | `AGY_DEFAULT_THINKING` | `enum` | `"medium"` | `AskAntigravity` 默认思考深度：`minimal`、`low`、`medium`、`high` 或 `xhigh` |
| `debug` | `AGY_DEBUG` | `boolean` | `false` | 把 debug 级别的桥接事件写入 `omp` 日志，并在每日支持日志中保留全部级别 |

自定义文件放在 `omp` agent 目录下的 `antigravity-bridge/` 中（默认 `~/.omp/agent`，`PI_CODING_AGENT_DIR` 或 `omp` profile 会改变它）：

- `direct-tools.txt`：每行一个工具名，额外以直连方式暴露给 ACP。
- `prompt-append.md`：附加到发往 `agy` 的系统提示词末尾的自定义内容。
- `logs/<YYYY-MM-DD>.ndjson`：保留 14 天、自动脱敏的每日支持日志（开启 `debug` 时记录全部级别）。

## `/agy` 命令

| 子命令 | 说明 |
| --- | --- |
| `/agy` / `/agy settings` | 打开交互式设置菜单（非 UI 模式下打印当前配置摘要） |
| `/agy status` | 查看驱动状态、绑定会话数、MCP 桥接端口、模型数与运行开关 |
| `/agy doctor` | 运行 `agy` 版本、驱动、MCP 桥接、审批门、交接模式、日志路径与会话健康诊断 |
| `/agy clear` | 清除已绑定的 Antigravity 会话映射 |
| `/agy tools [all\|codemode\|mcp\|none\|list\|hide <name>\|show <name>\|reset]` | 切换桥接工具模式或管理会话级隐藏工具 |
| `/agy steps [inline\|cards]` | 查看或切换原生 ACP 步骤展示方式 |
| `/agy handoff [digest\|sync]` | 查看或切换跨提供商交接模式 |
| `/agy web [on\|off]` | 查看或切换 `webTools` 开关 |
| `/agy background [on\|off]` | 查看或切换 `backgroundWatch` 开关 |
| `/agy subagents` | 查看当前会话记录的子代理花名册 |
| `/agy logs` | 查看每日支持日志路径与近期日志记录 |
| `/agy auth` | 查看 `agy` Google 登录指引 |
| `/agy account` | 查看当前登录的 Antigravity 账号信息 |
| `/agy quota` | 查看当前 Antigravity 模型配额状态 |
| `/agy artifacts [open <id\|name>]` | 列出或打开当前 Antigravity 会话中的产物 |
| `/agy tasks [tail <id>]` | 列出或跟踪当前 Antigravity 会话中的后台任务日志 |

`/agy tools <mode>`、`/agy steps`、`/agy handoff`、`/agy web`、`/agy background` 以及 `/agy` 设置菜单里的开关都会像 `omp plugin config set` 一样保存到全局插件设置。若该项仍被 `AGY_*` 环境变量或本项目的 `.omp/plugin-overrides.json` 设定，命令会说明这一点并给出仍在生效的值。`webTools` 与 `askTool` 在 `omp` 启动时注册工具，改动它们要到下次启动才生效。
