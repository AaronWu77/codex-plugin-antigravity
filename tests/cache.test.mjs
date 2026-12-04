import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  clearRolloutCache,
  createLru,
  extractLogActivity,
  getRolloutCacheStats,
  readHeadText,
  readRolloutTailMetricsCached,
  readTailText,
  resolveFileUris,
  statOf
} from "../scripts/lib/cache.mjs";
import { createJob, listJobs, paths as jobPaths, readMeta, updateMeta } from "../scripts/lib/jobs.mjs";
import { redactSecrets } from "../scripts/lib/providers.mjs";
import { saveSettings } from "../scripts/lib/settings.mjs";
import { buildDashboardSnapshot, computeSnapshotEtag } from "../scripts/lib/usage.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cache-test-"));
const originalCodexHome = process.env.CODEX_HOME;

after(() => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function tokenEventLine(input, output, cacheWrite = 0, cacheRead = 0) {
  return JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: {
          input_tokens: input,
          output_tokens: output,
          cache_write_input_tokens: cacheWrite,
          cached_input_tokens: cacheRead
        }
      }
    }
  }) + "\n";
}

function fillerEventLine(seq, padLen = 200) {
  return JSON.stringify({
    type: "event_msg",
    payload: { type: "agent_reasoning", seq, text: "x".repeat(padLen) }
  }) + "\n";
}

function bumpMtime(filePath, offsetMs = 2000) {
  const st = fs.statSync(filePath);
  const next = new Date(st.mtimeMs + offsetMs);
  fs.utimesSync(filePath, next, next);
}

describe("statOf and createLru", () => {
  it("stats existing and missing files cleanly", () => {
    const missing = statOf(path.join(tmpRoot, "does-not-exist.txt"));
    assert.equal(missing.size, -1);
    assert.equal(missing.mtime, 0);
    assert.equal(missing.ino, 0);

    const f = path.join(tmpRoot, "stat-sample.txt");
    fs.writeFileSync(f, "hello", "utf8");
    const st = statOf(f);
    assert.equal(st.size, 5);
    assert.ok(st.mtime > 0);
    assert.equal(typeof st.ino, "number");
  });

  it("evicts least recently used keys while promoting accessed keys", () => {
    const lru = createLru(2);
    lru.set("a", 1);
    lru.set("b", 2);
    assert.equal(lru.get("a"), 1); // promotes "a"
    lru.set("c", 3); // evicts "b"
    assert.equal(lru.size, 2);
    assert.equal(lru.has("b"), false);
    assert.equal(lru.get("a"), 1);
    assert.equal(lru.get("c"), 3);
  });
});

describe("readHeadText and readTailText", () => {
  it("readHeadText caps bytes and never splits trailing UTF-8 characters", () => {
    const f = path.join(tmpRoot, "head-utf8.txt");
    // Each "中" is 3 bytes in UTF-8; 50 chars = 150 bytes
    fs.writeFileSync(f, "中".repeat(50), "utf8");
    // 10 bytes lands mid-character (after 3 chars = 9 bytes + 1 lead byte)
    const head10 = readHeadText(f, 10);
    assert.equal(head10, "中中中");
    assert.equal(head10.includes("\uFFFD"), false);

    // 4-byte emoji test: "😀" = 4 bytes
    const emojiFile = path.join(tmpRoot, "head-emoji.txt");
    fs.writeFileSync(emojiFile, "😀".repeat(20), "utf8");
    const head11 = readHeadText(emojiFile, 11);
    assert.equal(head11, "😀😀");
    assert.equal(head11.includes("\uFFFD"), false);

    assert.equal(readHeadText(path.join(tmpRoot, "missing-head.txt")), "");
  });

  it("readTailText preserves clean line and UTF-8 boundaries when truncated", () => {
    const f = path.join(tmpRoot, "tail-lines.jsonl");
    const lines = [];
    for (let i = 0; i < 400; i++) {
      lines.push(JSON.stringify({ idx: i, msg: `事件-${i}-测试文本` }));
    }
    const full = lines.join("\n") + "\n";
    fs.writeFileSync(f, full, "utf8");

    const byteSize = Buffer.byteLength(full, "utf8");
    const small = readTailText(f, byteSize + 1024);
    assert.equal(small.truncated, false);
    assert.equal(small.size, byteSize);
    assert.equal(small.text, full);

    // Exact line boundary: tail of exact last 2 lines keeps both lines intact
    const lastTwo = lines.slice(-2).join("\n") + "\n";
    const exactBoundary = readTailText(f, Buffer.byteLength(lastTwo, "utf8"));
    assert.equal(exactBoundary.truncated, true);
    assert.equal(exactBoundary.text, lastTwo);

    const tail = readTailText(f, 1024);
    assert.equal(tail.truncated, true);
    assert.equal(tail.size, byteSize);
    assert.equal(tail.text.includes("\uFFFD"), false);
    // Every non-empty line in the truncated tail must be valid JSON (no partial first line)
    const tailLines = tail.text.trim().split("\n");
    assert.ok(tailLines.length > 0);
    for (const ln of tailLines) {
      assert.doesNotThrow(() => JSON.parse(ln));
    }
    assert.equal(JSON.parse(tailLines[tailLines.length - 1]).idx, 399);
  });

  it("readTailText handles single long UTF-8 line without newlines cleanly", () => {
    const f = path.join(tmpRoot, "tail-single-utf8.txt");
    fs.writeFileSync(f, "汉".repeat(1000), "utf8"); // 3000 bytes, no newlines
    const tail = readTailText(f, 100);
    assert.equal(tail.truncated, true);
    assert.equal(tail.size, 3000);
    assert.ok(tail.text.length > 0);
    assert.equal(tail.text.includes("\uFFFD"), false);
    assert.ok(/^汉+$/.test(tail.text));
  });
});

