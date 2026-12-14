#!/usr/bin/env node
// Codex Monitor MCP App Server for Google Antigravity
// Exposes:
//  - ui://codex/dashboard.html (MCP App single-file UI)
//  - codex_dashboard (Global sidebar entrypoint + Aux Pane entrypoint + Inline card)
//  - codex_app_refresh / codex_app_save_settings / codex_app_job_detail (App-only tools)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { extractLogActivity, readHeadText, readTailText, resolveFileUris, statOf } from "../scripts/lib/cache.mjs";
import { paths as jobPaths, readMeta } from "../scripts/lib/jobs.mjs";
import { activeSecrets, deleteProvider, fetchProviderModels, redactSecrets, safeJson, saveProvider, setDefaultProvider, testProviderConnection } from "../scripts/lib/providers.mjs";
import { saveSettings } from "../scripts/lib/settings.mjs";
import { buildDashboardSnapshot, computeSnapshotEtag, JOB_TRANSPORT_FIELDS } from "../scripts/lib/usage.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "dist", "dashboard.html");
const APP_URI = "ui://codex/dashboard.html";

function formatSummaryText(snap) {
  const winSummary =
    snap.rateLimits?.windows?.length > 0
      ? snap.rateLimits.windows
          .map((w) => `${w.label}: ${w.remainingPercent}% remaining (${w.usedPercent}% used)`)
          .join(", ")
      : "no active rate-limit window reported";
  const todayM = (Number(snap.tokenStats?.todayTokens || 0) / 1_000_000).toFixed(1);
  const totalM = (Number(snap.tokenStats?.totalTokens || 0) / 1_000_000).toFixed(1);
  const route = snap.providers.find(p => p.id === snap.viewedProvider);
  return [
    `Codex Monitor (${route.label})`,
    route.auth === "api_key" ? (snap.billing?.spend != null ? `- Organization spend (UTC month): USD ${snap.billing.spend.toFixed(2)}` : "- API key provider") : `- Quota: ${winSummary}${snap.rateLimits?.resetVouchers ? ` | Reset vouchers: ${snap.rateLimits.resetVouchers}` : ""}`,
    `- Tokens: Today ${todayM}M | Cumulative ${totalM}M`,
    `- Default provider: ${snap.defaultProvider} | Models: ${route.models.map(m => m.alias).join(", ")}`
  ].join("\n");
}

const server = new McpServer(
  {
    name: "codex-monitor",
    version: "0.2.0"
  },
  {
    capabilities: {
      resources: {},
      tools: {}
    }
  }
);

// 1. UI Resource
server.registerResource(
  "codex-dashboard-ui",
  APP_URI,
  {
    title: "Codex Monitor",
    description: "Codex quota, token usage, routing controls, and recent requests dashboard.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false
      }
    }
  },
  async (uri) => {
    const html = fs.readFileSync(HTML_PATH, "utf8");
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "text/html;profile=mcp-app",
          text: html,
          _meta: {
            ui: {
              prefersBorder: false
            }
          }
        }
      ]
    };
  }
);

// 2. Main Dashboard Tool (Left Sidebar `global` + Right Side Pane `aux_pane` + Chat inline)
server.registerTool(
  "codex_dashboard",
  {
    title: "Codex",
    description:
      "Open the Codex Monitor panel to inspect live ChatGPT/Codex quota (7d / 5h remaining %), today & cumulative token usage, model routing settings (gpt-6.3-astra / gpt-6.2-sol), and recent Codex requests.",
    inputSchema: {
      provider: z.string().optional(),
      forceRefresh: z.boolean().optional().describe("Force a live refresh from codex app-server")
    },
    _meta: {
      ui: {
        resourceUri: APP_URI
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex" },
          { type: "global", title: "Codex" }
        ]
      }
    }
  },
  async (args) => {
    const snap = await buildDashboardSnapshot(args);
    return {
      content: [{ type: "text", text: formatSummaryText(snap) }],
      structuredContent: snap
    };
  }
);

// 3. App-only Tool: Refresh live snapshot
server.registerTool(
  "codex_app_refresh",
  {
    title: "Refresh Codex Monitor",
    description: "App-only live refresh.",
    inputSchema: {
      provider: z.string().optional(),
      forceRefresh: z.boolean().optional(),
      etag: z.string().optional()
    },
    _meta: {
      ui: {
        visibility: ["app"]
      }
    }
  },
  async (args) => {
    if (args.forceRefresh === false && args.etag) {
      const currentEtag = computeSnapshotEtag({ provider: args.provider });
      if (args.etag === currentEtag) {
        return {
          content: [{ type: "text", text: "unchanged" }],
          structuredContent: { unchanged: true, etag: currentEtag }
        };
      }
    }
    const snap = await buildDashboardSnapshot({ provider: args.provider, forceRefresh: args.forceRefresh !== false });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snap
    };
  }
);

