import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { probeAppServer, providerEnv } from "./codex.mjs";
import { ALLOWED_MODELS, pluginStoreDir, resolveEffort, resolveModel } from "./settings.mjs";

const CHATGPT = { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" };
export const DEFAULT_MODELS = ALLOWED_MODELS.map(id => ({ alias: id, id, effort: "high" }));
export const OPENAI_BASE = "https://api.openai.com/v1";
const seed = { version: 1, defaultProvider: CHATGPT.id, providers: [CHATGPT] };

function writeJson(name, data, createOnly = false) {
  const dir = pluginStoreDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, name);
  const tmp = dest + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    if (createOnly) fs.linkSync(tmp, dest);
    else fs.renameSync(tmp, dest);
  } catch (err) {
    if (!createOnly || err.code !== "EEXIST") throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readJson(name, initial) {
  const file = path.join(pluginStoreDir(), name);
  if (!fs.existsSync(file)) writeJson(name, initial, true);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function loadProviders() {
  const registry = readJson("providers.json", seed);
  if (registry.version !== 1) throw new Error("Unsupported providers.json version.");
  return registry;
}

function credentials() {
  const data = readJson("credentials.json", {});
  if (process.platform !== "win32") {
    const file = path.join(pluginStoreDir(), "credentials.json");
    if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  }
  return data;
}

export function resolveProvider(id, registry = loadProviders()) {
  const name = id ?? registry.defaultProvider;
  const provider = registry.providers.find(p => p.id === name || p.aliases.includes(name));
  if (!provider) throw new Error("Unknown provider. Use provider list to see available destinations.");
  return provider;
}

export function maskKey(key) {
  return key.length > 11 ? key.slice(0, 7) + "••••" + key.slice(-4) : "••••••••";
}

export function activeSecrets() {
  return [...Object.values(credentials()).flatMap(Object.values),
    process.env.OPENAI_API_KEY, process.env.OPENAI_ADMIN_KEY, process.env.AG_CODEX_REQUEST_KEY, process.env.CODEX_API_KEY].filter(Boolean);
}

export function redactSecrets(text, secrets = activeSecrets()) {
  const keys = secrets.filter(Boolean).flatMap(key => [key, JSON.stringify(key).slice(1, -1)]);
  let safe = text;
  for (const key of [...new Set(keys)].sort((a, b) => b.length - a.length)) {
    safe = safe.replaceAll(key, "[REDACTED]");
  }
  return safe.replace(/\bBearer[ \t]+(?:\[REDACTED\]|[^\s"',;\\}\]]+)/gi, "Bearer [REDACTED]");
}

export function safeJson(value, secrets = activeSecrets()) {
  return JSON.stringify(value, (_, v) => typeof v === "string" ? redactSecrets(v, secrets) : v, 2);
}

export function publicProviders(registry = loadProviders()) {
  const keys = credentials();
  return registry.providers.map(p => {
    const { apiKey, adminKey } = keys[p.id] || {};
    return { baseUrl: null, wireApi: null, retryPolicy: "default", models: DEFAULT_MODELS, ...p,
      keyConfigured: Boolean(apiKey), maskedKey: apiKey ? maskKey(apiKey) : null,
      adminKeyConfigured: Boolean(adminKey), maskedAdminKey: adminKey ? maskKey(adminKey) : null };
  });
}

function required(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(label + " is required.");
  return value.trim();
}

function routeId(value) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]*$/.test(value) || value in Object.prototype) {
    throw new Error("Use a lowercase provider ID or alias containing letters, digits, hyphens or underscores.");
  }
  return value;
}

function oneOf(value, choices) {
  if (!choices.includes(value)) throw new Error("Expected one of " + choices.join(", ") + ".");
  return value;
}

function normalizeUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Base URL must be HTTP(S) with no credentials, query or fragment.");
  }
  return url.href.replace(/\/+$/, "");
}

// Serialize cross-process read/modify/write operations on the two store files.
function changeStore(change) {
  fs.mkdirSync(pluginStoreDir(), { recursive: true });
  const lock = path.join(pluginStoreDir(), "providers.lock");
  try {
    fs.mkdirSync(lock);
  } catch (err) {
    if (err.code === "EEXIST") throw new Error("Provider store is busy. Retry the operation.");
    throw err;
  }
  try {
    return change(loadProviders(), credentials());
  } finally {
    fs.rmdirSync(lock);
  }
}

