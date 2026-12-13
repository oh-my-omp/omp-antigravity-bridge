# omp-antigravity-bridge

Native `oh-my-omp` (`omp`) extension that bridges Google Antigravity (`agy acp`) as a first-class model provider, MCP tool host, and one-shot delegation target.

## Features

- **Native `antigravity` provider**: Runs persistent `agy acp` sessions for Antigravity-hosted models with thinking tiers, session reuse, and automatic model discovery.
- **MCP tool bridge**: Exposes `omp` tools and skills to `agy` over a local MCP server (`all`, `codemode`, `mcp`, or `none`).
- **Fail-closed approval gate (`antigravity_native_approval`)**: Intercepts mutating `agy` native actions and routes them through `omp`'s approval policy and interactive prompts; denies by default when unavailable or in `readOnly` mode.
- **Native step rendering**: Displays `agy` native tool calls either inline in the thinking stream (`inline`) or as native JSX cards (`cards`).
- **`AskAntigravity` tool**: One-shot delegation tool for calling an Antigravity model from another active provider without switching your main session.
- **`/agy` command**: Built-in status, diagnostics, quota, account, artifacts, tasks, and runtime settings control.

## Prerequisites

- [`omp`](https://github.com/oh-my-omp) (`oh-my-omp`)
- `agy` CLI `>= 1.5.3`
- An active Google sign-in in `agy`:

```sh
agy login
# or: agy acp --login
agy login --status
```

## Installation

Install from a local clone or repository URL:

```sh
omp plugin install /path/to/omp-antigravity-bridge
# or
omp plugin install git+https://github.com/oh-my-omp/omp-antigravity-bridge.git
```

## Settings

Configure via `omp` plugin settings (`omp.settings` for `omp-antigravity-bridge`) or override with `AGY_*` environment variables:

| Setting | Env Var | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `binary` | `AGY_BIN` | `string` | `""` | Path to the `agy` binary; empty uses `AGY_BIN` or `PATH` lookup |
| `bridgeTools` | `AGY_BRIDGE_TOOLS` | `string` | `"all"` | `omp` tools exposed to `agy` via the MCP bridge: `all`, `codemode`, `mcp`, or `none` |
| `nativeSteps` | `AGY_NATIVE_STEPS` | `string` | `"inline"` | How `agy` native ACP tool steps render: `inline` (in thinking stream) or `cards` (JSX cards) |
| `approvalsGateMode` | `AGY_APPROVALS_GATE_MODE` | `string` | `"auto"` | Approval gate activation mode: `auto`, `dedicated`, or `off` |
| `approvalsMode` | `AGY_APPROVALS_MODE` | `string` | `"inherit"` | Approval decision mode: `inherit` (follow `omp` settings), `ask`, `allow`, or `deny` |
| `digest` | `AGY_DIGEST` | `boolean` | `true` | Include self-gating context digest of `omp`-side turns and summaries |
| `systemPrompt` | `AGY_SYSTEM_PROMPT` | `boolean` | `true` | Forward relevant `omp` system prompt blocks (rules, skills, append prompt) to `agy` |
| `askTool` | `AGY_ASK_TOOL` | `boolean` | `true` | Register the `AskAntigravity` one-shot delegation tool |
| `leanAgent` | `AGY_LEAN_AGENT` | `boolean` | `false` | Run ACP with the lean bridged agent prompt |
| `readOnly` | `AGY_READ_ONLY` | `boolean` | `false` | Deny mutating `agy` native actions |
| `turnTimeoutMin` | `AGY_TURN_TIMEOUT_MIN` | `number` | `15` | Overall turn timeout in minutes (paused while parked on `omp` tool calls) |
| `inactivityTimeoutMin` | `AGY_INACTIVITY_TIMEOUT_MIN` | `number` | `5` | Idle stall timeout in minutes (paused while parked on `omp` tool calls) |
| `acpSessionTimeoutMs` | `AGY_ACP_SESSION_TIMEOUT_MS` | `number` | `30000` | Timeout in milliseconds for ACP `session/new` and `session/load` RPCs |
| `acpUsageEstimate` | `AGY_USAGE_ESTIMATE` | `string` | `"estimate"` | Usage fallback when ACP omits exact counts: `estimate` or `off` |
| `defaultModel` | `AGY_DEFAULT_MODEL` | `string` | `"gemini-4-hydrogen"` | Default model for `AskAntigravity` |
| `defaultThinking` | `AGY_DEFAULT_THINKING` | `string` | `"medium"` | Default thinking effort for `AskAntigravity`: `minimal`, `low`, `medium`, `high`, or `xhigh` |

> Set `AGY_DEBUG=1` to enable verbose bridge debug logging.

## `/agy` Command

| Subcommand | Description |
| --- | --- |
| `/agy` / `/agy settings` | Open the interactive subcommand menu (or print current settings in non-UI mode) |
| `/agy status` | Show driver state, session count, MCP bridge port, models, and `readOnly` status |
| `/agy doctor` | Run `agy` version, driver, MCP bridge, approval gate, and session diagnostics |
| `/agy clear` | Clear bound Antigravity session mappings |
| `/agy tools [all\|codemode\|mcp\|none]` | Inspect or switch the bridged `omp` tools mode |
| `/agy steps [inline\|cards]` | Inspect or switch native ACP step rendering mode |
| `/agy auth` | Show `agy` Google sign-in instructions |
| `/agy account` | Show the active Antigravity account |
| `/agy quota` | Show remaining Antigravity model quota |
| `/agy artifacts [open <id\|name>]` | List or open artifacts in the active Antigravity conversation |
| `/agy tasks [tail <id>]` | List or tail background task logs in the active Antigravity conversation |
