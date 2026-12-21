# Antigravity Context Guard

[![CI](https://github.com/sjxlycz/antigravity-context-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/sjxlycz/antigravity-context-guard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-10B981.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-0EA5E9.svg)](#)

[English](#english) · [简体中文](#简体中文)

---

<a id="english"></a>

## English

**Antigravity Context Guard** is a zero-dependency, cross-platform (Windows / macOS / Linux) plugin for **Google Antigravity** that monitors live context window occupancy across all your local conversations and tells you **when to run `/compact`** vs. **when to start a fresh conversation**.

### Why Context Guard?

Even on 1M-token models (such as Gemini 4 Neon / Carbon / Hydrogen), real-world agentic coding sessions start experiencing **higher latency, cache-miss cost spikes, and attention dilution (context rot)** well before hitting the hard window limit — typically around **150K–250K tokens**.

Context Guard gives you:
- **Multi-session live dashboard** (Antigravity Aux Pane Sidecar + standalone browser UI): progress bars with threshold ticks, inline SVG token growth sparklines with compaction markers, cache hit ratio, peak single-step spike, and ETA to thresholds.
- **Zero-token in-chat reminders**: when a session crosses your `/compact` or **New Chat** threshold at the start of a turn (`PreInvocation`, `invocationNum == 0`), it injects a clean inline Markdown callout via `metadata.user_markdown` with `systemMessage: ""` — **0 tokens added to the model context**, debounced so it never spams.
- **Smart `/compact` vs. New Chat distinction**:
  - **Suggest `/compact`** (default `≥ 65%` of working budget): condense verbose tool logs while staying on the same task.
  - **Suggest New Chat** (default `≥ 85%`, or **≥ 2 compactions** with context rising again): prevents compounding summary loss after repeated compactions, with a 1-click **Copy Handoff** summary prompt.
- **Native MCP tools & Agent Skill**: ask Antigravity directly *"Which sessions need `/compact` right now?"* or *"Check my current session context"*.
- **100% local & privacy-first**: reads local `transcript.jsonl` files read-only, makes zero outbound network requests, and includes a **Privacy Mode** to mask session titles during screen sharing.

### Quick Install

```bash
agy plugin install https://github.com/sjxlycz/antigravity-context-guard
```

Or clone manually into your global Antigravity plugins directory:

```bash
# macOS / Linux
git clone https://github.com/sjxlycz/antigravity-context-guard.git ~/.gemini/config/plugins/antigravity-context-guard

# Windows PowerShell
git clone https://github.com/sjxlycz/antigravity-context-guard.git "$env:USERPROFILE\.gemini\config\plugins\antigravity-context-guard"
```

> Note: Because this plugin bundles a Sidecar dashboard declaring `allows_user_interactions`, enable it once from **Plugins → Installed → Context Guard** in the Antigravity App.

### Standalone Dashboard (for CLI / IDE Users)

You can also run the live dashboard directly in any browser without the Sidecar host:

```bash
npm run dashboard
# Opens on http://127.0.0.1:47831
```

### Architecture

```mermaid
flowchart LR
    AGY["Google Antigravity"] -->|hooks.json| Hook["src/hook-handler.mjs"]
    Hook -->|Zero-Token user_markdown| AGY
    Disk["~/.gemini/*/brain/*/transcript.jsonl"] -->|Read-only scan| Core["src/context-monitor.mjs"]
    Hook --> Core
    AGY -->|MCP stdio| MCP["src/mcp-server.mjs"] --> Core
    AGY -->|Sidecar Aux Pane| Dash["sidecars/dashboard/server.mjs"] --> Core
    Dash --> UI["sidecars/dashboard/index.html"]
```

### MCP Tools

| Tool | Description |
| :--- | :--- |
| `context_guard_status` | Scan all local sessions (`maxSessions`, `alertsOnly`, `sortBy: recent\|usage`, `includeSubagents`) |
| `context_guard_session` | Deep-dive metrics, token growth curve, peak spike & advice for a specific (or current) session |
| `context_guard_config` | View or update thresholds (`budgetCap`, `compactPct`, `newChatPct`, `maxCompactions`, `chatNotice`, `maskTitles`, `language`) |

### Configuration Defaults

Stored in `~/.antigravity-context-guard/config.json` (or `$PLUGIN_DATA/config.json`):

| Key | Default | Description |
| :--- | :---: | :--- |
| `enabled` | `true` | Master switch for monitoring & reminders |
| `budgetCap` | `256000` | Quality-optimal working context ceiling (`0` = full native model window) |
| `compactPct` | `65` | Percentage of budget to recommend `/compact` |
| `newChatPct` | `85` | Percentage of budget to recommend starting a new conversation |
| `maxCompactions` | `2` | Recommend a new conversation after this many compactions |
| `chatNotice` | `true` | Emit one-time zero-token inline Markdown reminders in chat |
| `maskTitles` | `false` | Replace prompt-derived titles with short session IDs |
| `language` | `"auto"` | `"auto"`, `"en"`, or `"zh"` |

### Development & Testing

```bash
npm run check
npm test
```

---

<a id="简体中文"></a>

## 简体中文

**Antigravity Context Guard** 是一款专为 **Google Antigravity** 打造的零依赖、跨平台（Windows / macOS / Linux）多会话上下文监控插件，用于实时追踪每个本地会话的上下文占用，并智能提醒你**何时执行 `/compact` 压缩对话**、**何时开启新对话**。

### 核心功能

- **多会话实时监控面板**（支持 Antigravity 侧边栏 Sidecar + 独立浏览器运行）：
  - 实时进度条 + 压缩/新开双阈值刻度线 + **SVG 上下文增长趋势曲线**（绿色圆点标记历次压缩位置）。
  - 展示精确 Token 占用、模型原生窗口占比、缓存命中率、单步最大涨幅、已压缩次数与预计触线轮数。
  - 支持一键跳转会话、复制 `/compact`、新建对话、一键复制“新对话交接总结指令”。
- **对话内零 Token 提醒**：
  - 在回合开始（`PreInvocation` 且 `invocationNum == 0`）首次跨阈值时，通过 `metadata.user_markdown` 插入一次性内联提醒（`systemMessage: ""`，**0 Token 消耗，完全不占模型上下文**），并在压缩回落后自动重置，绝不刷屏。
- **区分「该压缩」还是「该开新对话」**：
  - 针对 1M 大窗口模型默认采用 **256K 质量警戒上限**（可在面板一键切换 `128K / 200K / 256K / 500K / 模型原生`），避免上下文过度膨胀导致的延迟飙升与注意力稀释。
  - **建议 `/compact`**（默认 `≥ 65%`）：还在推进同一任务，压缩早期冗余日志即可继续。
  - **建议开新对话**（默认 `≥ 85%`，或**已连续压缩 ≥ 2 次**且上下文再次回升）：避免多次压缩导致关键细节丢失。
- **MCP 工具与内置 Skill**：可直接在对话里询问 *“查看所有会话的上下文状态”* 或 *“哪些会话需要压缩了”*。
- **100% 本地隐私安全**：仅本地只读扫描 `transcript.jsonl`，零遥测、零外网请求，并提供隐私模式一键隐藏会话标题。

### 快速安装

```bash
agy plugin install https://github.com/sjxlycz/antigravity-context-guard
```

或手动克隆到 Antigravity 全局插件目录：

```powershell
# Windows PowerShell
git clone https://github.com/sjxlycz/antigravity-context-guard.git "$env:USERPROFILE\.gemini\config\plugins\antigravity-context-guard"
```

```bash
# macOS / Linux
git clone https://github.com/sjxlycz/antigravity-context-guard.git ~/.gemini/config/plugins/antigravity-context-guard
```

CLI / IDE 用户也可直接启动独立 Web 监控面板：

```bash
npm run dashboard
# 浏览器打开 http://127.0.0.1:47831
```

## License

MIT © [sjxlycz](https://github.com/sjxlycz)
