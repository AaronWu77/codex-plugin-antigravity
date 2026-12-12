<div align="center">

<img src="assets/logo.svg" width="88" height="88" alt="Codex Plugin Logo" />

# Codex Plugin for Antigravity

**Collaborate with OpenAI Codex (`gpt-6.3-astra` & `gpt-6.2-sol`) directly inside Google Antigravity**

**English (Current)** | [简体中文](./docs/README.zh-CN.md)

Task Delegation · Read-Only & Adversarial Code Review · Live MCP Quota & Token Monitor · Multi-Provider Routing · SSH Remote Usage Merge

[**Changelog**](./CHANGELOG.md) · [**Attribution (NOTICE)**](./NOTICE) · [**Releases**](https://github.com/AaronWu77/codex-plugin-antigravity/releases) · [**Issues**](https://github.com/AaronWu77/codex-plugin-antigravity/issues)

<p>
  <img src="https://img.shields.io/badge/Version-0.2.0-0f172a?style=flat-square" alt="Version 0.2.0" />
  <img src="https://img.shields.io/badge/Node-%3E%3D22.0.0-1e293b?style=flat-square" alt="Node >= 22.0.0" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-1e293b?style=flat-square" alt="Platform" />
  <a href="https://github.com/AaronWu77/codex-plugin-antigravity/actions"><img src="https://img.shields.io/github/actions/workflow/status/AaronWu77/codex-plugin-antigravity/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-2563eb?style=flat-square" alt="License: MIT" /></a>
  <a href="./NOTICE"><img src="https://img.shields.io/badge/Upstream-vacuityv%2Fcodex--plugin--antigravity-8b5cf6?style=flat-square" alt="Upstream Attribution" /></a>
</p>

</div>

> **Non-Affiliation & Trademark Disclaimer**
>
> **This is an independent open-source project and is not affiliated with or endorsed by Google LLC or OpenAI.**
> References to "Antigravity", "OpenAI", and "Codex" are strictly for compatibility and descriptive purposes.

---

## Highlights

- **Codex Monitor MCP Dashboard (`mcp/`)**: Interactive side-pane dashboard (`codex_dashboard`) displaying 5h/7d quota capsules, reset vouchers, today/7d/total token consumption, and expandable recent request cards with `Input / Output / Cache W / Cache R` breakdowns.
- **Anti-Defensive Task & Review Delegation**: Ask Antigravity in natural language (or `/codex:*` commands on `agy` CLI) to run read-only reviews, adversarial design critiques, or `--write` implementation tasks via `codex exec`.
- **Multi-Provider Support**: Works out of the box with ChatGPT OAuth (`gpt-6.3-astra` / `gpt-6.2-sol`) and custom OpenAI-compatible API providers with local secret redaction.
- **SSH Remote Usage Merge + Auto-Polling**: Optionally aggregate usage from a remote Linux dev host (`config --remote-host <ssh-host>`). When the remote host is offline or rebooting, the dashboard automatically polls every `10s` until reconnected.
- **Reliable Job Tracking**: Persists `sessionId` on `thread.started`, falls back to rollout `.jsonl` tail metrics for running/failed jobs, deduplicates `WS` vs. local plugin cards, and prevents Windows `codex exec` stdin exit hangs.

---

## Requirements

- **OpenAI Codex CLI**: `npm install -g @openai/codex` (signed in via `codex login` or configured API provider)
- **Node.js**: `>= 22.0.0`
- **Google Antigravity**: Desktop / IDE / `agy` CLI

---

## Installation

### Option A: Antigravity Desktop 2.0 / IDE (Global — Recommended)

Clone directly into Antigravity's global plugins directory and install runtime dependencies (`npm ci` is required for the MCP Monitor server):

**Windows PowerShell:**

```powershell
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git "$env:USERPROFILE\.gemini\config\plugins\codex"
Set-Location "$env:USERPROFILE\.gemini\config\plugins\codex"
npm ci
```

**macOS / Linux:**

```bash
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git ~/.gemini/config/plugins/codex
cd ~/.gemini/config/plugins/codex
npm ci
```

Reload or restart Antigravity (`Ctrl + R` / `Cmd + R`), then run `/skills` to confirm **`codex`** is active across all workspaces.

### Option B: `agy` CLI

```bash
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git
cd codex-plugin-antigravity
npm ci
agy plugin install .
agy plugin list
```

### Option C: Single Workspace Only

```bash
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git /path/to/your/project/.agents/plugins/codex
cd /path/to/your/project/.agents/plugins/codex
npm ci
```

### Verify Setup

In Antigravity, ask **"check if Codex is set up"**, or run in terminal:

```bash
node scripts/codex-runner.mjs setup
```

---

## Codex Sandbox & Permissions

`codex-runner.mjs` drives `codex exec` non-interactively without `--dangerously-bypass-approvals-and-sandbox`:

- **Default (`read-only`)**: `review`, `adversarial-review`, and `task` (without `--write`) run in `-s read-only`. Codex can inspect files and run read-only checks, but cannot modify files.
- **File Edits (`--write` / `workspace-write`)**: Passing `--write` switches to `-s workspace-write`. Writes are strictly scoped to the current working directory (`cwd`); attempts to write outside `cwd` (e.g., `~/.gemini/` or another repository) will be blocked by the Codex sandbox unless `cwd` is set to that directory.
- **Trusted Full Access (`--sandbox danger-full-access`)**: If a task requires network access (e.g., installing packages) or cross-directory writes in a trusted environment, pass `--sandbox danger-full-access` explicitly.
- **Non-Git & Windows Behavior**: Outside a Git repository, `codex-runner.mjs` automatically passes `--skip-git-repo-check`. On Windows, `stdin` is closed immediately and a `10s` post-`turn.completed` safeguard prevents `codex exec` from hanging on exit.

---

## Quick Usage

| Intent in Antigravity | Underlying Runner / Tool |
|---|---|
| Open the quota & token monitor | MCP tool `codex_dashboard` |
| Check Codex CLI & auth status | `node scripts/codex-runner.mjs setup` |
| Read-only code review | `node scripts/codex-runner.mjs review [--base main]` |
| Adversarial design review | `node scripts/codex-runner.mjs adversarial-review` |
| Delegate diagnosis or edits | `node scripts/codex-runner.mjs task [--write] [--background] "<prompt>"` |
| Configure remote SSH host | `node scripts/codex-runner.mjs config --remote-host <host> --merge-remote on` |

All local settings, credentials, and job logs are stored strictly on your machine under `${CODEX_HOME:-~/.codex}/antigravity-plugin/`.

---

## Development & Tests

```bash
npm ci
npm run build:ui   # Bundles mcp/ui/* into mcp/dist/dashboard.html
npm run check      # Syntax-checks all runtime & MCP scripts
npm test           # Runs node --test tests/*.test.mjs
```

---

## Acknowledgements

Special thanks to the open-source authors and contributors whose work made this plugin possible:

- **[`vacuityv/codex-plugin-antigravity`](https://github.com/vacuityv/codex-plugin-antigravity)** — for creating the original Antigravity Codex plugin, runner architecture, skills, and slash commands.
- **[`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc)** — for pioneering the Codex agent integration pattern.

See [`NOTICE`](./NOTICE) and [`LICENSE`](./LICENSE) for full attribution and MIT License details.
