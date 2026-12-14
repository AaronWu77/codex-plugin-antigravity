import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { after, beforeEach, test } from "node:test";

import { providerArgs } from "../scripts/lib/codex.mjs";
import { listJobs, readMeta } from "../scripts/lib/jobs.mjs";
import { saveProvider } from "../scripts/lib/providers.mjs";
import {
  ALLOWED_TRANSPORT_MODES, DEFAULT_SETTINGS, loadSettings, pluginStoreDir, resolveTransportMode, saveSettings, settingsPath
} from "../scripts/lib/settings.mjs";
import { clearWsFailure, detectWsFallback, recordWsFailure, resolveTransportPlan } from "../scripts/lib/transport.mjs";

const originalHome = process.env.CODEX_HOME;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-transport-test-"));
const oauth = { id: "chatgpt", auth: "chatgpt_oauth" };
const custom = { id: "proxy", label: "Proxy", auth: "api_key", baseUrl: "https://proxy.example/v1",
  wireApi: "responses", retryPolicy: "default" };
const wsFlag = "model_providers.ag_proxy.supports_websockets=";
const fallback = "Falling back from WebSockets to HTTPS transport.";
const cacheFile = () => path.join(pluginStoreDir(), "transport_cache.json");

beforeEach(() => {
  process.env.CODEX_HOME = fs.mkdtempSync(path.join(root, "home-"));
});

after(() => {
  if (originalHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalHome;
  fs.rmSync(root, { recursive: true, force: true });
});

test("transport settings default to ws-first and validate saved and explicit modes", () => {
  assert.deepEqual(ALLOWED_TRANSPORT_MODES, ["ws-first", "stream-only"]);
  assert.equal(DEFAULT_SETTINGS.transportMode, "ws-first");
  assert.equal(loadSettings().transportMode, "ws-first");
  assert.equal(resolveTransportMode(undefined, "stream-only"), "stream-only");
  saveSettings({ transportMode: " STREAM-ONLY " });
  saveSettings({ defaultEffort: "low" });
  assert.equal(loadSettings().transportMode, "stream-only");
  assert.throws(() => saveSettings({ transportMode: "auto" }), /Unsupported transport mode/);
  assert.equal(loadSettings().transportMode, "stream-only");
  fs.writeFileSync(settingsPath(), JSON.stringify({ transportMode: "auto", defaultEffort: "low" }));
  assert.equal(loadSettings().transportMode, "ws-first");
  assert.equal(loadSettings().defaultEffort, "low");
});

test("OAuth stays CLI-managed; only custom Responses providers get a boolean override", () => {
  for (const supportsWebsockets of [true, false]) {
    assert.deepEqual(providerArgs(oauth, { supportsWebsockets }), ["-c", "model_provider=openai"]);
    const args = providerArgs(custom, { supportsWebsockets });
    assert.deepEqual(args.filter(a => a.includes("supports_websockets")), [wsFlag + supportsWebsockets]);
  }
  for (const mode of ALLOWED_TRANSPORT_MODES) {
    const plan = resolveTransportPlan(oauth, mode);
    assert.equal(plan.transportPolicy, "cli-default");
    assert.equal(plan.providerKey, null);
    assert.equal(plan.supportsWebsockets, undefined);
  }
  assert.ok(!providerArgs(custom).some(arg => arg.includes("supports_websockets")));
  assert.equal(resolveTransportPlan(custom, "stream-only").supportsWebsockets, false);
  const chat = { ...custom, wireApi: "chat" };
  assert.throws(() => providerArgs(chat), /wire_api="chat"/);
  assert.throws(() => resolveTransportPlan(chat, "ws-first"), /wire_api="chat"/);
});

test("cooldown lasts exactly ten minutes and isolates both provider ID and base URL", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const plan = (provider = custom) => resolveTransportPlan(provider, "ws-first");
  const { providerKey } = plan();
  assert.equal(providerKey, "proxy:https://proxy.example/v1");
  assert.equal(plan().supportsWebsockets, true);
  recordWsFailure(providerKey, "cli-fallback");
  assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile(), "utf8")), {
    [providerKey]: { reason: "cli-fallback", timestamp: now }
  });
  assert.equal(plan().transportPolicy, "stream-only");
  assert.equal(plan({ ...custom, id: "other" }).supportsWebsockets, true);
  assert.equal(plan({ ...custom, baseUrl: "https://second.example/v1" }).supportsWebsockets, true);
  now += 599_999;
  assert.equal(plan().supportsWebsockets, false);
  now += 1;
  assert.equal(plan().supportsWebsockets, true);
  assert.equal(plan().transportPolicy, "ws-enabled");
});