describe("readRolloutTailMetricsCached", () => {
  beforeEach(() => {
    clearRolloutCache();
  });

  it("expands EOF window past 32 KB and 128 KB to locate earlier token_count events", () => {
    const f = path.join(tmpRoot, "rollout-expanding.jsonl");
    let content = fillerEventLine(0, 120);
    content += tokenEventLine(12345, 678, 90, 4000);
    // Append ~150 KB of trailing non-token events so 32 KB, 64 KB, and 128 KB miss,
    // requiring expansion to the 256 KB window.
    let seq = 1;
    while (Buffer.byteLength(content, "utf8") < 160 * 1024) {
      content += fillerEventLine(seq++, 400);
    }
    fs.writeFileSync(f, content, "utf8");

    const metrics = readRolloutTailMetricsCached(f);
    assert.equal(metrics.found, true);
    assert.equal(metrics.inputTokens, 12345);
    assert.equal(metrics.outputTokens, 678);
    assert.equal(metrics.cacheWriteTokens, 90);
    assert.equal(metrics.cacheReadTokens, 4000);
    assert.equal(metrics.sizeBytes, Buffer.byteLength(content, "utf8"));
    assert.equal(getRolloutCacheStats().misses, 1);
  });

  it("hits cache on unchanged mtime+size+ino and invalidates on rewrite or delete", () => {
    const f = path.join(tmpRoot, "rollout-cache.jsonl");
    fs.writeFileSync(f, tokenEventLine(500, 100, 10, 200), "utf8");

    const first = readRolloutTailMetricsCached(f);
    assert.equal(first.found, true);
    assert.equal(first.inputTokens, 500);
    assert.equal(getRolloutCacheStats().misses, 1);
    assert.equal(getRolloutCacheStats().hits, 0);

    // Mutate returned copy to verify cache isolation
    first.inputTokens = 999999;

    const second = readRolloutTailMetricsCached(f);
    assert.equal(second.inputTokens, 500);
    assert.equal(getRolloutCacheStats().hits, 1);
    assert.equal(getRolloutCacheStats().misses, 1);

    // In-place overwrite with different content + bumped mtime invalidates cache
    fs.writeFileSync(f, tokenEventLine(900, 250, 0, 300), "utf8");
    bumpMtime(f, 3000);
    const third = readRolloutTailMetricsCached(f);
    assert.equal(third.inputTokens, 900);
    assert.equal(third.outputTokens, 250);
    assert.equal(getRolloutCacheStats().misses, 2);

    // Deletion clears cached metrics
    fs.unlinkSync(f);
    const afterDelete = readRolloutTailMetricsCached(f);
    assert.equal(afterDelete.found, false);
    assert.equal(afterDelete.sizeBytes, 0);
  });

  it("detects O(delta) appends, keeping prior metrics or updating on newer token_count", () => {
    const f = path.join(tmpRoot, "rollout-append.jsonl");
    fs.writeFileSync(f, fillerEventLine(0, 80) + tokenEventLine(1000, 200, 50, 700), "utf8");

    const m1 = readRolloutTailMetricsCached(f);
    assert.equal(m1.found, true);
    assert.equal(m1.inputTokens, 1000);
    assert.equal(getRolloutCacheStats().misses, 1);

    // Append non-token events (<= 256 KB) -> O(delta) append keeping prior metrics
    fs.appendFileSync(f, fillerEventLine(1, 150) + fillerEventLine(2, 150), "utf8");
    const m2 = readRolloutTailMetricsCached(f);
    assert.equal(m2.found, true);
    assert.equal(m2.inputTokens, 1000);
    assert.equal(m2.outputTokens, 200);
    assert.ok(m2.sizeBytes > m1.sizeBytes);
    assert.equal(getRolloutCacheStats().appends, 1);
    assert.equal(getRolloutCacheStats().misses, 1);

    // Append a newer token_count event -> O(delta) append updates metrics
    fs.appendFileSync(f, tokenEventLine(2500, 600, 75, 1900), "utf8");
    const m3 = readRolloutTailMetricsCached(f);
    assert.equal(m3.found, true);
    assert.equal(m3.inputTokens, 2500);
    assert.equal(m3.outputTokens, 600);
    assert.equal(m3.cacheWriteTokens, 75);
    assert.equal(m3.cacheReadTokens, 1900);
    assert.equal(getRolloutCacheStats().appends, 2);
    assert.equal(getRolloutCacheStats().misses, 1);

    // Large jump (> 256 KB) falls back to expanding window cleanly
    let hugeChunk = "";
    for (let i = 0; i < 650; i++) hugeChunk += fillerEventLine(10 + i, 420);
    hugeChunk += tokenEventLine(4200, 800, 0, 3100);
    fs.appendFileSync(f, hugeChunk, "utf8");
    const m4 = readRolloutTailMetricsCached(f);
    assert.equal(m4.found, true);
    assert.equal(m4.inputTokens, 4200);
    assert.equal(m4.outputTokens, 800);
    assert.equal(getRolloutCacheStats().misses, 2);
  });
});

