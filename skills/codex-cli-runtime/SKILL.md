---
name: codex-cli-runtime
description: Internal contract for invoking `codex-runner.mjs` (multi-provider model and effort routing, anti-defensive contract, session resume, and job tracking).
disable-slash-command: true
---

# Codex CLI Runtime Contract

All CLI calls go through one cross-platform Node entrypoint:

```bash
node "$HOME/.gemini/config/plugins/codex/scripts/codex-runner.mjs" <command> [args…]
```

## Commands

| Command | Purpose | Supported Flags |
|---|---|---|
| `provider list`, `provider set-key <id>`, `provider set-default <id>` | Inspect destinations, read an API key from stdin, or select the default | IDs and provider aliases are accepted |
| `setup [--json]` | Verify `codex` CLI, auth, and active defaults | `--json`, `--provider <id\|alias>` |
| `config` | Read or update persistent plugin defaults | `--task-model astra\|sol`, `--review-model sol\|astra`, `--effort low\|medium\|high\|xhigh\|max`, `--anti-defensive on\|off` |
| `review` | Read-only git diff review (default `gpt-6.2-sol`) | `--provider <id\|alias>`, `--base <ref>`, `--scope auto\|uncommitted\|branch`, `--model`, `--effort`, `--raw`, `--background` |
| `adversarial-review` | Design-challenging review (default `gpt-6.2-sol`) | Same as `review`; trailing text = focus |
| `task` | Coding or root-cause task (default `gpt-6.2-astra`) | `--provider <id\|alias>`, `--write`, `--sandbox`, `--model`, `--effort`, `--resume <session-id>`, `--resume-last`, `--raw`, `--background` |
| `status [job-id] [--all]` | Inspect foreground & background job history | `--all` |
| `result [job-id]` | Fetch final output of a completed job | Defaults to newest finished |
| `cancel [job-id]` | Terminate an active background job | Defaults to newest active |

## Invariants

- `--provider` selects the destination. The registry in `antigravity-plugin/providers.json` supplies the default. ChatGPT accepts `astra` and `sol`. API destinations use the aliases, upstream IDs, and efforts in their own model catalogs. Without `--model`, the runner tries the configured task or review model in that catalog, then uses its first entry. `--effort` overrides the selected effort.
- Use the monitor to create providers and discover models. Credentials live in `antigravity-plugin/credentials.json`. Codex receives the selected route through per-process configuration overrides.
- Resume uses the recorded session ID and checks its provider ID and base URL. Supply the original `--provider` when the default has changed.
- **Unified Job Tracking**: Both foreground and background invocations are recorded under `${CODEX_HOME:-~/.codex}/antigravity-plugin/jobs/` with provider ID, label, base URL, model, effort, elapsed time, token counts, and `sessionId`.
- **Anti-Defensive Default**: Unless `--raw` is passed (or turned off in `config`), the runner injects `developer_instructions` enforcing fail-fast internal invariants, surgical edits without dead shims, and concise non-hedging prose.
