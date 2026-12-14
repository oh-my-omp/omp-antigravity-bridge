# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [0.2.0] - 2026-12-14

### Added

- Native oh-my-omp Antigravity (`agy acp`) model provider (`antigravity/*`) with full effort/thinking support, live model catalog discovery, `leanAgent` mode, and accurate `usage.contextTokens` tracking.
- Localhost Streamable HTTP MCP tool bridge with per-session route tokens, round-trip execution through OMP's native tool loop, slow-call escalation/polling (`bridge_poll_result`), `activate_skill`, per-session tool hiding, and `direct-tools.txt` overrides.
- Fail-closed native approval gate (`antigravity_native_approval`) wrapped with `omompTool`, `PreToolUse` hook merging into private ACP homes, session `ctx.cwd` target keys, concurrent dialog lock, and OMP `tools.approvalMode` / `tools.approval` / `tools.restrictedFolders` integration.
- Self-gating G1 context digest and full `handoff: "sync"` mode with 96 KB text / 3 MiB image budgeting, `prompt-append.md`, compaction rotation, staged-home path canonicalization, mid-session model-switch handoff toast, and retry-resume recovery.
- Native background task watcher (`backgroundWatch`) with `/reload` re-arming, subagent roster (`/agy subagents`), 14-day rotated daily NDJSON support logs (`/agy logs`), live footer usage status, and first-run `agy` CLI setup/version checker.
- Native JSX card renderers, inline thinking step traces, complete `/agy` command suite, full-parameter `AskAntigravity` (`mode`, `effort`, `digest`, `includeContext`, `background`), and opt-in verified `agy_web_search` / `agy_read_url` tools.
- Settings through `omp`'s plugin settings: every key declared in `package.json` with its `enum` choices and `AGY_*` variable (including `debug`), `/agy` switches saved through `omp`'s plugin manager, invalid or unreadable settings logged as warnings, and support files kept in `omp`'s agent directory.
