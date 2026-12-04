<div align="center">

<img src="../assets/logo.svg" width="88" height="88" alt="Codex Plugin Logo" />

# Codex Plugin for Antigravity

**在 Google Antigravity 中直接协同调用 OpenAI Codex（`gpt-6.2-astra` & `gpt-6.2-sol`）**

[English](../README.md) | **简体中文（当前）**

任务委派 · 只读/对抗代码审查 · MCP 实时额度与用量监控面板 · 多线路路由 · SSH 远端用量合并

[**更新日志**](./../CHANGELOG.md) · [**致谢与声明 (NOTICE)**](./../NOTICE) · [**Releases**](https://github.com/AaronWu77/codex-plugin-antigravity/releases) · [**Issues**](https://github.com/AaronWu77/codex-plugin-antigravity/issues)

</div>

> **非官方关联声明**
>
> **本项目为独立开源项目，与 Google LLC 或 OpenAI 无任何隶属或官方合作关系。**
> 文中提及的 "Antigravity"、"OpenAI" 和 "Codex" 仅用于兼容性与功能描述。

---

## 核心特性

- **Codex Monitor 监控面板（`mcp/`）**：基于 `@modelcontextprotocol/ext-apps` 的侧边栏实时面板（`codex_dashboard`），支持 5h/7d 限额胶囊、重置券提醒、今日/近7日/累计 Token 统计，以及可展开的最近请求详情（`Input / Output / Cache W / Cache R`）。
- **反防御任务委派与代码审查**：通过自然语言（或在 `agy` CLI 中使用 `/codex:*`）触发只读代码审查、对抗式架构评审或 `--write` 自动修复任务。
- **多线路 Provider 管理**：支持 ChatGPT OAuth（`gpt-6.2-astra` / `gpt-6.2-sol`）及自定义 OpenAI 兼容 API 线路，内置密钥脱敏与连通性测试。
- **SSH 远端用量合并与断线轮询**：支持配置远端开发机（`config --remote-host <ssh-host>`）统一合并用量；当远端服务器离线或重启时，面板每 `10s` 自动轮询重连。
- **高可靠后台任务与统计**：在 `thread.started` 时提前落盘 `sessionId`，为运行中/失败任务自动回退读取 rollout `.jsonl` 用量，消除 `WS` 与 `本地` 重复卡片，并修复 Windows 下 `codex exec` 完成后卡死不退出的问题。

---

## 环境要求

- **OpenAI Codex CLI**：`npm install -g @openai/codex`（已通过 `codex login` 登录或已配置 API 线路）
- **Node.js**：`>= 22.0.0`
- **Google Antigravity**：Desktop / IDE / `agy` CLI

---

## 安装方式

Windows PowerShell：

```powershell
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git "$env:USERPROFILE\.gemini\config\plugins\codex"
Set-Location "$env:USERPROFILE\.gemini\config\plugins\codex"
npm ci
```

macOS / Linux：

```bash
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git ~/.gemini/config/plugins/codex
cd ~/.gemini/config/plugins/codex
npm ci
```

安装完成后可运行以下命令验证环境：

```bash
node scripts/codex-runner.mjs setup
```

---

## 常用命令

| 使用场景 | 对应命令 / 工具 |
|---|---|
| 打开监控面板 | MCP 工具 `codex_dashboard` |
| 检查环境与登录状态 | `node scripts/codex-runner.mjs setup` |
| 只读代码审查 | `node scripts/codex-runner.mjs review [--base main]` |
| 对抗式设计审查 | `node scripts/codex-runner.mjs adversarial-review` |
| 委派排查或编码修改 | `node scripts/codex-runner.mjs task [--write] [--background] "<prompt>"` |
| 配置 SSH 远端主机 | `node scripts/codex-runner.mjs config --remote-host <host> --merge-remote on` |

所有配置、凭据与任务日志均仅保存在本地 `${CODEX_HOME:-~/.codex}/antigravity-plugin/` 目录中。

---

## 本地开发与测试

```bash
npm ci
npm run build:ui   # 将 mcp/ui/* 打包为 mcp/dist/dashboard.html
npm run check      # 语法检查所有核心脚本
npm test           # 运行 node --test tests/*.test.mjs
```

---

## 致谢

衷心感谢以下开源项目的作者与贡献者：

- **[`vacuityv/codex-plugin-antigravity`](https://github.com/vacuityv/codex-plugin-antigravity)** — 感谢上游作者开源了最初的 Antigravity Codex 插件架构、Runner、Skills 与斜杠命令体系。
- **[`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc)** — 感谢其为将 Codex CLI 集成至 AI 编程宿主环境提供的开创性思路。

完整授权与署名信息请参阅 [`NOTICE`](./../NOTICE) 与 [`LICENSE`](./../LICENSE)。
