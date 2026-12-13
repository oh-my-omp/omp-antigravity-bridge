# omp-antigravity-bridge

面向 `oh-my-omp`（`omp`）的原生 Antigravity（`agy acp`）扩展，将 Google Antigravity 接入为一级模型提供商、MCP 工具宿主与单次委托工具。

## 功能特性

- **原生 `antigravity` 提供商**：通过持久化的 `agy acp` 会话调用 Antigravity 模型，支持思考深度档位、会话复用与动态模型发现。
- **MCP 工具桥接**：通过本地 MCP 服务将 `omp` 工具与技能暴露给 `agy`（支持 `all`、`codemode`、`mcp`、`none` 四种模式）。
- **默认拒绝审批门（`antigravity_native_approval`）**：拦截 `agy` 原生变更操作并接入 `omp` 审批策略与交互确认；门禁不可用或处于 `readOnly` 模式时默认拒绝。
- **原生步骤渲染**：支持将 `agy` 原生 ACP 工具步骤以思考流内联（`inline`）或原生 JSX 卡片（`cards`）形式展示。
- **`AskAntigravity` 工具**：单次委托工具，可在不切换主会话模型的前提下从其他提供商调用 Antigravity 模型。
- **`/agy` 命令**：内置状态检查、环境诊断、配额查询、账号信息、产物与任务查看以及运行时设置切换。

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

从本地目录或仓库地址安装：

```sh
omp plugin install /path/to/omp-antigravity-bridge
# 或
omp plugin install git+https://github.com/oh-my-omp/omp-antigravity-bridge.git
```

## 配置项

可通过 `omp` 插件设置（`omp-antigravity-bridge` 的 `omp.settings`）配置，或使用对应的 `AGY_*` 环境变量覆盖：

| 设置项 | 环境变量 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `binary` | `AGY_BIN` | `string` | `""` | `agy` 可执行文件路径；留空时使用 `AGY_BIN` 或从 `PATH` 查找 |
| `bridgeTools` | `AGY_BRIDGE_TOOLS` | `string` | `"all"` | 通过 MCP 桥接暴露给 `agy` 的 `omp` 工具范围：`all`、`codemode`、`mcp` 或 `none` |
| `nativeSteps` | `AGY_NATIVE_STEPS` | `string` | `"inline"` | `agy` 原生 ACP 工具步骤展示方式：`inline`（思考流内联）或 `cards`（JSX 卡片） |
| `approvalsGateMode` | `AGY_APPROVALS_GATE_MODE` | `string` | `"auto"` | 审批门启用模式：`auto`、`dedicated` 或 `off` |
| `approvalsMode` | `AGY_APPROVALS_MODE` | `string` | `"inherit"` | 审批决策模式：`inherit`（跟随 `omp` 设置）、`ask`、`allow` 或 `deny` |
| `digest` | `AGY_DIGEST` | `boolean` | `true` | 是否包含 `omp` 侧轮次与摘要的上下文摘要 |
| `systemPrompt` | `AGY_SYSTEM_PROMPT` | `boolean` | `true` | 是否向 `agy` 转发相关 `omp` 系统提示词块（规则、技能、附加提示词） |
| `askTool` | `AGY_ASK_TOOL` | `boolean` | `true` | 是否注册 `AskAntigravity` 单次委托工具 |
| `leanAgent` | `AGY_LEAN_AGENT` | `boolean` | `false` | 是否以精简桥接提示词模式运行 ACP |
| `readOnly` | `AGY_READ_ONLY` | `boolean` | `false` | 是否拒绝 `agy` 原生变更操作 |
| `turnTimeoutMin` | `AGY_TURN_TIMEOUT_MIN` | `number` | `15` | 单轮总超时时间（分钟；等待 `omp` 工具调用期间暂停计时） |
| `inactivityTimeoutMin` | `AGY_INACTIVITY_TIMEOUT_MIN` | `number` | `5` | 空闲卡死超时时间（分钟；等待 `omp` 工具调用期间暂停计时） |
| `acpSessionTimeoutMs` | `AGY_ACP_SESSION_TIMEOUT_MS` | `number` | `30000` | ACP `session/new` 与 `session/load` RPC 超时时间（毫秒） |
| `acpUsageEstimate` | `AGY_USAGE_ESTIMATE` | `string` | `"estimate"` | ACP 未返回精确用量时的回退策略：`estimate` 或 `off` |
| `defaultModel` | `AGY_DEFAULT_MODEL` | `string` | `"gemini-4-hydrogen"` | `AskAntigravity` 默认模型 |
| `defaultThinking` | `AGY_DEFAULT_THINKING` | `string` | `"medium"` | `AskAntigravity` 默认思考深度：`minimal`、`low`、`medium`、`high` 或 `xhigh` |

> 设置 `AGY_DEBUG=1` 可开启详细的桥接调试日志。

## `/agy` 命令

| 子命令 | 说明 |
| --- | --- |
| `/agy` / `/agy settings` | 打开交互式子命令菜单（非 UI 模式下打印当前配置摘要） |
| `/agy status` | 查看驱动状态、绑定会话数、MCP 桥接端口、模型数与 `readOnly` 状态 |
| `/agy doctor` | 运行 `agy` 版本、驱动、MCP 桥接、审批门与会话健康诊断 |
| `/agy clear` | 清除已绑定的 Antigravity 会话映射 |
| `/agy tools [all\|codemode\|mcp\|none]` | 查看或切换桥接 `omp` 工具模式 |
| `/agy steps [inline\|cards]` | 查看或切换原生 ACP 步骤展示方式 |
| `/agy auth` | 查看 `agy` Google 登录指引 |
| `/agy account` | 查看当前登录的 Antigravity 账号信息 |
| `/agy quota` | 查看当前 Antigravity 模型配额状态 |
| `/agy artifacts [open <id\|name>]` | 列出或打开当前 Antigravity 会话中的产物 |
| `/agy tasks [tail <id>]` | 列出或跟踪当前 Antigravity 会话中的后台任务日志 |