// 4. App-only Tool: Save plugin routing & anti-defensive settings
server.registerTool(
  "codex_app_save_settings",
  {
    title: "Save Codex Plugin Settings",
    description: "App-only settings persistence.",
    inputSchema: {
      provider: z.string().optional(),
      taskModel: z.string().optional(),
      reviewModel: z.string().optional(),
      defaultEffort: z.string().optional(),
      transportMode: z.enum(["ws-first", "stream-only"]).optional(),
      antiDefensive: z.boolean().optional(),
      mergeRemote: z.boolean().optional()
    },
    _meta: {
      ui: {
        visibility: ["app"]
      }
    }
  },
  async (args) => {
    saveSettings(args || {});
    const snap = await buildDashboardSnapshot({ provider: args.provider });
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: snap
    };
  }
);

function appTool(name, title, inputSchema, action) {
  server.registerTool(name, { title, inputSchema, _meta: { ui: { visibility: ["app"] } } }, async args => {
    try {
      const structuredContent = await action(args);
      return { content: [{ type: "text", text: "ok" }], structuredContent };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: redactSecrets(err.message) }] };
    }
  });
}

const providerId = { id: z.string().min(1) };
appTool("codex_app_save_provider", "Save provider", {
  ...providerId, label: z.string(), aliases: z.array(z.string()).optional(), baseUrl: z.string(),
  wireApi: z.enum(["responses", "chat"]), retryPolicy: z.enum(["default", "none", "aggressive"]),
  models: z.array(z.object({ alias: z.string(), id: z.string(), effort: z.enum(["low", "medium", "high", "xhigh", "max"]) })),
  apiKey: z.string().optional(), adminKey: z.string().optional()
}, args => ({ id: saveProvider(args) }));
appTool("codex_app_delete_provider", "Delete provider", providerId, ({ id }) => ({ defaultProvider: deleteProvider(id) }));
appTool("codex_app_set_default_provider", "Set default provider", providerId, ({ id }) => ({ defaultProvider: setDefaultProvider(id) }));
const probeInput = { ...providerId, draft: z.object({ baseUrl: z.string(), apiKey: z.string().optional(),
  wireApi: z.enum(["responses", "chat"]), retryPolicy: z.enum(["default", "none", "aggressive"]) }).optional() };
appTool("codex_app_fetch_models", "Fetch provider models", probeInput, async ({ id, draft }) => ({ models: await fetchProviderModels(id, draft) }));
appTool("codex_app_test_provider", "Test provider connection", probeInput, ({ id, draft }) => testProviderConnection(id, draft));

// 5. App-only Tool: Fetch full output or live tail of a plugin job
server.registerTool(
  "codex_app_job_detail",
  {
    title: "Get Codex Job Output",
    description: "App-only job output reader.",
    inputSchema: {
      jobId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
      tailBytes: z.number().int().min(1024).max(65536).optional()
    },
    _meta: {
      ui: {
        visibility: ["app"]
      }
    }
  },
  async ({ jobId, tailBytes }) => {
    const meta = readMeta(jobId);
    if (!meta) throw new Error("Unknown job.");
    const secrets = activeSecrets();
    const fields = ["id", "kind", "mode", "status", "phase", "providerId", "providerLabel", "baseUrl", "model", "effort", "cwd",
      ...JOB_TRANSPORT_FIELDS, "summary", "createdAt", "finishedAt", "sessionId", "tokens", "modifiedFiles", "exitCode"];
    const safeMeta = JSON.parse(safeJson(Object.fromEntries(fields.map(key => [key, meta[key]])), secrets));
    const p = jobPaths(jobId);
    const limit = tailBytes ?? 16384;
    const isRunning = meta.status === "running" || meta.status === "starting";
    const outStat = statOf(p.output);
    const hasOutput = outStat.size >= 0;
    const redact = (text) => redactSecrets(text, secrets);

    let output = "";
    let activity = "";
    let truncated = false;

    if (isRunning || !hasOutput) {
      const tail = readTailText(p.log, limit);
      output = redact(tail.text).trim();
      truncated = tail.truncated;
      activity = extractLogActivity(tail.text, {
        fallback: meta.phase || "",
        redact,
        maxLength: 120
      });
    } else {
      output = redact(readHeadText(p.output, limit)).trim();
      truncated = outStat.size > limit;
    }

    const fileUris = resolveFileUris(meta.modifiedFiles, meta.cwd, { redact });
    return {
      content: [{ type: "text", text: output.slice(0, 200) || "empty" }],
      structuredContent: {
        jobId,
        meta: safeMeta,
        output,
        isRunning,
        activity,
        truncated,
        fileUris
      }
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