export function saveProvider(input) {
  return changeStore((registry, keys) => {
    const id = routeId(input.id);
    if (id === CHATGPT.id) throw new Error("ChatGPT uses Codex login.");
    const previous = registry.providers.find(p => p.id === id);
    const others = registry.providers.filter(p => p.id !== id);
    const aliases = (input.aliases ?? []).map(routeId);
    const names = [id, ...aliases, ...others.flatMap(p => [p.id, ...p.aliases])];
    if (new Set(names).size !== names.length) throw new Error("Provider IDs and aliases must be unique.");
    const models = (input.models ?? DEFAULT_MODELS).map(m => ({
      alias: required(m.alias, "Model alias"), id: required(m.id, "Model ID"), effort: resolveEffort(m.effort)
    }));
    if (!models.length || new Set(models.map(m => m.alias)).size !== models.length) {
      throw new Error("Add at least one model and give each model a unique alias.");
    }
    const baseUrl = normalizeUrl(input.baseUrl);
    const provider = { id, label: required(input.label, "Display name"), aliases, auth: "api_key", baseUrl,
      wireApi: oneOf(input.wireApi ?? "responses", ["responses", "chat"]),
      retryPolicy: oneOf(input.retryPolicy ?? "default", ["default", "none", "aggressive"]), models };
    if (input.adminKey && baseUrl !== OPENAI_BASE) throw new Error("Admin keys require the official OpenAI base URL.");
    const saved = previous?.baseUrl === baseUrl ? { ...keys[id] } : {};
    for (const field of ["apiKey", "adminKey"]) {
      if (input[field] !== undefined) {
        if (input[field].trim()) saved[field] = input[field].trim();
        else delete saved[field];
      }
    }
    const secrets = [...activeSecrets(), ...Object.values(saved)];
    if (safeJson(provider, secrets) !== JSON.stringify(provider, null, 2)) {
      throw new Error("Provider configuration contains a credential.");
    }
    // Invalidate old credentials before publishing a changed destination.
    if (previous?.baseUrl !== baseUrl && keys[id]) {
      delete keys[id];
      writeJson("credentials.json", keys);
    }
    registry.providers = previous ? registry.providers.map(p => p.id === id ? provider : p) : [...others, provider];
    writeJson("providers.json", registry);
    keys[id] = saved;
    writeJson("credentials.json", keys);
    return id;
  });
}

export function setProviderKey(id, key) {
  changeStore((registry, keys) => {
    const p = resolveProvider(id, registry);
    if (p.auth !== "api_key") throw new Error("ChatGPT uses Codex login.");
    const apiKey = required(key, "API key");
    if (safeJson(registry, [apiKey]) !== JSON.stringify(registry, null, 2)) throw new Error("Key appears in provider configuration.");
    keys[p.id] = { ...keys[p.id], apiKey };
    writeJson("credentials.json", keys);
  });
}

export function setDefaultProvider(id) {
  return changeStore(registry => {
    registry.defaultProvider = resolveProvider(required(id, "Provider ID"), registry).id;
    writeJson("providers.json", registry);
    return registry.defaultProvider;
  });
}

export function deleteProvider(id) {
  return changeStore((registry, keys) => {
    const p = resolveProvider(required(id, "Provider ID"), registry);
    if (p.id === CHATGPT.id) throw new Error("The built-in ChatGPT provider cannot be deleted.");
    delete keys[p.id];
    writeJson("credentials.json", keys);
    registry.providers = registry.providers.filter(item => item.id !== p.id);
    if (registry.defaultProvider === p.id) registry.defaultProvider = CHATGPT.id;
    writeJson("providers.json", registry);
    return registry.defaultProvider;
  });
}

export function resolveRoute(provider, flags, fallbackModel, settings) {
  if (provider.auth === "chatgpt_oauth") {
    return { model: resolveModel(flags.model, fallbackModel), effort: resolveEffort(flags.effort, settings.defaultEffort) };
  }
  const match = name => provider.models.find(m => m.alias === name) ?? provider.models.find(m => m.id === name);
  const saved = settings.providerModels?.[provider.id];
  const preferred = flags.model || (fallbackModel === settings.reviewModel ? saved?.reviewModel : saved?.taskModel) || fallbackModel;
  const model = flags.model ? match(flags.model) : match(preferred) ?? provider.models[0];
  if (!model) throw new Error("Unknown model for " + provider.label + ". Available aliases: " + provider.models.map(m => m.alias).join(", "));
  return { model: model.id, effort: resolveEffort(flags.effort, settings.defaultEffort || model.effort) };
}

function destinationKeys(provider) {
  return changeStore((registry, keys) => {
    const current = resolveProvider(provider.id, registry);
    if (current.baseUrl !== provider.baseUrl) throw new Error("Provider destination changed. Retry the operation.");
    return keys[current.id] ?? {};
  });
}

