// Background-job store for Codex runs.
//
// Jobs are tracked on disk so that `status` / `result` / `cancel` work across
// separate CLI invocations (and across host restarts). Each job is a directory:
//
//   <root>/<job-id>/
//     meta.json     job metadata + live status
//     codex.log     streamed stdout+stderr from codex
//     output.txt    final captured message (task) or full review text
//
// The store is host-agnostic — no dependency on the calling IDE.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createLru, statKey, statOf } from "./cache.mjs";
import { safeJson } from "./providers.mjs";
import { pluginStoreDir } from "./settings.mjs";

const JOB_ID_RE = /^[a-zA-Z0-9_-]+$/;
const metaCache = createLru(1024);

function isActiveStatus(status) {
  return status === "running" || status === "starting";
}

export function jobsRoot() {
  return path.join(pluginStoreDir(), "jobs");
}

function jobDir(id) {
  if (!JOB_ID_RE.test(id)) throw new Error("Invalid job ID.");
  return path.join(jobsRoot(), id);
}

export function newJobId(kind) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(3).toString("hex");
  return `${kind}-${stamp}-${rand}`;
}

/**
 * @param {object} meta
 * @param {string} meta.id
 * @param {string} meta.kind
 * @param {string} meta.cwd
 */
export function createJob(meta) {
  const dir = jobDir(meta.id);
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    status: "starting",
    phase: "queued",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    pid: null,
    exitCode: null,
    ...meta
  };
  writeMeta(meta.id, record);
  return record;
}

export function paths(id) {
  const dir = jobDir(id);
  return {
    dir,
    meta: path.join(dir, "meta.json"),
    log: path.join(dir, "codex.log"),
    output: path.join(dir, "output.txt")
  };
}

export function readMeta(id) {
  const metaPath = paths(id).meta;
  const s = statOf(metaPath);
  if (s.size < 0) {
    metaCache.delete(metaPath);
    return null;
  }
  const key = statKey(s);
  const hit = metaCache.get(metaPath);
  if (hit && hit.key === key) {
    return structuredClone(hit.meta);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    metaCache.set(metaPath, { key, meta: parsed });
    return structuredClone(parsed);
  } catch {
    metaCache.delete(metaPath);
    return null;
  }
}

export function writeMeta(id, meta) {
  const p = paths(id).meta;
  meta.updatedAt = new Date().toISOString();
  const tmp = p + "." + crypto.randomUUID();
  fs.writeFileSync(tmp, safeJson(meta), { mode: 0o600 });
  fs.renameSync(tmp, p);
  metaCache.delete(p);
}

export function updateMeta(id, patch) {
  const meta = readMeta(id);
  if (!meta) return null;
  Object.assign(meta, patch);
  writeMeta(id, meta);
  return meta;
}

/**
 * List jobs, newest first. Filtered to `cwd` unless `all` is set.
 * Reconciles stale "running" jobs whose process has died while skipping
 * repeated JSON.parse and pidAlive checks for cached historical terminal jobs.
 */
export function listJobs({ cwd, all = false } = {}) {
  const root = jobsRoot();
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch {
    return [];
  }
  const jobs = [];
  for (const id of entries) {
    if (!JOB_ID_RE.test(id)) continue;
    const meta = readMeta(id);
    if (!meta) continue;
    if (isActiveStatus(meta.status)) {
      reconcile(meta);
    }
    if (all || meta.cwd === cwd) {
      jobs.push(meta);
    }
  }
  jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return jobs;
}

/** If a job claims to be running but its PID is gone, mark it failed. */
function reconcile(meta) {
  if (isActiveStatus(meta.status) && meta.pid) {
    if (!pidAlive(meta.pid)) {
      // Re-read from disk before marking failed so we never clobber a job that
      // finished and wrote `completed` right before its process exited.
      const p = paths(meta.id);
      let latest = null;
      try {
        latest = JSON.parse(fs.readFileSync(p.meta, "utf8"));
      } catch {}
      if (latest && !isActiveStatus(latest.status)) {
        Object.assign(meta, latest);
        return;
      }
      meta.status = "failed";
      meta.phase = "process exited without reporting completion";
      if (!meta.finishedAt) {
        const logStat = statOf(p.log);
        const updMs = Date.parse(meta.updatedAt || "") || 0;
        const bestMs = Math.max(updMs, logStat.size > 0 ? logStat.mtime : 0);
        meta.finishedAt = bestMs > 0 ? new Date(bestMs).toISOString() : new Date().toISOString();
      }
      writeMeta(meta.id, meta);
    }
  }
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function elapsed(meta) {
  const start = Date.parse(meta.createdAt);
  if (!Number.isFinite(start)) return "";
  const isActive = isActiveStatus(meta.status);
  const endRaw = meta.finishedAt || (isActive ? null : meta.updatedAt);
  const end = endRaw ? Date.parse(endRaw) : (isActive ? Date.now() : start);
  if (!Number.isFinite(end) || end < start) return "";
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m${String(secs % 60).padStart(2, "0")}s`;
}

export function resumeSession(flags, provider, cwd) {
  if (flags.resume === undefined && !flags["resume-last"]) return null;
  if (flags.resume !== undefined && (!flags.resume || flags["resume-last"])) {
    throw new Error("Choose --resume <session-id> or --resume-last.");
  }
  const jobs = listJobs({ cwd, all: Boolean(flags.resume) });
  const job = jobs.find(j => j.sessionId && (flags.resume ? j.sessionId === flags.resume : j.kind === "task"));
  if (!job) throw new Error("No recorded session with a known destination to resume.");
  if (!job.providerId) throw new Error("This session predates recorded provider destinations. Start a new task.");
  if (job.providerId !== provider.id || (job.baseUrl ?? null) !== (provider.baseUrl ?? null)) {
    throw new Error("Resume destination differs from the recorded session.");
  }
  return job.sessionId;
}