test("cache stores no raw errors and clearing one destination preserves the others", () => {
  const a = resolveTransportPlan(custom, "ws-first").providerKey;
  const b = resolveTransportPlan({ ...custom, id: "second" }, "ws-first").providerKey;
  recordWsFailure(a, "ws-handshake");
  recordWsFailure(b, "failed with Authorization: Bearer not-a-real-key");
  clearWsFailure(a);
  assert.equal(resolveTransportPlan(custom, "ws-first").supportsWebsockets, true);
  const cache = JSON.parse(fs.readFileSync(cacheFile(), "utf8"));
  assert.deepEqual(Object.keys(cache), [b]);
  assert.equal(cache[b].reason, "unknown");
  assert.doesNotMatch(JSON.stringify(cache), /Authorization|not-a-real-key/);
  assert.deepEqual(fs.readdirSync(pluginStoreDir()), ["transport_cache.json"]);
});

test("fallback detection recognizes explicit CLI diagnostics, not model or tool output", () => {
  const stdout = event => detectWsFallback("stdout", JSON.stringify(event));
  assert.equal(detectWsFallback("stderr", fallback), "cli-fallback");
  assert.equal(detectWsFallback("stderr", "2026-05-01T12:00:00Z WARN codex_core::client: " + fallback), "cli-fallback");
  assert.equal(stdout({ type: "warning", message: fallback }), "cli-fallback");
  assert.equal(detectWsFallback("stderr", "ERROR websocket: bad handshake"), "ws-handshake");
  assert.equal(detectWsFallback("stderr", "Failed to complete WebSocket handshake"), "ws-handshake");
  assert.equal(stdout({ type: "error", message: "WebSocket handshake failed: HTTP 403" }), "ws-handshake");
  assert.equal(stdout({ type: "turn.failed", error: { message: "WS handshake error: rejected" } }), "ws-handshake");
  assert.equal(stdout({ type: "item.completed", item: { type: "error", message: fallback } }), "cli-fallback");
  assert.equal(detectWsFallback("stdout", fallback), null);
  assert.equal(detectWsFallback("stdout", '{"type":"warning",'), null);
  for (const type of ["agent_message", "reasoning", "command_execution"]) {
    const item = { type, text: fallback, message: fallback, aggregated_output: fallback };
    assert.equal(stdout({ type: "item.completed", item }), null);
  }
  for (const text of ["WebSocket connected", "Request failed: HTTP 401", "TLS handshake failed", "Example: " + fallback]) {
    assert.equal(detectWsFallback("stderr", text), null);
    assert.equal(stdout({ type: "error", message: text }), null);
  }
});

// Exercise the CLI and its private worker pipe in-process. Mock only the external commands.
function runnerFixture(t, { diagnostic, exitCode = 0 } = {}) {
  saveProvider({ ...custom, apiKey: "test-key-for-proxy" });
  const { argv, exitCode: originalExitCode } = process;
  const originalBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = process.execPath;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.argv = argv;
    process.exitCode = originalExitCode;
    if (originalBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = originalBin;
  });

  const calls = [];
  const pipe = new PassThrough();
  const worker = new EventEmitter();
  let output;
  t.mock.getter(process, "stdin", () => pipe);
  t.mock.getter(process, "stdout", () => ({ write(text) { output += text; } }));
  t.mock.method(childProcess, "spawnSync", (_, args) => ({ status: 0,
    stdout: args[0] === "rev-parse" ? "true" : " M index.mjs" }));
  t.mock.method(childProcess, "spawn", (_, args, { detached, env }) => {
    if (detached) return Object.assign(worker, { args: args.slice(1), stdin: pipe, unref() {} });
    assert.equal(args[0], "exec");
    assert.equal(env.AG_CODEX_REQUEST_KEY, args.includes("model_provider=openai") ? undefined : "test-key-for-proxy");
    calls.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stderr = Readable.from(calls.length === 1 && diagnostic ? [diagnostic + "\n"] : []);
    child.stdout = Readable.from(exitCode ? [] : [
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: fallback } }) + "\n",
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } }) + "\n"
    ]);
    setImmediate(() => child.emit("close", exitCode));
    return child;
  });
  syncBuiltinESMExports();

  async function run(...args) {
    output = "";
    process.argv = [process.execPath, "codex-runner.mjs", ...args];
    await import("../scripts/codex-runner.mjs?run=" + randomUUID());
    assert.equal(process.exitCode, 0, output);
    return output;
  }
  return { calls, run, worker };
}

