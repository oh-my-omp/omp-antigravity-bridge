# omp-antigravity-bridge

English | [简体中文](README.zh-CN.md)

Connects Google Antigravity (`agy`) and `omp`: `agy` works as an `omp` subagent or as the model of a session, the two exchange messages, and each can ask the other for help. Neither side gets the other's native tools.

## Mechanisms

**agy as a subagent**

- **The `agy` agent** — Does: adds an agent named `agy` that runs an assignment on an Antigravity model with agy's own tools and shows up in the Agent Hub like any other subagent. When: `task` or `fork_task` names `agy` as the agent. Example: `task` with `{"name": "AgyOne", "agent": "agy", "task": "…"}`.
- **Model binding** — Does: takes the model from the `@omp-antigravity-bridge` role and refuses the spawn when that role is unbound or bound to another provider's model. When: before an `agy` subagent starts. Example: `The agy agent has no Antigravity model configured (resolved to: @omp-antigravity-bridge).`
- **Messages to agy** — Does: puts a message from the agent that started it into agy's running turn, without cancelling what agy is doing; a message to a finished `agy` agent wakes it with its conversation intact. When: an `omp` agent writes to `agent://<id>`. Example: a code word sent while agy runs `sleep 45` is used in the file agy writes afterwards.
- **Messages from agy (`SendMessage`)** — Does: sends a message from agy to an `omp` agent, and reports an error when it cannot be delivered. When: agy calls `SendMessage` of the `omp` MCP server, which every Antigravity session gets. Example: `{"to": "Main", "message": "READY-41"}`.
- **Results (`SubmitResult`)** — Does: hands agy's result to the agent that started it when the turn ends. When: agy calls `SubmitResult` in a subagent session. Example: `{"data": {"report": "…"}}` arrives as the result of the `task` call.

**Asking the other side**

- **What a prompt must say** — Does: tells the calling model to write the current facts with their sources, what is wanted, what depends on the answer, the risks and its own doubts, without options, a preferred answer or a leading question. The text is not checked. When: a model reads the `prompt` parameter of `AskAntigravity` or `AskOmp`. Example: a prompt about lost sessions names the losses and the constraints, but not the fixes listed in the project's notes.
- **`AskAntigravity`** — Does: gives a self-contained task to a separate agy run and returns the answer; `plan` asks agy to review only, `conversationId` continues an earlier run, `includeContext` shares the conversation and `background` returns at once. When: an `omp` model calls it; refused while the session itself runs on an Antigravity model. Example: `help://AskAntigravity/modes` and `help://AskAntigravity/runs` hold the details the model reads before such a call.
- **`AskOmp`** — Does: an MCP server for agy that starts a separate `omp` process in the workspace and returns its answer; it is not connected to any `omp` session already running. When: agy calls `AskOmp`, and `AskOmpResult` when the answer takes longer than 150 seconds. Example: `{"prompt": "…", "model": "anthropic/claude-haiku-5-5"}`; passing the returned id as `conversation` continues it.

**agy as the session model**

- **The `antigravity` provider** — Does: offers the Antigravity models with their thinking levels in `/model` and keeps one agy conversation per session. When: a session uses an `antigravity/…` model. Example: `omp --model antigravity/gemini-4-hydrogen`.
- **Context handoff** — Does: gives agy the turns it did not take part in, as a digest (`digest`) or as the history within 96 KB of text and 3 MiB of images (`sync`). When: a session switches to an Antigravity model, or after compaction. Example: `handoff` set to `sync`.
- **Background task wake** — Does: wakes the model when a background task that agy started has ended, also after `/reload` and `/resume`. When: an agy turn ends with a background task still running. Example: `backgroundWatch` set to `false` turns it off.
- **agy's steps on screen** — Does: shows the tools agy uses in the thinking text (`inline`) or as cards (`cards`), with an estimate of token use in the footer. When: agy uses a tool. Example: ``✓ run_command `sleep 45` ``.

## Permissions

agy's permission requests are approved at once, and `AskOmp` runs `omp` with `--approval-mode yolo`. Both sides edit files and run commands without asking.

## Requirements

- [`omp`](https://github.com/oh-my-omp)
- `agy` 1.5.3 or later, signed in with `agy login`

## Installation

```sh
omp plugin install git+https://github.com/oh-my-omp/omp-antigravity-bridge.git#release
```

To use the `agy` agent, open `/model`, choose "+ New role", name it `omp-antigravity-bridge` and bind it to an `antigravity/…` model.

To give agy `AskOmp`, add the server to agy once; every agy session can then use it:

```sh
agy mcp add --env BUN_BE_BUN=1 ask-omp -- omp ~/.omp/plugins/node_modules/omp-antigravity-bridge/src/ask-omp/server.ts
```

## Settings

Change them in `/settings` → Plugins or with `omp plugin config set omp-antigravity-bridge <key> <value>`. A project can override them in `.omp/plugin-overrides.json` (`{"settings": {"omp-antigravity-bridge": {…}}}`), and the environment variable wins over both.

| Setting | Variable | Default | Description |
| --- | --- | --- | --- |
| `binary` | `AGY_BIN` | `""` | Path to `agy`; empty looks it up on `PATH` |
| `nativeSteps` | `AGY_NATIVE_STEPS` | `inline` | Show agy's steps in the thinking text (`inline`) or as cards (`cards`) |
| `digest` | `AGY_DIGEST` | `true` | Give agy a digest of turns it did not take part in |
| `handoff` | `AGY_HANDOFF` | `digest` | Context handoff: `digest` or `sync` |
| `systemPrompt` | `AGY_SYSTEM_PROMPT` | `true` | Forward `omp`'s rules and appended prompt to agy |
| `askTool` | `AGY_ASK_TOOL` | `true` | Offer `AskAntigravity`; takes effect at the next start |
| `backgroundWatch` | `AGY_BACKGROUND_WATCH` | `true` | Wake the model when agy's background tasks end |
| `turnTimeoutMin` | `AGY_TURN_TIMEOUT_MIN` | `15` | Longest agy turn, in minutes |
| `inactivityTimeoutMin` | `AGY_INACTIVITY_TIMEOUT_MIN` | `5` | Minutes without output before a turn is stopped |
| `acpSessionTimeoutMs` | `AGY_ACP_SESSION_TIMEOUT_MS` | `30000` | Time limit for opening an agy conversation, in milliseconds |
| `acpUsageEstimate` | `AGY_USAGE_ESTIMATE` | `estimate` | Show estimated token use in the footer: `estimate` or `off` |
| `defaultModel` | `AGY_DEFAULT_MODEL` | `gemini-4-hydrogen` | Model of `AskAntigravity` |
| `defaultThinking` | `AGY_DEFAULT_THINKING` | `medium` | Thinking level of `AskAntigravity`: `minimal`, `low`, `medium`, `high` or `xhigh` |
| `debug` | `AGY_DEBUG` | `false` | Log every event |

Two more files live in `antigravity-bridge/` under `omp`'s agent directory (`~/.omp/agent` by default):

- `prompt-append.md`: text added to the system prompt sent to agy.
- `logs/<YYYY-MM-DD>.ndjson`: logs of the last 14 days, with secrets removed.
