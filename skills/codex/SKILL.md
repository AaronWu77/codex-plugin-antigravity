---
name: codex
description: Single-shot collaboration with OpenAI Codex across ChatGPT and configured API providers for deep debugging, code implementation, code review, adversarial design critique, and quota/usage monitoring. Activate whenever the user asks to use Codex, review with Codex, delegate a task to Codex, check Codex quota/usage, or get a second opinion.
---

# Gemini × Codex Collaboration Skill

Use **OpenAI Codex** as a specialized engineering sub-model alongside Gemini for **single-shot delegation, reviews, and quota checks**. All CLI invocations go through the bundled Node runner (`codex-runner.mjs`), while live quota/token monitoring is available via the plugin's **`codex_dashboard`** MCP UI tool.

```bash
RUNNER="$HOME/.gemini/config/plugins/codex/scripts/codex-runner.mjs"
node "$RUNNER" <command> [args…]
```

> **Scope boundary**: This skill is strictly for single-shot Codex delegation, reviews, and quota monitoring. Do **not** launch a multi-agent swarm from this skill — multi-agent Codex orchestration is only started when the user explicitly invokes `/codex-swarm` (while `/swarm` remains Antigravity's native Gemini Swarm).

## 1. Provider and Model Routing

Pass `--provider <id|alias>` to `task`, `review`, `adversarial-review`, or `setup` to select the destination for that invocation. Omitting it uses the saved default. A new installation routes to `chatgpt` (alias `pro`).

Use the monitor’s **新增线路** to configure an API destination, credentials, protocol, retry policy, and model catalog. Each row maps a local alias to an upstream model ID and supplies its reasoning effort. For example, after configuring a provider named `team` with model alias `fast`, run `node "$RUNNER" review --provider team --model fast`. The monitor’s **查看线路** selects which usage to display. **设为默认** changes routing for future invocations.

ChatGPT supports the following models:

| Model | Shorthand | Default Role | When Gemini Should Pick It |
|---|---|---|---|
| **`gpt-6.3-astra`** | `astra` | Default for `task` | Complex bug root-cause analysis, multi-step feature implementation, tricky refactors |
| **`gpt-6.2-sol`** | `sol` | Default for `review` & `adversarial-review` | Fast independent code review, design challenge, or quick bounded checks (`--model sol`) |

- **Reasoning effort (`--effort`)**: Overrides the catalog effort or ChatGPT setting, defaulting to **`high`** (`low` \| `medium` \| `high` \| `xhigh` \| `max`). Raise to `xhigh` or `max` for subtle concurrency/architecture bugs. **Never** proactively pass `--effort low` for subagents or tasks unless the user explicitly asks for lower effort.
- **Anti-defensive mode**: Enabled by default in the runner (suppresses speculative `try/catch`, redundant internal null guards, dead compat shims, and hedging prose). Pass `--raw` only if the user explicitly wants unmodified defaults.

## 2. Commands & Flags

| User / Orchestrator Intent | Runner Command |
|---|---|
| Check CLI & auth setup | `node "$RUNNER" setup [--provider <id\|alias>] [--json]` |
| View / change default routing | `node "$RUNNER" config [--task-model astra\|sol] [--review-model sol\|astra] [--effort high] [--anti-defensive on\|off]` |
| Read-only code review | `node "$RUNNER" review [--provider <id\|alias>] [--base <ref>] [--scope auto\|uncommitted\|branch] [--model <alias>] [--effort high] [--raw] [--background]` |
| Adversarial design critique | `node "$RUNNER" adversarial-review [--provider <id\|alias>] [--base <ref>] [--scope auto\|uncommitted\|branch] [--model <alias>] [--effort high] "<specific risk focus>"` |
| Delegate diagnosis / coding | `node "$RUNNER" task [--provider <id\|alias>] [--write] [--model astra\|sol] [--effort high] [--raw] [--background] "<prompt>"` |
| Continue a prior Codex session | `node "$RUNNER" task [--provider <id\|alias>] --resume <session-id> [--write] "<follow-up>"` (or `--resume-last`) |
| Manage jobs | `node "$RUNNER" status [job-id] [--all]` / `result [job-id]` / `cancel [job-id]` |

## 3. User Slash Commands

Users can invoke dedicated Codex entrypoints directly from the `/` menu:

| Slash Command | Purpose |
|---|---|
| `/codex-review` | Read-only git diff review via `codex-runner.mjs review`, returning verbatim stdout. |
| `/codex-adversarial` | Read-only adversarial design review via `codex-runner.mjs adversarial-review`, with optional focus prompt. |
| `/codex-rescue` | Delegate a bounded coding or root-cause task through the `codex-rescue` subagent (`--write`, `--resume`, `--background`, etc.). |
| `/codex-swarm` | User-only multi-agent **Codex Swarm** coordinator running parallel Codex workers on Antigravity's native Swarm board. |

## 4. Execution Best Practices

1. **Foreground vs Background**:
   - Short read-only checks or small diffs → run foreground.
   - Any `--write` task or deep multi-file investigation (typically 1–3 min) → pass `--background`, report the Job ID, or monitor with `status` / `result`.
2. **State Known Invariants Upfront (Anti-Defensive)**:
   - Before calling `task`, shape a tight prompt (see `gpt-5-prompting`): name target files, exact error output, and **internal invariants Codex can trust** so it writes clean, direct code without defensive clutter.
3. **Preserve Output & Session ID**:
   - Every run prints a compact header `[codex task | model=... | effort=... | session=<id>]` followed by Codex's verbatim output. Keep `session=<id>` if follow-up turns are needed, and present Codex's findings faithfully without silently rewriting them.
4. **Quota & Recent Requests UI**:
   - When the user asks about Codex quota (`7d` / `5h`), token consumption, or recent requests, call the `codex_dashboard` MCP tool (or point them to the **Codex** entry in the Left Sidebar / Right Side Pane).
