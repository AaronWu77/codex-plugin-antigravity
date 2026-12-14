// Shared plugin configuration, ChatGPT model defaults, and anti-defensive instructions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ALLOWED_MODELS = ["gpt-6.3-astra", "gpt-6.2-sol"];
export const ALLOWED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const ALLOWED_TRANSPORT_MODES = ["ws-first", "stream-only"];

const MODEL_ALIASES = new Map([
  ["gpt-6.3-astra", "gpt-6.3-astra"],
  ["6.3-astra", "gpt-6.3-astra"],
  ["6.3astra", "gpt-6.3-astra"],
  ["gpt6.3-astra", "gpt-6.3-astra"],
  ["astra", "gpt-6.3-astra"],
  ["gpt-6.2-sol", "gpt-6.2-sol"],
  ["6.2-sol", "gpt-6.2-sol"],
  ["6.2sol", "gpt-6.2-sol"],
  ["gpt6.2-sol", "gpt-6.2-sol"],
  ["sol", "gpt-6.2-sol"]
]);

export const DEFAULT_SETTINGS = {
  taskModel: "gpt-6.3-astra",
  reviewModel: "gpt-6.2-sol",
  defaultEffort: "high",
  transportMode: "ws-first",
  antiDefensive: true,
  mergeRemote: false,
  remoteHost: ""
};

export const ANTI_DEFENSIVE_INSTRUCTIONS = [
  "Engineering & Communication Contract:",
  "1. No defensive coding: Trust internal types, module invariants, and caller contracts. Fail fast on broken invariants instead of adding speculative try/catch wrappers, silent no-op fallbacks, redundant null/type checks on internal arguments, or unrequested backwards-compatibility shims. Validate only at real external/IO boundaries.",
  "2. Direct, surgical edits: Change target code cleanly in place. Do not leave dead fallback branches, duplicate helper wrappers, or 'just in case' guards.",
  "3. No defensive prose: Lead directly with the root cause, exact file/line evidence, and concrete changes or verdict. Omit disclaimers, hedging ('to be safe...', 'without breaking existing logic...'), and generic caveats."
].join("\n");

export function pluginStoreDir() {
  const base = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return path.join(base, "antigravity-plugin");
}

export function settingsPath() {
  return path.join(pluginStoreDir(), "settings.json");
}

export function loadSettings() {
  const p = settingsPath();
  try {
    if (fs.existsSync(p)) {
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      return {
        taskModel: typeof raw.taskModel === "string" && raw.taskModel.trim() ? raw.taskModel.trim() : DEFAULT_SETTINGS.taskModel,
        reviewModel: typeof raw.reviewModel === "string" && raw.reviewModel.trim() ? raw.reviewModel.trim() : DEFAULT_SETTINGS.reviewModel,
        defaultEffort: ALLOWED_EFFORTS.includes(raw.defaultEffort) ? raw.defaultEffort : DEFAULT_SETTINGS.defaultEffort,
        transportMode: ALLOWED_TRANSPORT_MODES.includes(raw.transportMode) ? raw.transportMode : DEFAULT_SETTINGS.transportMode,
        antiDefensive: typeof raw.antiDefensive === "boolean" ? raw.antiDefensive : DEFAULT_SETTINGS.antiDefensive,
        mergeRemote: typeof raw.mergeRemote === "boolean" ? raw.mergeRemote : DEFAULT_SETTINGS.mergeRemote,
        remoteHost: typeof raw.remoteHost === "string" && raw.remoteHost.trim() ? raw.remoteHost.trim() : DEFAULT_SETTINGS.remoteHost,
        providerModels: raw.providerModels && typeof raw.providerModels === "object" && !Array.isArray(raw.providerModels) ? raw.providerModels : {}
      };
    }
  } catch {
    // ignore corrupt file and fall back to defaults
  }
  return { ...DEFAULT_SETTINGS, providerModels: {} };
}

function normalizeModelChoice(input, fallback) {
  const s = String(input ?? "").trim();
  if (!s) return fallback;
  return MODEL_ALIASES.get(s.toLowerCase().replace(/\s+/g, "")) || s;
}

export function saveSettings(patch) {
  const current = loadSettings();
  const next = { ...current, providerModels: { ...(current.providerModels || {}) } };
  const targetProvider = typeof patch.provider === "string" && patch.provider.trim() ? patch.provider.trim() : "";
  if (targetProvider && targetProvider !== "chatgpt") {
    const prev = next.providerModels[targetProvider] || {};
    const entry = { ...prev };
    if (patch.taskModel !== undefined) entry.taskModel = normalizeModelChoice(patch.taskModel, prev.taskModel);
    if (patch.reviewModel !== undefined) entry.reviewModel = normalizeModelChoice(patch.reviewModel, prev.reviewModel);
    next.providerModels[targetProvider] = entry;
  } else {
    if (patch.taskModel !== undefined) {
      next.taskModel = resolveModel(patch.taskModel, current.taskModel);
    }
    if (patch.reviewModel !== undefined) {
      next.reviewModel = resolveModel(patch.reviewModel, current.reviewModel);
    }
  }
  if (patch.defaultEffort !== undefined) {
    next.defaultEffort = resolveEffort(patch.defaultEffort, current.defaultEffort);
  }
  if (patch.transportMode !== undefined) {
    next.transportMode = resolveTransportMode(patch.transportMode, current.transportMode);
  }
  if (typeof patch.antiDefensive === "boolean") {
    next.antiDefensive = patch.antiDefensive;
  }
  if (typeof patch.mergeRemote === "boolean") {
    next.mergeRemote = patch.mergeRemote;
  }
  if (typeof patch.remoteHost === "string" && patch.remoteHost.trim()) {
    next.remoteHost = patch.remoteHost.trim();
  }
  const dir = pluginStoreDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
  return next;
}

/**
 * Resolve a user/agent supplied model name or shorthand alias into one of the
 * two locked models (`gpt-6.3-astra` or `gpt-6.2-sol`).
 */
export function resolveModel(input, fallback) {
  if (!input || !String(input).trim()) {
    return fallback;
  }
  const key = String(input).trim().toLowerCase().replace(/\s+/g, "");
  const mapped = MODEL_ALIASES.get(key);
  if (!mapped) {
    throw new Error(
      `Unsupported Codex model "${input}". Allowed models: ${ALLOWED_MODELS.join(", ")} (shorthands: astra, sol).`
    );
  }
  return mapped;
}

export function resolveEffort(input, fallback = "high") {
  if (!input || !String(input).trim()) {
    return fallback;
  }
  const key = String(input).trim().toLowerCase();
  if (!ALLOWED_EFFORTS.includes(key)) {
    throw new Error(
      `Unsupported reasoning effort "${input}". Allowed values: ${ALLOWED_EFFORTS.join(", ")}.`
    );
  }
  return key;
}

export function resolveTransportMode(input, fallback = DEFAULT_SETTINGS.transportMode) {
  const mode = String(input ?? "").trim().toLowerCase();
  if (!mode) return fallback;
  if (!ALLOWED_TRANSPORT_MODES.includes(mode)) {
    throw new Error(`Unsupported transport mode "${input}". Allowed values: ${ALLOWED_TRANSPORT_MODES.join(", ")}.`);
  }
  return mode;
}