describe("jobs metaCache, computeSnapshotEtag, and detail helpers", () => {
  it("computeSnapshotEtag is stable when unchanged and invalidates on store/db/job changes", () => {
    const codexHome = path.join(tmpRoot, "codex-home-etag");
    fs.mkdirSync(codexHome, { recursive: true });
    process.env.CODEX_HOME = codexHome;

    const e1 = computeSnapshotEtag();
    assert.match(e1, /^[0-9a-f]{32}$/);
    const e2 = computeSnapshotEtag();
    assert.equal(e2, e1);

    // Changing settings.json invalidates ETag
    saveSettings({ defaultEffort: "xhigh" });
    const e3 = computeSnapshotEtag();
    assert.notEqual(e3, e1);

    // Writing rate_limits_cache.json invalidates ETag
    const storeDir = path.join(codexHome, "antigravity-plugin");
    const rateFile = path.join(storeDir, "rate_limits_cache.json");
    fs.writeFileSync(rateFile, JSON.stringify({ fetchedAtMs: Date.now() }), "utf8");
    const e4 = computeSnapshotEtag();
    assert.notEqual(e4, e3);

    // Writing state_5.sqlite + -wal invalidates ETag
    const sqliteFile = path.join(codexHome, "state_5.sqlite");
    fs.writeFileSync(sqliteFile, "placeholder", "utf8");
    const e5 = computeSnapshotEtag();
    assert.notEqual(e5, e4);

    const walFile = sqliteFile + "-wal";
    fs.writeFileSync(walFile, "wal-bytes", "utf8");
    const e6 = computeSnapshotEtag();
    assert.notEqual(e6, e5);

    // Creating an active job and appending to its codex.log invalidates ETag
    const jobId = "task-etag-live-1";
    createJob({ id: jobId, kind: "task", cwd: tmpRoot, status: "running", pid: process.pid, providerId: "chatgpt" });
    const e7 = computeSnapshotEtag();
    assert.notEqual(e7, e6);

    const p = jobPaths(jobId);
    fs.writeFileSync(p.log, JSON.stringify({ type: "thread.started", thread_id: "thr-1" }) + "\n", "utf8");
    const e8 = computeSnapshotEtag();
    assert.notEqual(e8, e7);

    fs.appendFileSync(p.log, JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } }) + "\n", "utf8");
    const e9 = computeSnapshotEtag();
    assert.notEqual(e9, e8);

    // Updating meta.json to terminal invalidates ETag and metaCache
    updateMeta(jobId, { status: "completed", phase: "done", finishedAt: new Date().toISOString() });
    const e10 = computeSnapshotEtag();
    assert.notEqual(e10, e9);
    assert.equal(readMeta(jobId).status, "completed");

    // Stable again once nothing changes
    assert.equal(computeSnapshotEtag(), e10);
  });

  it("jobs.mjs metaCache isolates mutations and reconciles dead active jobs", () => {
    const codexHome = path.join(tmpRoot, "codex-home-jobs");
    fs.mkdirSync(codexHome, { recursive: true });
    process.env.CODEX_HOME = codexHome;

    createJob({ id: "task-done-1", kind: "task", cwd: tmpRoot, status: "completed", phase: "done" });
    const m1 = readMeta("task-done-1");
    assert.equal(m1.status, "completed");
    m1.status = "mutated";
    assert.equal(readMeta("task-done-1").status, "completed");

    // Dead PID on an active job must still reconcile to failed
    createJob({ id: "task-dead-1", kind: "task", cwd: tmpRoot, status: "running", pid: 999999 });
    const listed = listJobs({ all: true });
    const dead = listed.find((j) => j.id === "task-dead-1");
    assert.equal(dead.status, "failed");
  });

  it("buildDashboardSnapshot returns top-level etag matching computeSnapshotEtag", async () => {
    const codexHome = path.join(tmpRoot, "codex-home-snap");
    const storeDir = path.join(codexHome, "antigravity-plugin");
    fs.mkdirSync(storeDir, { recursive: true });
    process.env.CODEX_HOME = codexHome;

    // Seed a custom api_key provider so buildDashboardSnapshot runs hermetically with no app-server/SSH
    fs.writeFileSync(path.join(storeDir, "providers.json"), JSON.stringify({
      version: 1,
      defaultProvider: "localtest",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "localtest",
          label: "Local Test",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://example.invalid/v1",
          wireApi: "responses",
          retryPolicy: "default",
          models: [{ alias: "m1", id: "m1", effort: "high" }]
        }
      ]
    }, null, 2));
    saveSettings({ mergeRemote: false });

    createJob({
      id: "task-snap-1",
      kind: "task",
      cwd: tmpRoot,
      providerId: "localtest",
      providerLabel: "Local Test",
      status: "completed",
      phase: "done",
      tokens: { input: 100, output: 50, total: 150 }
    });
    const p = jobPaths("task-snap-1");
    fs.writeFileSync(p.log, JSON.stringify({ type: "thread.started", thread_id: "sess-abc" }) + "\n", "utf8");
    fs.writeFileSync(p.output, "Result with Bearer super-secret-token-123456\n" + "a".repeat(8000), "utf8");

    const snap = await buildDashboardSnapshot({ provider: "localtest", forceRefresh: false });
    assert.match(snap.etag, /^[0-9a-f]{32}$/);
    assert.equal(snap.etag, computeSnapshotEtag({ provider: "localtest" }));
    assert.equal(snap.recentRequests.length, 1);
    assert.equal(snap.recentRequests[0].sessionId, "sess-abc");
    assert.ok(snap.recentRequests[0].preview.includes("Bearer [REDACTED]"));
    assert.equal(snap.recentRequests[0].preview.includes("super-secret-token-123456"), false);
    assert.ok(snap.recentRequests[0].preview.length <= 600);
  });

  it("extractLogActivity redacts secrets before truncation and resolveFileUris filters safely", () => {
    const secret = "sk-test-secret-999888777";
    const redact = (s) => redactSecrets(s, [secret]);
    const tail = [
      JSON.stringify({ type: "thread.started", thread_id: "t1" }),
      JSON.stringify({
        type: "item.started",
        item: {
          type: "command_execution",
          command: `curl -H "Authorization: Bearer ${secret}" https://api.example.com/${"x".repeat(130)}`
        }
      })
    ].join("\n");

    const activity = extractLogActivity(tail, { fallback: "working", redact, maxLength: 120 });
    assert.ok(activity.length <= 120);
    assert.equal(activity.includes("\n"), false);
    assert.equal(activity.includes(secret), false);
    assert.ok(activity.includes("Bearer [REDACTED]"));

    // resolveFileUris: regular files kept, directories / missing / NUL rejected, deduplicated
    const workDir = path.join(tmpRoot, "uris-work");
    const subDir = path.join(workDir, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    const fileA = path.join(workDir, "a file.mjs");
    const fileB = path.join(subDir, "b.mjs");
    fs.writeFileSync(fileA, "export const a = 1;\n", "utf8");
    fs.writeFileSync(fileB, "export const b = 2;\n", "utf8");

    const uris = resolveFileUris(
      ["a file.mjs", fileA, "sub/b.mjs", "sub", "missing.mjs", "bad\0file.mjs"],
      workDir
    );
    assert.equal(uris.length, 2);
    assert.equal(uris[0].label, "a file.mjs");
    assert.ok(uris[0].uri.startsWith("file:///"));
    assert.equal(fileURLToPath(uris[0].uri), fileA);
    assert.equal(uris[1].label, "sub/b.mjs");
    assert.equal(fileURLToPath(uris[1].uri), fileB);
  });

  it("mcp/server.mjs supports ETag short-circuit and enhanced codex_app_job_detail contract", async () => {
    const codexHome = path.join(tmpRoot, "codex-home-mcp");
    const storeDir = path.join(codexHome, "antigravity-plugin");
    const workDir = path.join(tmpRoot, "mcp-work");
    fs.mkdirSync(storeDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    process.env.CODEX_HOME = codexHome;

    fs.writeFileSync(path.join(storeDir, "providers.json"), JSON.stringify({
      version: 1,
      defaultProvider: "localtest",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "localtest",
          label: "Local Test",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://example.invalid/v1",
          wireApi: "responses",
          retryPolicy: "default",
          models: [{ alias: "m1", id: "m1", effort: "high" }]
        }
      ]
    }, null, 2));
    saveSettings({ mergeRemote: false });

    const editedFile = path.join(workDir, "edited.mjs");
    fs.writeFileSync(editedFile, "export const ok = true;\n", "utf8");

    // 1. Running job with large codex.log (> 2048 bytes)
    createJob({
      id: "task-mcp-run",
      kind: "task",
      cwd: workDir,
      providerId: "localtest",
      status: "running",
      phase: "codex working",
      pid: process.pid,
      modifiedFiles: ["edited.mjs", "nonexistent.mjs"]
    });
    const rp = jobPaths("task-mcp-run");
    let runLog = "";
    for (let i = 0; i < 40; i++) {
      runLog += JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: `step-${i}-${"z".repeat(80)}` } }) + "\n";
    }
    runLog += JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "node --test" } }) + "\n";
    fs.writeFileSync(rp.log, runLog, "utf8");

    // 2. Terminal job with large output.txt (> 2048 bytes)
    createJob({
      id: "task-mcp-done",
      kind: "task",
      cwd: workDir,
      providerId: "localtest",
      status: "completed",
      phase: "done",
      modifiedFiles: ["edited.mjs"]
    });
    const dp = jobPaths("task-mcp-done");
    fs.writeFileSync(dp.output, "SUMMARY_HEAD\n" + "b".repeat(4000), "utf8");

    const serverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp", "server.mjs");
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    let nextId = 1;
    rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {}
    });
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

    try {
      const init = await rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" }
      });
      assert.ok(init.result?.serverInfo);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");

      // Initial refresh returns full snapshot + etag
      const r1 = await rpc("tools/call", {
        name: "codex_app_refresh",
        arguments: { provider: "localtest", forceRefresh: false }
      });
      const snap1 = r1.result?.structuredContent;
      assert.match(snap1?.etag || "", /^[0-9a-f]{32}$/);
      assert.equal(snap1.unchanged, undefined);

      // Second refresh with matching etag + forceRefresh: false short-circuits
      const r2 = await rpc("tools/call", {
        name: "codex_app_refresh",
        arguments: { provider: "localtest", forceRefresh: false, etag: snap1.etag }
      });
      assert.equal(r2.result?.structuredContent?.unchanged, true);
      assert.equal(r2.result?.structuredContent?.etag, snap1.etag);
      assert.equal(r2.result?.content?.[0]?.text, "unchanged");

      // Running job detail returns latest log tail, isRunning=true, activity, truncated=true, fileUris
      const dRun = await rpc("tools/call", {
        name: "codex_app_job_detail",
        arguments: { jobId: "task-mcp-run", tailBytes: 1024 }
      });
      const scRun = dRun.result?.structuredContent;
      assert.equal(scRun.isRunning, true);
      assert.equal(scRun.truncated, true);
      assert.ok(scRun.output.includes("node --test"));
      assert.equal(scRun.activity, "Running: node --test");
      assert.equal(scRun.fileUris.length, 1);
      assert.equal(scRun.fileUris[0].label, "edited.mjs");
      assert.equal(fileURLToPath(scRun.fileUris[0].uri), editedFile);

      // Terminal job detail returns capped output.txt head, isRunning=false, truncated=true, fileUris
      const dDone = await rpc("tools/call", {
        name: "codex_app_job_detail",
        arguments: { jobId: "task-mcp-done", tailBytes: 1024 }
      });
      const scDone = dDone.result?.structuredContent;
      assert.equal(scDone.isRunning, false);
      assert.equal(scDone.truncated, true);
      assert.equal(scDone.activity, "");
      assert.ok(scDone.output.startsWith("SUMMARY_HEAD"));
      assert.equal(scDone.fileUris.length, 1);
      assert.equal(scDone.fileUris[0].label, "edited.mjs");
    } finally {
      rl.close();
      child.kill();
    }
  });
});
