import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { pluginStoreDir } from "./settings.mjs";

const WS_COOLDOWN_MS = 10 * 60 * 1000;
const CLI_FALLBACK = "cli-fallback";
const WS_HANDSHAKE = "ws-handshake";

function cachePath() {
  return path.join(pluginStoreDir(), "transport_cache.json");
}

function readCache() {
  const file = cachePath();
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

function writeCache(cache) {
  fs.mkdirSync(pluginStoreDir(), { recursive: true, mode: 0o700 });
  const file = cachePath();
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function recordWsFailure(providerKey, reason) {
  const cache = readCache();
  cache[providerKey] = {
    reason: [CLI_FALLBACK, WS_HANDSHAKE].includes(reason) ? reason : "unknown",
    timestamp: Date.now()
  };
  writeCache(cache);
}

export function clearWsFailure(providerKey) {
  const cache = readCache();
  if (!(providerKey in cache)) return;
  delete cache[providerKey];
  writeCache(cache);
}

function inCooldown(providerKey) {
  const failure = readCache()[providerKey];
  return failure !== undefined && Date.now() - failure.timestamp < WS_COOLDOWN_MS;
}

export function isCustomResponsesProvider(provider) {
  if (provider.auth === "chatgpt_oauth") return false;
  if (provider.wireApi !== "responses") {
    throw new Error(`Unsupported wire_api="${provider.wireApi}". Use wire_api="responses".`);
  }
  return true;
}

export function resolveTransportPlan(provider, transportMode) {
  // The built-in OpenAI provider owns transport negotiation for OAuth sessions.
  if (!isCustomResponsesProvider(provider)) {
    return { transportMode, transportPolicy: "cli-default", providerKey: null };
  }
  const providerKey = `${provider.id}:${provider.baseUrl}`;
  const supportsWebsockets = transportMode === "ws-first" && !inCooldown(providerKey);
  return { transportMode, transportPolicy: supportsWebsockets ? "ws-enabled" : "stream-only",
    providerKey, supportsWebsockets };
}

// Only diagnostic events carry transport signals. Never search agent text or command output.
function diagnosticMessage(source, line) {
  const text = line.trim();
  if (!text.startsWith("{")) return source === "stderr" ? stripVTControlCharacters(text) : null;
  let event;
  try { event = JSON.parse(text); } catch { return null; }
  if (event.type === "turn.failed") return event.error?.message;
  const diagnostic = event.type === "item.completed" ? event.item : event;
  if (diagnostic?.type === "error" || diagnostic?.type === "warning") return diagnostic.message;
  return null;
}

export function detectWsFallback(source, line) {
  const message = diagnosticMessage(source, line);
  if (typeof message !== "string") return null;
  // CLI stderr may prefix the message with a tracing timestamp, level and Rust module.
  const text = message.replace(/^(?:\d{4}-\d\d-\d\dT\S+\s+)?(?:\[?(?:WARN(?:ING)?|ERROR)\]?:?\s+)?(?:codex[\w:]*:\s+)?/i, "");
  if (/^falling back from websockets? to https transport(?:[.:]|$)/i.test(text)) return CLI_FALLBACK;
  if (/^(?:websockets?|ws) (?:handshake|upgrade) (?:failed|failure|error|rejected)\b/i.test(text) ||
      /^(?:websocket: bad handshake|failed to (?:complete|perform) (?:the )?websocket handshake)\b/i.test(text)) {
    return WS_HANDSHAKE;
  }
  return null;
}
