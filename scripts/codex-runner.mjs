#!/usr/bin/env node
// codex-runner.mjs — the Codex-for-Antigravity companion runtime.
//
// Drives the `codex` CLI (`codex exec`) on behalf of the Antigravity Gemini agent:
//   setup                check the codex CLI is installed + authenticated
//   review               read-only code review (defaults to gpt-6.2-sol, effort=high)
//   adversarial-review   design-challenging review (defaults to gpt-6.2-sol, effort=high)
//   task                 delegate coding/diagnosis (defaults to gpt-6.3-astra, effort=high)
//   status / result / cancel   manage foreground & background jobs
//   config               inspect or update models, effort, transport, and anti-defensive mode
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  buildCodexArgs,
  codexVersion,
  createJsonlAccumulator,
  parseCodexJsonl,
  providerEnv,
  runCodex
} from "./lib/codex.mjs";
import { describeReviewTarget, isGitRepo } from "./lib/git.mjs";
import {
  createJob,
  elapsed,
  listJobs,
  newJobId,
  paths,
  pidAlive,
  readMeta,
  resumeSession,
  updateMeta
} from "./lib/jobs.mjs";
import {
  ALLOWED_EFFORTS,
  ALLOWED_MODELS,
  ALLOWED_TRANSPORT_MODES,
  ANTI_DEFENSIVE_INSTRUCTIONS,
  loadSettings,
  resolveTransportMode,
  saveSettings
} from "./lib/settings.mjs";
import { detectWsFallback, recordWsFailure, resolveTransportPlan } from "./lib/transport.mjs";

import {
  activeSecrets, executionEnv, loadProviders, publicProviders, redactSecrets, resolveProvider,
  resolveRoute, setDefaultProvider, setProviderKey, testProviderConnection
} from "./lib/providers.mjs";

const __filename = fileURLToPath(import.meta.url);
const CWD = process.cwd();

const ADVERSARIAL_PREAMBLE = [
  "Perform an ADVERSARIAL design review of the changes below.",
  "Do not just list implementation defects — challenge the approach itself.",
  "Interrogate: Is this the right design? What assumptions does it depend on, and which are unstated or fragile?",
  "Where could it fail under real-world conditions (auth, data loss, rollback, races, reliability, scale)?",
  "Would a simpler or safer alternative have been better? Name the tradeoff.",
  "Cite specific files/lines. End with a one-paragraph verdict on whether the direction is sound.",
  ""
].join("\n");

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

function tokenize(raw) {
  if (!raw) return [];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

function parseFlags(tokens, valueFlags = []) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("--")) {
      const eqIdx = t.indexOf("=");
      if (eqIdx !== -1) {
        flags[t.slice(2, eqIdx)] = t.slice(eqIdx + 1);
      } else {
        const name = t.slice(2);
        if (valueFlags.includes(name)) {
          flags[name] = tokens[++i] ?? "";
        } else {
          flags[name] = true;
        }
      }
    } else {
      rest.push(t);
    }
  }
  return { flags, rest };
}

// ---------------------------------------------------------------------------
// setup & config
// ---------------------------------------------------------------------------

