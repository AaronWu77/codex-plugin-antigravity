// Bundle mcp/ui/app.js + styles.css into a single self-contained HTML file (mcp/dist/dashboard.html)
import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(__dirname, "ui", "styles.css"), "utf8");

const result = await esbuild.build({
  entryPoints: [path.join(__dirname, "ui", "app.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  write: false
});

const js = result.outputFiles[0].text;
const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Codex Monitor</title>
<style>${css}</style>
</head>
<body>
<div id="app"><div class="shell"><div class="empty-hint">正在加载 Codex 状态…</div></div></div>
<script>${js}</script>
</body>
</html>`;

const distDir = path.join(__dirname, "dist");
fs.mkdirSync(distDir, { recursive: true });
const outPath = path.join(distDir, "dashboard.html");
fs.writeFileSync(outPath, html, "utf8");
console.log(`Bundled ${outPath} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
