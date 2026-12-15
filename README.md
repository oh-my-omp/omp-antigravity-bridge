# omp-antigravity-bridge

Native `oh-my-omp` (`omp`) extension that bridges Google Antigravity (`agy acp`) as a first-class model provider, MCP tool host, background task watcher, and one-shot delegation target.

## Features

- **Native `antigravity` provider**: Runs persistent `agy acp` sessions for Antigravity-hosted models with effort tiers, session reuse, live model discovery, `leanAgent` mode, and accurate `usage.contextTokens` tracking.
- **MCP tool bridge**: Exposes `omp` tools and skills (`activate_skill`) to `agy` over a local Streamable HTTP MCP server (`all`, `codemode`, `mcp`, or `none`), with slow-call escalation (`bridge_poll_result`), per-session tool hiding, and optional `direct-tools.txt` overrides.
- **Fail-closed approval gate (`antigravity_native_approval`)**: Merges a fail-closed `PreToolUse` hook into each private ACP home and routes mutating `agy` native actions through `omp`'s `tools.approvalMode`, `tools.approval`, and `tools.restrictedFolders` policies.
- **Context handoff (`digest` & `sync`)**: Supports self-gating G1 incremental digests and full `sync` history handoff with 96 KB text / 3 MiB image budgeting, automatic compaction rotation, `prompt-append.md`, and mid-session model-switch notices.
- **Background task wake (`backgroundWatch`)**: Watches `agy` native background task logs and wakes the model when tasks settle, surviving `/reload` and `/resume`.
- **Native JSX rendering**: Displays `agy` native tool steps inline in thinking (`inline`) or as native JSX cards (`cards`), plus live ACP footer usage estimates.
- **Delegation & web tools**: `AskAntigravity` (`mode`, `effort`, `digest`, `includeContext`, `background`) and opt-in `agy_web_search` / `agy_read_url` with strict native tool verification.
- **Tool help topics (`help://`)**: Does: keeps each tool description to one short sentence plus a topic index, and serves the rest of the guidance as topics the model reads on demand. When: before a call that needs it — `help://AskAntigravity/modes` before choosing `plan` or `accept-edits` or sharing the conversation with `includeContext`; `help://AskAntigravity/runs` before continuing a conversation or starting a background run; `help://agy_web_search/verification` and `help://agy_read_url/verification` before relying on an answer or after a call fails as unverified or refused. Example: `help://agy_web_search/verification` states that the answer is accepted only after a completed `search_web` step was observed, and that the call is refused while the session's provider is antigravity.
- **`/agy` command**: Diagnostics, status, subagent roster, daily logs, quota, account, artifacts, tasks, tool visibility, and interactive settings.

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

```sh
omp plugin install /path/to/omp-antigravity-bridge
# or
omp plugin install git+https://github.com/oh-my-omp/omp-antigravity-bridge.git
```

## Settings

Settings are `omp` plugin settings of `omp-antigravity-bridge`, declared in its `package.json` (`omp.settings`). Set them globally with `omp plugin config set omp-antigravity-bridge <key> <value>` or the `/agy` switches below, per project in `.omp/plugin-overrides.json` (`{"settings": {"omp-antigravity-bridge": {…}}}`), or per process with the `AGY_*` variable, which wins over both. An invalid value is logged as a warning and the next source applies; so is a settings file that cannot be read.

