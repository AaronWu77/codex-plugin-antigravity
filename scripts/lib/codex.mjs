// Resolve and invoke the Codex CLI (`codex exec` & `codex app-server`) for Antigravity.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { isCustomResponsesProvider } from "./transport.mjs";

/**
 * Resolve the codex binary. Honours CODEX_BIN, then PATH, then common
 * install locations. Returns the command string to spawn.
 */
export function resolveCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  // On Unix, non-login shells often omit ~/.npm-global/bin from PATH, exposing stale /usr/bin/codex.
  if (process.platform !== "win32") {
    const userBins = [
      path.join(os.homedir(), ".npm-global", "bin", "codex"),
      path.join(os.homedir(), ".local", "bin", "codex")
    ];
    for (const ub of userBins) {
      if (fs.existsSync(ub)) return ub;
    }
  }
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["codex"], {
    encoding: "utf8"
  });
  if (probe.status === 0 && probe.stdout.trim()) {
    if (process.platform === "win32") {
      const lines = probe.stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const exe = lines.find((p) => /\.exe$/i.test(p));
      const cmd = lines.find((p) => /\.(cmd|bat)$/i.test(p));
      return exe || cmd || lines[0];
    }
    return "codex";
  }
  const candidates = [
    path.join(os.homedir(), ".npm-global", "bin", "codex"),
    path.join(os.homedir(), ".local", "bin", "codex"),
    "/usr/local/bin/codex",
    "/opt/homebrew/bin/codex"
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "codex";
}

/**
 * Resolve how to spawn codex safely across platforms.
 * On Windows, npm installs a `codex.cmd` shim which Node's spawnSync/spawn
 * cannot execute directly without shell:true (which mangles multiline prompts).
 * Prefer invoking the underlying `@openai/codex/bin/codex.js` via Node directly.
 * @returns {{ cmd: string, prefixArgs: string[], shell: boolean }}
 */
export function resolveCodexCommand() {
  const bin = resolveCodexBin();
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const jsShim = path.join(path.dirname(bin), "node_modules", "@openai", "codex", "bin", "codex.js");
    if (fs.existsSync(jsShim)) {
      return { cmd: process.execPath, prefixArgs: [jsShim], shell: false };
    }
    throw new Error("Codex npm shim is missing. Reinstall @openai/codex or set CODEX_BIN to codex.exe.");
  }
  return { cmd: bin, prefixArgs: [], shell: false };
}

/** @returns {{ available: boolean, version: string|null, detail: string }} */
export function codexVersion() {
  const { cmd, prefixArgs, shell } = resolveCodexCommand();
  const result = spawnSync(cmd, [...prefixArgs, "--version"], { encoding: "utf8", shell });
  if (result.error || result.status !== 0) {
    return {
      available: false,
      version: null,
      detail: result.error ? String(result.error.message) : (result.stderr || "codex --version failed").trim()
    };
  }
  return { available: true, version: result.stdout.trim(), detail: result.stdout.trim() };
}

export function providerEnv(apiKey) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (["OPENAI_API_KEY", "OPENAI_ADMIN_KEY", "OPENAI_BASE_URL", "AG_CODEX_REQUEST_KEY", "CODEX_API_KEY"].includes(name.toUpperCase())) delete env[name];
  }
  if (apiKey) env.AG_CODEX_REQUEST_KEY = apiKey;
  return env;
}

export function providerArgs(provider, { supportsWebsockets } = {}) {
  if (!isCustomResponsesProvider(provider)) return ["-c", "model_provider=openai"];
  const id = "ag_" + provider.id;
  const fields = { name: provider.label, base_url: provider.baseUrl, wire_api: provider.wireApi,
    env_key: "AG_CODEX_REQUEST_KEY", requires_openai_auth: false };
  if (supportsWebsockets !== undefined) fields.supports_websockets = supportsWebsockets;
  if (provider.retryPolicy !== "default") {
    const retries = provider.retryPolicy === "none" ? 0 : 10;
    fields.request_max_retries = retries;
    fields.stream_max_retries = retries;
  }
  return ["-c", "model_provider=" + id, ...Object.entries(fields).flatMap(([key, value]) =>
    ["-c", "model_providers." + id + "." + key + "=" + JSON.stringify(value)])];
}

// One stdio JSON-RPC session. Closing the process releases outstanding reads on timeout.
export async function queryAppServer(provider, env, requests, timeoutMs = 8000) {
  const { cmd, prefixArgs, shell } = resolveCodexCommand();
  const child = spawn(cmd, [...prefixArgs, ...providerArgs(provider), "app-server"], {
    env, shell, windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
  const lines = readline.createInterface({ input: child.stdout });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const results = [];
      const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
      timer = setTimeout(() => reject(new Error("App-server timed out.")), timeoutMs);
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.on("close", () => reject(new Error(stderr.trim() || "App-server closed before responding.")));
      lines.on("line", line => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.id == null) return;
        if (msg.error) { reject(new Error(msg.error.message)); return; }
        if (msg.id === 1) {
          send("initialized", {});
          requests.forEach(([method, params], i) => send(method, params, i + 2));
          if (!requests.length) resolve([]);
        } else {
          results[msg.id - 2] = msg.result;
          if (Object.keys(results).length === requests.length) resolve(results);
        }
      });
      send("initialize", { clientInfo: { name: "antigravity-codex-monitor", version: "0.2.1" }, capabilities: {} }, 1);
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
  }
}

export async function probeAppServer(provider, env) {
  if (provider.auth === "chatgpt_oauth") {
    const [auth, models] = await queryAppServer(provider, env, [["account/read", { refreshToken: false }], ["model/list", {}]]);
    if (auth.account?.type !== "chatgpt") throw new Error("Sign in with ChatGPT using codex login.");
    if (!models.data?.length) throw new Error("App-server reported no models.");
  } else {
    await queryAppServer(provider, env, []);
  }
}