test("OAuth reports a CLI fallback without setting provider flags or caching a destination", async t => {
  const { run, calls } = runnerFixture(t, { diagnostic: fallback });
  await run("task", "--provider", "chatgpt", "--transport", "stream-only", "inspect");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("model_provider=openai"));
  assert.ok(!calls[0].some(arg => arg.includes("supports_websockets")));
  const [meta] = listJobs({ all: true });
  assert.equal(meta.transportMode, "stream-only");
  assert.equal(meta.transportPolicy, "cli-default");
  assert.equal(meta.fallbackObserved, true);
  assert.equal(fs.existsSync(cacheFile()), false);
});

test("a write task executes once on CLI fallback; only the next job uses cooldown", async t => {
  const { run, calls } = runnerFixture(t, { diagnostic: fallback + " raw details" });
  await run("task", "--provider", "proxy", "--write", "edit once");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes(wsFlag + "true"));
  const [first] = listJobs({ all: true });
  assert.equal(first.status, "completed");
  assert.equal(first.transportMode, "ws-first");
  assert.equal(first.transportPolicy, "ws-enabled");
  assert.equal(first.fallbackObserved, true);
  assert.equal(first.fallbackReason, "cli-fallback");
  assert.equal(first.tokens.total, 5);
  assert.doesNotMatch(JSON.stringify(first) + fs.readFileSync(cacheFile(), "utf8"), /raw details|test-key-for-proxy/);

  await run("task", "--provider", "proxy", "second");
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes(wsFlag + "false"));
  const second = listJobs({ all: true }).find(job => job.id !== first.id);
  assert.equal(second.transportMode, "ws-first");
  assert.equal(second.transportPolicy, "stream-only");
  assert.equal(second.fallbackObserved, false);
  assert.equal(second.fallbackReason, null);
  assert.equal(resolveTransportPlan(custom, "ws-first").supportsWebsockets, false);
});

test("config persists the default; task and review overrides are local to a job", async t => {
  const { run, calls } = runnerFixture(t);
  const config = JSON.parse(await run("config", "--transport", "stream-only"));
  assert.equal(config.settings.transportMode, "stream-only");
  assert.deepEqual(config.allowedTransportModes, ALLOWED_TRANSPORT_MODES);
  await run("task", "--provider", "proxy", "use default");
  await run("task", "--provider", "proxy", "--transport=ws-first", "override");
  await run("review", "--provider", "proxy", "--transport", "ws-first", "--raw", "focus");
  const [stream, task, review] = calls;
  assert.ok(stream.includes(wsFlag + "false"));
  assert.ok(task.includes(wsFlag + "true"));
  assert.ok(review.includes("review") && review.includes(wsFlag + "true"));
  assert.ok(review.includes('developer_instructions="focus"'));
  assert.equal(loadSettings().transportMode, "stream-only");
  assert.equal(fs.existsSync(cacheFile()), false);
});

test("background worker records a handshake failure without replaying the failed job", async t => {
  const { run, calls, worker } = runnerFixture(t, { diagnostic: "WebSocket handshake failed: HTTP 403", exitCode: 7 });
  await run("task", "--provider", "proxy", "--background", "do not repeat");
  assert.equal(calls.length, 0);
  assert.equal(worker.args[0], "__run-job");
  saveSettings({ transportMode: "stream-only" }); // The worker must use the plan frozen by startJob.
  await run(...worker.args);
  const meta = readMeta(worker.args[1]);
  assert.equal(meta.status, "failed");
  assert.equal(meta.exitCode, 7);
  assert.equal(meta.transportMode, "ws-first");
  assert.equal(meta.transportPolicy, "ws-enabled");
  assert.equal(meta.fallbackObserved, true);
  assert.equal(meta.fallbackReason, "ws-handshake");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes(wsFlag + "true"));
  assert.equal(resolveTransportPlan(custom, "ws-first").supportsWebsockets, false);
});
