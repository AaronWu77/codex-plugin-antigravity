# Changelog

All notable changes to `codex-plugin-antigravity` are documented in this file.

## [0.2.0] - 2026-12-03

### Added
- **Codex Monitor MCP Dashboard (`mcp/`)**: Live sidebar/app UI built with `@modelcontextprotocol/ext-apps`, featuring 5h/7d rate-limit capsules, reset-voucher tracking, today/7d/total token counters, and expandable recent request logs.
- **Multi-Provider Routing (`scripts/lib/providers.mjs`)**: Support for ChatGPT OAuth (`gpt-6.3-astra`, `gpt-6.2-sol`) alongside custom OpenAI-compatible API providers, encrypted credential storage, connection probing, and model discovery.
- **Remote SSH Usage Aggregation (`scripts/lib/usage.mjs`)**: Optional SSH pull (`--remote-host`) unifying remote `state_5.sqlite` and plugin jobs with automatic offline reconnection polling (`10s` interval) when the remote host is rebooting or temporarily unreachable.
- **Anti-Defensive Prompting (`skills/gpt-5-prompting/`)**: Configurable `antiDefensive` mode and routing controls persisted in `${CODEX_HOME:-~/.codex}/antigravity-plugin/settings.json`.

### Fixed
- **Windows `codex exec` Exit Hang**: Switched child stdin to closed pipe (`child.stdin.end()`) with a `10s` post-`turn.completed` safeguard so background/foreground tasks exit cleanly instead of stalling.
- **Zero-Token & Duplicate Request Cards**: Early persistence of `sessionId` on `thread.started`, rollout `.jsonl` tail fallback for running/failed jobs, `sessionId` recovery from `codex.log`, and `cache_write_input_tokens` passthrough.

## [0.1.0] - Upstream Baseline

- Initial `codex-runner.mjs` CLI, `codex` / `codex-cli-runtime` skills, `codex-rescue` subagent, and `/codex:*` slash commands from [`vacuityv/codex-plugin-antigravity`](https://github.com/vacuityv/codex-plugin-antigravity).