/**
 * Build the argv for a `codex exec` invocation.
 * @param {object} o
 * @param {object} o.provider
 * @param {boolean} [o.supportsWebsockets]
 * @param {"exec"|"review"} o.kind
 * @param {string} o.cwd
 * @param {string|null} [o.prompt]
 * @param {string|null} [o.model]
 * @param {string|null} [o.effort]
 * @param {string|null} [o.developerInstructions]
 * @param {"read-only"|"workspace-write"|"danger-full-access"} [o.sandbox]
 * @param {boolean} [o.json]
 * @param {string|null} [o.resumeId]
 * @param {string|null} [o.base]
 * @param {boolean} [o.uncommitted]
 * @param {boolean} [o.skipGitCheck]
 * @returns {string[]}
 */
export function buildCodexArgs(o) {
  const args = ["exec", ...providerArgs(o.provider, { supportsWebsockets: o.supportsWebsockets })];

  if (o.kind === "review") {
    args.push("review", "-c", `review_model=${JSON.stringify(o.model)}`);
  } else if (o.resumeId) {
    args.push("resume", o.resumeId);
  }

  if (o.model) {
    args.push("-m", o.model);
  }
  if (o.effort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(o.effort)}`);
  }
  const instructions = [o.developerInstructions, o.kind === "review" && o.prompt].filter(Boolean).join("\n\n");
  if (instructions) {
    args.push("-c", `developer_instructions=${JSON.stringify(instructions)}`);
  }

  if (o.kind === "exec") {
    // Note: `codex exec resume` inherits cwd/sandbox or accepts flags before prompt;
    // only pass -C and -s when starting a fresh exec (resume rejects -C in some CLI builds).
    if (!o.resumeId) {
      args.push("-C", o.cwd);
      args.push("-s", o.sandbox ?? "read-only");
    } else if (o.sandbox) {
      args.push("-c", `sandbox_mode=${JSON.stringify(o.sandbox)}`);
    }
    if (o.skipGitCheck) {
      args.push("--skip-git-repo-check");
    }
  } else {
    if (o.base) {
      args.push("--base", o.base);
    } else if (o.uncommitted !== false) {
      args.push("--uncommitted");
    }
  }

  if (o.json) {
    args.push("--json");
  }

  if (o.kind === "exec" && o.prompt?.trim()) {
    args.push("--", o.prompt);
  }
  return args;
}

/**
 * Incremental JSONL accumulator for `codex exec --json` events.
 */
export function createJsonlAccumulator() {
  const files = new Set();
  const info = {
    sessionId: null,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    hasCacheWrite: false,
    outputTokens: 0,
    totalTokens: 0,
    modifiedFiles: [],
    lastAgentMessage: "",
    turnCompleted: false
  };
  return {
    info,
    push(line) {
      const trimmed = String(line ?? "").trim();
      if (!trimmed.startsWith("{")) return false;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.thread_id && !info.sessionId) {
          info.sessionId = ev.thread_id;
        }
        if (ev.type === "turn.completed") {
          info.turnCompleted = true;
          if (ev.usage) {
            const u = ev.usage;
            info.inputTokens += Number(u.input_tokens || 0);
            info.cachedInputTokens += Number(u.cached_input_tokens || 0);
            if (u.cache_write_input_tokens !== undefined && u.cache_write_input_tokens !== null) {
              info.hasCacheWrite = true;
              info.cacheWriteTokens += Number(u.cache_write_input_tokens || 0);
            }
            info.outputTokens += Number(u.output_tokens || 0);
            info.totalTokens = info.inputTokens + info.outputTokens;
          }
        }
        if (ev.type === "item.completed" && ev.item) {
          if (ev.item.type === "agent_message" && typeof ev.item.text === "string") {
            info.lastAgentMessage = ev.item.text;
          }
          if (ev.item.type === "file_change" && Array.isArray(ev.item.changes)) {
            for (const ch of ev.item.changes) {
              if (ch.path) files.add(ch.path);
            }
          }
        }
        return true;
      } catch {
        return false;
      }
    },
    finish() {
      info.modifiedFiles = [...files];
      return info;
    }
  };
}

export function parseCodexJsonl(raw) {
  const acc = createJsonlAccumulator();
  if (!raw) return acc.finish();
  for (const line of raw.split(/\r?\n/)) {
    acc.push(line);
  }
  return acc.finish();
}

export async function runCodex(args, { cwd, env, onLine, timeoutMs }) {
  const { cmd, prefixArgs, shell } = resolveCodexCommand();
  const child = spawn(cmd, [...prefixArgs, ...args], { cwd, env, shell, windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs });
  child.stdin.end();
  let turnDoneTimer = null;
  let forcedDone = false;
  const handleLine = (source, line) => {
    onLine(source, line);
    if (source === "stdout" && !turnDoneTimer && line.includes('"turn.completed"')) {
      try {
        if (JSON.parse(line.trim()).type === "turn.completed") {
          turnDoneTimer = setTimeout(() => {
            forcedDone = true;
            try { child.kill(); } catch {}
          }, 10_000);
        }
      } catch {}
    }
  };
  for (const [source, stream] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
    readline.createInterface({ input: stream, crlfDelay: Infinity }).on("line", line => handleLine(source, line));
  }
  return new Promise(resolve => {
    child.on("error", err => onLine("stderr", err.message));
    child.on("close", (code, signal) => {
      if (turnDoneTimer) clearTimeout(turnDoneTimer);
      resolve(forcedDone ? 0 : (code ?? (signal ? 124 : 1)));
    });
  });
}
