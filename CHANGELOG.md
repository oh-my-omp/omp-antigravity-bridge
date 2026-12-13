# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added

- Native oh-my-omp Antigravity (`agy acp`) model provider (`antigravity/*`) with full effort/thinking support, live model catalog discovery, and accurate `usage.contextTokens` tracking.
- Localhost Streamable HTTP MCP tool bridge with per-session route tokens, round-trip execution through OMP's native tool loop, slow-call escalation/polling (`bridge_poll_result`), and `activate_skill` catalog exposure.
- Fail-closed native approval gate (`antigravity_native_approval`) wired through `omompTool`, session `ctx.cwd` target keys, and OMP's `tools.approvalMode` / `tools.approval` / `tools.restrictedFolders`.
- Self-gating context digest with 96 KB ACP message budgeting, compaction rotation, staged-home path canonicalization, and retry-resume recovery.
- Native JSX card renderers, inline thinking step traces, `/agy` command suite, and `AskAntigravity` one-shot delegation tool.
