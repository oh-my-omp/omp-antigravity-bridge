# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [0.4.0] - 2026-12-30

### Breaking Changes

- Removed agy's access to `omp` tools and skills, with the `bridgeTools` and `leanAgent` settings and `direct-tools.txt`.
- Removed the approval gate, with the `approvalsGateMode`, `approvalsMode` and `readOnly` settings; agy's permission requests are approved at once.
- Removed `agy_web_search` and `agy_read_url`, with the `webTools` setting.
- Removed the `/agy` command; change settings in `/settings` → Plugins or with `omp plugin config`.

### Added

- Added the `agy` agent, so `task` and `fork_task` can give work to Antigravity as a subagent. It needs the `@omp-antigravity-bridge` role bound to an `antigravity/…` model and is refused otherwise.
- Added two-way messages between `omp` agents and agy: messages from the agent that started it reach agy while it works, and agy answers with `SendMessage`.
- Added `AskOmp`, an MCP server that lets agy ask a separate `omp` process and continue the conversation.

### Changed

- `AskAntigravity` and `AskOmp` now tell the calling model to state the current facts with sources, what is wanted, what depends on the answer, the risks and its own doubts, without options, a preferred answer or a leading question.
- Updated the shared copy of `host-stub.ts` to oh-my-omp/shared@c96d107.

## [0.3.2] - 2026-12-26

### Changed

- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@afd2c4e.

## [0.3.1] - 2026-12-26

### Changed

- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@b91d813.

## [0.3.0] - 2026-12-23

### Added

- Added `help://` topics for AskAntigravity, agy_web_search, and agy_read_url with on-demand usage guidance
- Added the verification help topic for agy_web_search and agy_read_url

### Changed

- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@cdfac9e.
- Changed tool descriptions to one short purpose sentence plus a topic index

## [0.2.1] - 2026-12-15

### Changed

- Settings are declared in `package.json` with their `enum` choices and `AGY_*` variables, `debug` included, so `omp plugin config` lists and validates them.
- `/agy tools <mode>`, `/agy steps`, `/agy handoff`, `/agy web`, `/agy background` and the `/agy` settings menu save to `omp`'s global plugin settings instead of lasting one session, and say so when an `AGY_*` variable or the project's `.omp/plugin-overrides.json` keeps another value.
- Support files follow `omp`'s agent directory (`PI_CODING_AGENT_DIR` or an `omp` profile); `OMP_AGENT_DIR` is no longer read.

### Fixed

- Invalid setting values and unreadable plugin settings are logged as warnings instead of being ignored silently.

## [0.2.0] - 2026-12-14

### Added

- Native oh-my-omp Antigravity (`agy acp`) model provider (`antigravity/*`) with full effort/thinking support, live model catalog discovery, `leanAgent` mode, and accurate `usage.contextTokens` tracking.
- Localhost Streamable HTTP MCP tool bridge with per-session route tokens, round-trip execution through OMP's native tool loop, slow-call escalation/polling (`bridge_poll_result`), `activate_skill`, per-session tool hiding, and `direct-tools.txt` overrides.
- Fail-closed native approval gate (`antigravity_native_approval`) wrapped with `omompTool`, `PreToolUse` hook merging into private ACP homes, session `ctx.cwd` target keys, concurrent dialog lock, and OMP `tools.approvalMode` / `tools.approval` / `tools.restrictedFolders` integration.
- Self-gating G1 context digest and full `handoff: "sync"` mode with 96 KB text / 3 MiB image budgeting, `prompt-append.md`, compaction rotation, staged-home path canonicalization, mid-session model-switch handoff toast, and retry-resume recovery.
- Native background task watcher (`backgroundWatch`) with `/reload` re-arming, subagent roster (`/agy subagents`), 14-day rotated daily NDJSON support logs (`/agy logs`), live footer usage status, and first-run `agy` CLI setup/version checker.
- Native JSX card renderers, inline thinking step traces, complete `/agy` command suite, full-parameter `AskAntigravity` (`mode`, `effort`, `digest`, `includeContext`, `background`), and opt-in verified `agy_web_search` / `agy_read_url` tools.