| Setting | Env Var | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `binary` | `AGY_BIN` | `string` | `""` | Path to the `agy` binary; empty looks `agy` up on `PATH` |
| `bridgeTools` | `AGY_BRIDGE_TOOLS` | `enum` | `"all"` | `omp` tools exposed to `agy` via the MCP bridge: `all`, `codemode`, `mcp`, or `none` |
| `nativeSteps` | `AGY_NATIVE_STEPS` | `enum` | `"inline"` | How `agy` native ACP tool steps render: `inline` (in thinking stream) or `cards` (JSX cards) |
| `approvalsGateMode` | `AGY_APPROVALS_GATE_MODE` | `enum` | `"auto"` | Approval gate activation mode: `auto`, `dedicated`, or `off` |
| `approvalsMode` | `AGY_APPROVALS_MODE` | `enum` | `"inherit"` | Approval decision mode: `inherit` (follow `omp` settings), `ask`, `allow`, or `deny` |
| `digest` | `AGY_DIGEST` | `boolean` | `true` | Include self-gating context digest of `omp`-side turns and summaries |
| `handoff` | `AGY_HANDOFF` | `enum` | `"digest"` | Cross-provider context handoff mode: `digest` or `sync` |
| `systemPrompt` | `AGY_SYSTEM_PROMPT` | `boolean` | `true` | Forward relevant `omp` system prompt blocks (rules, skills, append prompt) to `agy` |
| `askTool` | `AGY_ASK_TOOL` | `boolean` | `true` | Register the `AskAntigravity` one-shot delegation tool |
| `webTools` | `AGY_WEB_TOOLS` | `boolean` | `false` | Register opt-in `agy_web_search` and `agy_read_url` tools |
| `backgroundWatch` | `AGY_BACKGROUND_WATCH` | `boolean` | `true` | Watch `agy` native background tasks and wake the model when they finish |
| `leanAgent` | `AGY_LEAN_AGENT` | `boolean` | `false` | Run ACP with the lean bridged agent prompt |
| `readOnly` | `AGY_READ_ONLY` | `boolean` | `false` | Deny mutating `agy` native actions |
| `turnTimeoutMin` | `AGY_TURN_TIMEOUT_MIN` | `number` | `15` | Overall turn timeout in minutes (paused while parked on `omp` tool calls) |
| `inactivityTimeoutMin` | `AGY_INACTIVITY_TIMEOUT_MIN` | `number` | `5` | Idle stall timeout in minutes (paused while parked on `omp` tool calls) |
| `acpSessionTimeoutMs` | `AGY_ACP_SESSION_TIMEOUT_MS` | `number` | `30000` | Timeout in milliseconds for ACP `session/new` and `session/load` RPCs |
| `acpUsageEstimate` | `AGY_USAGE_ESTIMATE` | `enum` | `"estimate"` | Usage fallback and footer estimate display: `estimate` or `off` |
| `defaultModel` | `AGY_DEFAULT_MODEL` | `string` | `"gemini-4-hydrogen"` | Default model for `AskAntigravity` |
| `defaultThinking` | `AGY_DEFAULT_THINKING` | `enum` | `"medium"` | Default thinking effort for `AskAntigravity`: `minimal`, `low`, `medium`, `high`, or `xhigh` |
| `debug` | `AGY_DEBUG` | `boolean` | `false` | Send debug-level bridge events to the `omp` log and keep every level in the daily support logs |

Additional customization files live in `antigravity-bridge/` under `omp`'s agent directory (`~/.omp/agent` unless `PI_CODING_AGENT_DIR` or an `omp` profile moves it):

- `direct-tools.txt`: one tool name per line to expose directly on ACP alongside default builtins.
- `prompt-append.md`: extra instructions appended to the system prompt sent to `agy`.
- `logs/<YYYY-MM-DD>.ndjson`: 14-day rotated, secret-redacted daily support logs (`debug` logs all levels).

## `/agy` Command

| Subcommand | Description |
| --- | --- |
| `/agy` / `/agy settings` | Open the interactive settings menu (or print current settings in non-UI mode) |
| `/agy status` | Show driver state, session count, MCP bridge port, models, and runtime flags |
| `/agy doctor` | Run `agy` version, driver, MCP bridge, approval gate, handoff, log path, and session diagnostics |
| `/agy clear` | Clear bound Antigravity session mappings |
| `/agy tools [all\|codemode\|mcp\|none\|list\|hide <name>\|show <name>\|reset]` | Switch bridge tool mode or manage per-session hidden tools |
| `/agy steps [inline\|cards]` | Inspect or switch native ACP step rendering mode |
| `/agy handoff [digest\|sync]` | Inspect or switch cross-provider handoff mode |
| `/agy web [on\|off]` | Inspect or toggle `webTools` |
| `/agy background [on\|off]` | Inspect or toggle `backgroundWatch` |
| `/agy subagents` | Show the active/recent subagent roster observed on ACP turns |
| `/agy logs` | Show daily support log path and recent entries |
| `/agy auth` | Show `agy` Google sign-in instructions |
| `/agy account` | Show the active Antigravity account |
| `/agy quota` | Show remaining Antigravity model quota |
| `/agy artifacts [open <id\|name>]` | List or open artifacts in the active Antigravity conversation |
| `/agy tasks [tail <id>]` | List or tail background task logs in the active Antigravity conversation |

`/agy tools <mode>`, `/agy steps`, `/agy handoff`, `/agy web`, `/agy background` and the toggles in the `/agy` settings menu save to the global plugin settings, like `omp plugin config set`. When an `AGY_*` variable or the project's `.omp/plugin-overrides.json` still sets that key, the command says so and names the value that stays in effect. `webTools` and `askTool` register their tools when `omp` starts, so a change to them takes effect on the next start.
