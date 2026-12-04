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

### 方式一：Antigravity Desktop 2.0 / IDE（全局安装，推荐）

直接克隆到 Antigravity 全局插件目录并安装依赖（MCP 监控面板需要运行 `npm ci` 安装依赖）：

**Windows PowerShell：**

```powershell
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git "$env:USERPROFILE\.gemini\config\plugins\codex"
Set-Location "$env:USERPROFILE\.gemini\config\plugins\codex"
npm ci
```

**macOS / Linux：**

```bash
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git ~/.gemini/config/plugins/codex
cd ~/.gemini/config/plugins/codex
npm ci
```

完成后重启或按 `Ctrl + R` / `Cmd + R` 重载 Antigravity，输入 `/skills` 即可看到 **`codex`** 在所有工作区生效。

### 方式二：`agy` CLI 安装

```bash
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git
cd codex-plugin-antigravity
npm ci
agy plugin install .
agy plugin list
```

### 方式三：仅在单个项目工作区启用

```bash
git clone https://github.com/AaronWu77/codex-plugin-antigravity.git /path/to/your/project/.agents/plugins/codex
cd /path/to/your/project/.agents/plugins/codex
npm ci
```

### 验证安装

在 Antigravity 中直接询问 **“检查 Codex 是否配置好”**，或在终端运行：

```bash
node scripts/codex-runner.mjs setup
```

---

## Codex 沙箱与权限说明

本插件通过非交互式 `codex exec` 调用 Codex CLI，默认不使用 `--dangerously-bypass-approvals-and-sandbox`：

- **默认只读沙箱（`read-only`）**：`review`、`adversarial-review` 以及未加 `--write` 的 `task` 均运行在 `-s read-only` 模式下，仅可读取与分析代码，无法修改文件。
- **工作区写入沙箱（`--write` / `workspace-write`）**：传入 `--write` 时启用 `-s workspace-write`，**仅允许修改当前工作目录（`cwd`）内的文件**。若未打开对应工作区、或需要修改 `cwd` 之外的目录（例如 `~/.gemini/` 或其他仓库），沙箱会拦截写入，需将 `cwd` 切换到目标目录后再执行。
- **全权限模式（`--sandbox danger-full-access`）**：仅当在受信任环境中确实需要联网安装依赖或跨目录写入时，可显式传入 `--sandbox danger-full-access`。
- **非 Git 目录与 Windows 兼容**：在非 Git 目录下 `codex-runner.mjs` 会自动补充 `--skip-git-repo-check`；Windows 下会自动关闭子进程 `stdin` 并在 `turn.completed` 后提供 `10s` 退出兜底，避免进程卡死。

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