async function cmdSetup(tokens) {
  const { flags } = parseFlags(tokens, ["provider"]);
  const provider = resolveProvider(flags.provider);
  const version = codexVersion();
  const connection = version.available ? await testProviderConnection(provider.id) : { ok: false, error: version.detail };
  const settings = loadSettings();
  const allowedModels = provider.models?.map(m => m.alias) ?? ALLOWED_MODELS;
  const report = { tool: "codex", available: version.available, version: version.version, provider: provider.id,
    ready: connection.ok, loggedIn: connection.ok, detail: connection.error, connection, allowedModels, settings };
  if (!version.available) report.fix = "Install Codex with npm install -g @openai/codex.";
  print(flags.json ? JSON.stringify(report, null, 2) + "\n" : [
    "## Codex setup", "- Codex CLI: " + (version.version ?? version.detail),
    "- Provider: " + provider.label, "- Models: " + allowedModels.join(", "),
    "- Ready: " + (connection.ok ? "✅" : connection.error), report.fix
  ].filter(Boolean).join("\n") + "\n");
  return connection.ok ? 0 : 1;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function readKey() {
  if (!process.stdin.isTTY) return (await readStdin()).trim();
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  const controller = new AbortController();
  terminal.once("SIGINT", () => controller.abort());
  process.stderr.write("API key (hidden): ");
  try {
    return await terminal.question("", { signal: controller.signal });
  } finally {
    terminal.close();
    process.stderr.write("\n");
  }
}

async function cmdProvider([action, id]) {
  if (action === "list") {
    const registry = loadProviders();
    print(JSON.stringify({ defaultProvider: registry.defaultProvider, providers: publicProviders(registry) }, null, 2) + "\n");
  } else if (action === "set-default") {
    print("Default provider: " + setDefaultProvider(id) + "\n");
  } else if (action === "set-key" && id) {
    setProviderKey(id, await readKey());
    print("API key saved.\n");
  } else {
    throw new Error("Usage: provider list | set-key <id> (key on stdin) | set-default <id>");
  }
  return 0;
}

function cmdConfig(tokens) {
  const { flags } = parseFlags(tokens, ["task-model", "review-model", "effort", "transport", "anti-defensive", "remote-host", "merge-remote"]);
  try {
    const patch = {};
    if (flags["task-model"]) patch.taskModel = flags["task-model"];
    if (flags["review-model"]) patch.reviewModel = flags["review-model"];
    if (flags.effort) patch.defaultEffort = flags.effort;
    if (flags.transport) patch.transportMode = flags.transport;
    if (flags["remote-host"]) patch.remoteHost = flags["remote-host"];
    if (flags["merge-remote"]) patch.mergeRemote = ["on", "true"].includes(flags["merge-remote"]);
    if (flags["anti-defensive"] !== undefined) {
      const v = String(flags["anti-defensive"]).toLowerCase();
      patch.antiDefensive = !["off", "false", "0", "no"].includes(v);
    }
    const next = Object.keys(patch).length > 0 ? saveSettings(patch) : loadSettings();
    print(JSON.stringify({ allowedModels: ALLOWED_MODELS, allowedEfforts: ALLOWED_EFFORTS,
      allowedTransportModes: ALLOWED_TRANSPORT_MODES, settings: next }, null, 2) + "\n");
    return 0;
  } catch (err) {
    print(`Error: ${err.message}\n`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// review / adversarial-review
// ---------------------------------------------------------------------------

function cmdReview(kind, tokens) {
  const { flags, rest } = parseFlags(tokens, ["base", "scope", "provider", "model", "effort", "transport"]);
  const settings = loadSettings();
  const provider = resolveProvider(flags.provider);
  const { model, effort } = resolveRoute(provider, flags, settings.reviewModel, settings, "review");

  const focus = rest.join(" ").trim();
  const background = Boolean(flags.background);
  const scope = flags.scope || "auto";
  const base = flags.base || null;
  const antiDefensive = flags.raw || flags["no-anti-defensive"] ? false : settings.antiDefensive;

  if (!isGitRepo(CWD)) {
    print("Not inside a git repository — nothing for Codex to review.\n");
    return 1;
  }

  const target = describeReviewTarget(CWD, { base, scope });
  if (target.empty) {
    print(`No changes to review (${target.scope}: ${target.summary}).\n`);
    return 0;
  }

  let prompt = null;
  if (kind === "adversarial-review") {
    prompt = ADVERSARIAL_PREAMBLE + (focus ? `Extra focus from the user: ${focus}\n` : "");
  } else if (focus) {
    prompt = focus;
  }

  const id = newJobId(kind);
  const jobMeta = {
    id,
    kind,
    providerId: provider.id,
    providerLabel: provider.label,
    baseUrl: provider.baseUrl ?? null,
    mode: background ? "background" : "foreground",
    transportMode: resolveTransportMode(flags.transport, settings.transportMode),
    cwd: CWD,
    model,
    effort,
    sandbox: "read-only",
    antiDefensive,
    summary: `${kind} (${target.scope}${focus ? `: ${shorten(focus, 40)}` : ""})`
  };

  return startJob(jobMeta, {
    provider,
    kind: "review",
    cwd: CWD,
    prompt,
    model,
    effort,
    developerInstructions: antiDefensive ? ANTI_DEFENSIVE_INSTRUCTIONS : null,
    base: target.scope === "branch" ? target.base : null,
    uncommitted: target.scope !== "branch",
    json: true
  });
}

// ---------------------------------------------------------------------------
// task (rescue / delegation)
// ---------------------------------------------------------------------------

function cmdTask(tokens) {
  const { flags, rest } = parseFlags(tokens, ["provider", "model", "effort", "transport", "sandbox", "resume"]);
  const settings = loadSettings();
  const provider = resolveProvider(flags.provider);
  const { model, effort } = resolveRoute(provider, flags, settings.taskModel, settings, "task");

  const prompt = rest.join(" ").trim();
  if (!prompt) {
    print(
      "No task text provided. Usage: task [--provider <id|alias>] [--model <alias|id>] [--effort high|xhigh|max] [--transport ws-first|stream-only] [--background] [--write] [--resume <id>|--resume-last] [--raw] <prompt>\n"
    );
    return 1;
  }

  const background = Boolean(flags.background);
  const write = Boolean(flags.write);
  const sandbox = flags.sandbox || (write ? "workspace-write" : "read-only");
  const resumeId = resumeSession(flags, provider, CWD);
  const antiDefensive = flags.raw || flags["no-anti-defensive"] ? false : settings.antiDefensive;

  const id = newJobId("task");
  const jobMeta = {
    id,
    kind: "task",
    providerId: provider.id,
    providerLabel: provider.label,
    baseUrl: provider.baseUrl ?? null,
    mode: background ? "background" : "foreground",
    transportMode: resolveTransportMode(flags.transport, settings.transportMode),
    cwd: CWD,
    model,
    effort,
    sandbox,
    isResume: Boolean(resumeId),
    antiDefensive,
    summary: shorten(prompt)
  };

  return startJob(jobMeta, {
    provider,
    kind: "exec",
    cwd: CWD,
    prompt,
    model,
    effort,
    developerInstructions: antiDefensive ? ANTI_DEFENSIVE_INSTRUCTIONS : null,
    sandbox,
    resumeId,
    json: true,
    skipGitCheck: !isGitRepo(CWD)
  });
}

// ---------------------------------------------------------------------------
// foreground & background execution
// ---------------------------------------------------------------------------

async function startJob(jobMeta, options) {
  const { provider } = options;
  const transportPlan = resolveTransportPlan(provider, jobMeta.transportMode);
  const args = buildCodexArgs({ ...options, supportsWebsockets: transportPlan.supportsWebsockets });
  const env = executionEnv(provider);
  const invocation = { args, secrets: activeSecrets(), transportPlan };
  createJob({ ...jobMeta, transportPolicy: transportPlan.transportPolicy, fallbackObserved: false, fallbackReason: null });
  if (jobMeta.mode === "foreground") return executeForeground(jobMeta, env, invocation);

  // Hand off the frozen invocation over a private pipe. Job metadata only contains display fields.
  const child = spawn(process.execPath, [__filename, "__run-job", jobMeta.id], {
    detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"], env: providerEnv()
  });
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.stdin.once("error", reject);
      child.stdin.end(JSON.stringify({ ...invocation, apiKey: env.AG_CODEX_REQUEST_KEY }), resolve);
    });
  } catch (err) {
    updateMeta(jobMeta.id, { status: "failed", phase: "worker launch failed", finishedAt: new Date().toISOString() });
    throw err;
  }
  child.unref();
  print(`Started Codex ${jobMeta.kind} in the background.\n- Job ID: ${jobMeta.id}\n- Provider: ${provider.label}\n- Model: ${jobMeta.model} (effort=${jobMeta.effort})\n`);
  return 0;
}

async function executeJob(meta, env, { args, secrets, transportPlan }) {
  const p = paths(meta.id);
  updateMeta(meta.id, { status: "running", phase: "codex working", pid: process.pid });
  const stdout = [];
  const stderr = [];
  const acc = createJsonlAccumulator();
  let persistedSessionId = meta.sessionId || null;
  let fallbackReason = null;
  const log = fs.openSync(p.log, "w", 0o600);
  let code;
  try {
    code = await runCodex(args, { cwd: meta.cwd, env, timeoutMs: 55 * 60 * 1000, onLine(source, line) {
      const safe = redactSecrets(line, secrets);
      fs.writeSync(log, safe + "\n");
      // Codex owns the in-flight fallback. Only change transport for future jobs.
      if (!fallbackReason) {
        fallbackReason = detectWsFallback(source, line);
        if (fallbackReason) {
          if (transportPlan.supportsWebsockets) recordWsFailure(transportPlan.providerKey, fallbackReason);
          updateMeta(meta.id, { fallbackObserved: true, fallbackReason });
        }
      }
      if (source === "stdout") {
        stdout.push(safe);
        acc.push(safe);
        if (acc.info.sessionId && acc.info.sessionId !== persistedSessionId) {
          persistedSessionId = acc.info.sessionId;
          updateMeta(meta.id, { sessionId: persistedSessionId });
        }
      } else {
        stderr.push(safe);
      }
    } });
  } finally {
    fs.closeSync(log);
  }
  const raw = stdout.join("\n");
  const parsed = acc.finish();
  const body = redactSecrets(parsed.lastAgentMessage || raw || stderr.join("\n"), secrets).trim();
  fs.writeFileSync(p.output, body, { mode: 0o600 });
  const tokens = {
    input: parsed.inputTokens,
    cachedInput: parsed.cachedInputTokens,
    output: parsed.outputTokens,
    total: parsed.totalTokens
  };
  if (parsed.hasCacheWrite) tokens.cacheWrite = parsed.cacheWriteTokens;
  const finished = updateMeta(meta.id, {
    status: code === 0 ? "completed" : "failed", phase: code === 0 ? "done" : `codex exited ${code}`, exitCode: code,
    sessionId: parsed.sessionId || persistedSessionId, tokens, modifiedFiles: parsed.modifiedFiles, finishedAt: new Date().toISOString()
  });
  return { finished, code, body, stderr: stderr.join("\n") };
}

async function executeForeground(meta, env, invocation) {
  const { finished, code, body, stderr } = await executeJob(meta, env, invocation);
  const fields = [`provider=${meta.providerLabel}`, `model=${meta.model}`, `effort=${meta.effort}`,
    `sandbox=${meta.sandbox}`, `elapsed=${elapsed(finished)}`];
  if (finished.tokens.total) fields.push(`tokens=${formatCompactTokens(finished.tokens.total)}`);
  if (finished.sessionId) fields.push(`session=${finished.sessionId}`);
  if (finished.modifiedFiles.length) fields.push(`files=${finished.modifiedFiles.join(",")}`);
  print(`[codex ${meta.kind} | ${fields.join(" | ")}]\n\n${body}\n`);
  if (code && stderr && stderr !== body) print(stderr + "\n");
  return code;
}

async function runJob(id) {
  const meta = readMeta(id);
  const { apiKey, ...invocation } = JSON.parse(await readStdin());
  await executeJob(meta, providerEnv(apiKey), invocation);
  return 0;
}

// ---------------------------------------------------------------------------
// status / result / cancel
// ---------------------------------------------------------------------------

function cmdStatus(tokens) {
  const { flags, rest } = parseFlags(tokens, ["timeout-ms"]);
  const id = rest[0];

  if (id) {
    const meta = readMeta(id);
    if (!meta) {
      print(`No Codex job found with ID \`${id}\`.\n`);
      return 1;
    }
    const lines = [
      `# Codex job ${id}`,
      ``,
      `- Kind: ${meta.kind} (${meta.mode || "background"})`,
      `- Model: ${meta.model || "default"} (effort=${meta.effort || "high"})`,
      `- Status: ${meta.status} (${meta.phase})`,
      `- Elapsed: ${elapsed(meta)}`,
      `- Tokens: ${meta.tokens?.total ? formatCompactTokens(meta.tokens.total) : "—"}`,
      `- Session: ${meta.sessionId || "—"}`,
      `- Summary: ${meta.summary ?? "—"}`
    ];
    if (meta.status === "completed" || meta.status === "failed") {
      lines.push(``, `Result: \`result ${id}\``);
    }
    print(lines.join("\n") + "\n");
    return 0;
  }

  const jobs = listJobs({ cwd: CWD, all: Boolean(flags.all) });
  if (jobs.length === 0) {
    print("No Codex jobs recorded yet.\n");
    return 0;
  }
  const rows = jobs
    .slice(0, 20)
    .map(
      (j) =>
        `| ${j.id} | ${j.kind} | ${j.model || "—"} | ${j.status} | ${elapsed(j)} | ${
          j.tokens?.total ? formatCompactTokens(j.tokens.total) : "—"
        } | ${j.summary ?? ""} |`
    )
    .join("\n");
  print(
    `| Job ID | Kind | Model | Status | Elapsed | Tokens | Summary |\n|---|---|---|---|---|---|---|\n${rows}\n`
  );
  return 0;
}

function cmdResult(tokens) {
  const { rest } = parseFlags(tokens);
  let id = rest[0];
  if (!id) {
    const jobs = listJobs({ cwd: CWD, all: true }).filter((j) => j.status === "completed" || j.status === "failed");
    if (jobs.length === 0) {
      print("No finished Codex jobs to show. Try `status --all`.\n");
      return 1;
    }
    id = jobs[0].id;
  }
  const meta = readMeta(id);
  if (!meta) {
    print(`No Codex job found with ID \`${id}\`.\n`);
    return 1;
  }
  if (meta.status === "running" || meta.status === "starting") {
    print(`Job \`${id}\` is still ${meta.status} (${elapsed(meta)}).\n`);
    return 0;
  }
  const p = paths(id);
  const body = fs.existsSync(p.output) ? fs.readFileSync(p.output, "utf8").trim() : "(no output captured)";
  const header = `[codex ${meta.kind} | id=${id} | status=${meta.status} | model=${meta.model || "—"} | effort=${
    meta.effort || "high"
  } | elapsed=${elapsed(meta)}${meta.sessionId ? ` | session=${meta.sessionId}` : ""}]`;
  print(`${header}\n\n${body}\n`);
  return meta.status === "completed" ? 0 : 1;
}

function cmdCancel(tokens) {
  const { rest } = parseFlags(tokens);
  let id = rest[0];
  if (!id) {
    const active = listJobs({ cwd: CWD, all: true }).filter((j) => j.status === "running" || j.status === "starting");
    if (active.length === 0) {
      print("No active Codex jobs to cancel.\n");
      return 0;
    }
    id = active[0].id;
  }
  const meta = readMeta(id);
  if (!meta) {
    print(`No Codex job found with ID \`${id}\`.\n`);
    return 1;
  }
  if (meta.pid && pidAlive(meta.pid)) {
    try {
      process.kill(meta.pid);
    } catch {
      /* already gone */
    }
  }
  updateMeta(id, { status: "cancelled", phase: "cancelled by user", finishedAt: new Date().toISOString() });
  print(`Cancelled Codex job \`${id}\`.\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// helpers + dispatch
// ---------------------------------------------------------------------------

function print(message) {
  process.stdout.write(redactSecrets(message));
}

function shorten(text, limit = 72) {
  const s = redactSecrets(String(text ?? "")).replace(/\s+/g, " ").trim();
  return s.length <= limit ? s : `${s.slice(0, limit - 1)}…`;
}

function formatCompactTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const tokens = rest.length === 1 ? tokenize(rest[0]) : rest;

  switch (command) {
    case "setup":
      return cmdSetup(tokens);
    case "provider":
      return cmdProvider(tokens);
    case "config":
      return cmdConfig(tokens);
    case "review":
      return cmdReview("review", tokens);
    case "adversarial-review":
      return cmdReview("adversarial-review", tokens);
    case "task":
      return cmdTask(tokens);
    case "status":
      return cmdStatus(tokens);
    case "result":
      return cmdResult(tokens);
    case "cancel":
      return cmdCancel(tokens);
    case "__run-job":
      return runJob(rest[0]);
    default:
      print(
        "Usage: codex-runner.mjs <setup|provider|config|review|adversarial-review|task|status|result|cancel> [args…]\n"
      );
      return 1;
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  print("Error: " + err.message + "\n");
  process.exitCode = 1;
}