function requestKey(provider) {
  const key = destinationKeys(provider).apiKey;
  if (!key) throw new Error("Configure an API key for " + provider.label + ".");
  return key;
}

export function executionEnv(provider) {
  return providerEnv(provider.auth === "api_key" ? requestKey(provider) : undefined);
}

async function getJson(url, key) {
  let response;
  try {
    response = await fetch(url, { headers: { Authorization: "Bearer " + key },
      redirect: "error", signal: AbortSignal.timeout(8000) });
    if (response.ok) return await response.json();
  } catch (err) {
    throw new Error(err.name === "TimeoutError" ? "Provider request timed out." : "Provider request failed. Check the URL, response format and network.");
  }
  throw Object.assign(new Error("Provider returned HTTP " + response.status + "."), { status: response.status });
}

function probeDestination(id, draft) {
  if (!draft) {
    const provider = resolveProvider(id);
    return { provider, key: provider.auth === "api_key" ? requestKey(provider) : null };
  }
  const baseUrl = normalizeUrl(draft.baseUrl);
  const provider = { id: routeId(id), label: id, baseUrl, auth: "api_key",
    wireApi: oneOf(draft.wireApi, ["responses", "chat"]),
    retryPolicy: oneOf(draft.retryPolicy, ["default", "none", "aggressive"]) };
  // A saved key belongs to its saved destination. A draft URL change needs a new key.
  const key = draft.apiKey?.trim() || changeStore((registry, keys) => {
    const saved = registry.providers.find(p => p.id === id && p.baseUrl === baseUrl);
    return saved && keys[id]?.apiKey;
  });
  if (!key) throw new Error("Enter an API key for this destination.");
  return { provider, key };
}

async function modelIds(provider, key) {
  if (provider.auth !== "api_key") throw new Error("Model discovery requires an API provider.");
  const secrets = [...activeSecrets(), key];
  const data = await getJson(provider.baseUrl + "/models", key);
  if (!Array.isArray(data?.data) || data.data.some(m => typeof m?.id !== "string" || !m.id)) {
    throw new Error("Expected a model list with data[].id.");
  }
  return [...new Set(data.data.map(m => redactSecrets(m.id, secrets)))].sort();
}

export async function fetchProviderModels(providerId, draft) {
  const { provider, key } = probeDestination(providerId, draft);
  return modelIds(provider, key);
}

export async function testProviderConnection(providerId, draft) {
  const start = Date.now();
  const secrets = activeSecrets();
  try {
    const { provider, key } = probeDestination(providerId, draft);
    if (key) {
      secrets.push(key);
      await modelIds(provider, key);
    }
    await probeAppServer(provider, providerEnv(key));
    return { ok: true, status: 200, latencyMs: Date.now() - start, error: null };
  } catch (err) {
    return { ok: false, status: err.status ?? null, latencyMs: Date.now() - start, error: redactSecrets(err.message, secrets) };
  }
}

export async function fetchOpenAiAdminBilling(providerId) {
  const provider = resolveProvider(providerId);
  if (provider.baseUrl !== OPENAI_BASE) return null;
  const key = destinationKeys(provider).adminKey;
  if (!key) return null;
  const now = new Date();
  const startTime = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const endTime = Math.floor(now.getTime() / 1000);
  async function collect(endpoint) {
    const url = new URL(OPENAI_BASE + "/organization/" + endpoint);
    url.search = new URLSearchParams({ start_time: startTime, end_time: endTime, bucket_width: "1d" });
    const results = [];
    const seen = new Set();
    for (;;) {
      const body = await getJson(url, key);
      for (const bucket of body.data) results.push(...bucket.results);
      if (!body.next_page) return results;
      if (seen.has(body.next_page)) throw new Error("Repeated billing page.");
      seen.add(body.next_page);
      url.searchParams.set("page", body.next_page);
    }
  }
  try {
    const [costs, usage] = await Promise.all([collect("costs"), collect("usage/completions")]);
    return { startTime, endTime, currency: "USD", spend: costs.reduce((n, r) => n + Number(r.amount.value), 0),
      inputTokens: usage.reduce((n, r) => n + r.input_tokens, 0), outputTokens: usage.reduce((n, r) => n + r.output_tokens, 0) };
  } catch (err) {
    const errors = { 401: "Invalid Admin key.", 403: "Admin key lacks organization billing access.", 429: "Billing rate limit reached." };
    return { status: err.status ?? null, error: errors[err.status] ?? "Organization billing unavailable." };
  }
}
