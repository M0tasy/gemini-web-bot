**English** | [简体中文](README.zh-CN.md)

# gemini-web-bot

> **Zero-dependency local MCP server & CLI** that lets **Mira (Mirasim)**, **Claude Code**, **Cursor**, **Antigravity**, or any stdio MCP client offload heavy thinking, code reviews, architecture design, and long-context reading to your signed-in **Gemini Web** (`gemini.google.com`) quota — **0 primary-agent tokens burned while waiting**.

No public HTTPS tunnel (`ngrok` / `cloudflared`).  
No Gemini Developer Mode / US-English-only requirement.  
No `npm install`, no Playwright download, no cookie scraping, no OAuth proxy.

---

## Why `gemini-web-bot`?

When your primary coding agent (e.g., Antigravity, Claude Code, Cursor, Pi) works on a complex project, heavy reasoning, blind code reviews, and long-document reading eat through expensive quota and context quickly. Meanwhile, your personal **Gemini Web** subscription/quota sits idle in the browser.

`gemini-web-bot` takes the **simplest possible local architecture**:
- **Read-only "Brain" Delegation**: Your primary agent sends a structured prompt (and optional local text/code `context_files`) to Gemini Web via MCP, waits with **0 primary-agent token burn**, receives a clean **Markdown** reply (preserving headings, lists, tables, and fenced ```` ```lang ```` code blocks), and applies any edits itself locally.
- **Pure Node.js 22+ Built-ins**: Uses Node's native `WebSocket` and `fetch` to speak Chrome DevTools Protocol (CDP) strictly over loopback (`127.0.0.1:9222`) to a genuine, isolated local Google Chrome profile.

### Architecture

```mermaid
flowchart LR
    A["Mira / Claude Code / Cursor / Antigravity"] -->|"stdio MCP (8 tools · sync & async)"| B["mcp-server.mjs"]
    CLI["Terminal CLI (gemini-web-bot)"] --> C
    B --> P["context-packer.mjs (attach_files · git_diff · >30KiB auto .md)"]
    P --> C["gemini-web.mjs + locks.mjs (Send Lock · 2-3 Tab Pool)"]
    C -->|"Loopback CDP 127.0.0.1:9222"| D["Isolated Local Chrome (2-3 Gemini Web Tabs)"]
    D -->|"Clean Markdown Reply"| C
    C --> B --> A
```

### How It Compares

| Dimension | `gemini-web-bot` | Reverse-Engineered Cookie Proxies | Public-Tunnel MCP Gateways (e.g. GemLatch) | Official Gemini API |
|---|---|---|---|---|
| **Uses Gemini Web Quota** | Yes | Yes | Yes | No (API billing) |
| **Public HTTPS Tunnel Required** | **No** | No | Yes (`ngrok`/`cloudflared`) | No |
| **US English Developer Mode Required** | **No** | No | Yes (4 strict Google gates) | No |
| **External Dependencies** | **Zero (Node 22+ only)** | Python/Node libs | Rust binary + tunnel | SDK / HTTP |
| **Touches Cookies / OAuth Tokens** | **Never** | Yes (high ban risk) | Never | API Key |
| **Direct Local File Edits by Gemini** | No (advisory; main agent edits) | No | Yes (via reverse MCP) | Via client tools |

---

## Key Features

- **Zero Dependencies**: Pure ESM running directly on Node.js `>= 22` (`WebSocket` + `fetch` built in).
- **Native Multimodal Uploads & Automatic `>30 KiB` Attachment Bundling**:
  - Pass `attach_files` (PNG/JPG/WebP/GIF images, PDFs, CSV/XLSX spreadsheets, documents, or code up to `20 MiB` each) via silent CDP `DOM.setFileInputFiles` — zero OS file-picker popups or focus stealing.
  - Combined text context `<= 30 KiB` is inlined directly; context `> 30 KiB` (up to `2 MiB`) is **automatically bundled into a temporary `.md` attachment** and cleaned up immediately after dispatch (eliminating Quill rich-editor freezes).
- **Two-Level Locks, 2–3 Tab Concurrency Pool & Async `submit` / `poll`**:
  - Splits concurrency into a short-lived global `send.lock` (~3–6s, enforcing a 4s anti-ban pacing interval) and per-tab generation leases (`GEMINI_MAX_TABS`, default `2`, hard-capped at `3`), allowing 2–3 Gemini tabs to think and stream **truly in parallel**.
  - Provides non-blocking `submit_gemini_web_task` + `poll_gemini_web_task` alongside synchronous `ask_gemini_web` (which reuses the exact same engine with zero duplicate code).
- **Built-in Repository & Git Diff Context Packing**:
  - Pass `git_diff_cwd` (plus optional `git_diff_base` / `git_diff_staged`) to auto-collect `git status` + `git diff` for one-command code reviews.
  - Pass `context_dirs` to snapshot directory trees + source files while automatically skipping `.git`, `node_modules`, `target`, binaries, symlinks, and secrets.
- **Dynamic Model Discovery & Future-Proof Semantic Tiers**: Inspect available Gemini Web models/modes live via `list_gemini_web_models` (with automatic `tierMap`) and pass either a literal model name or a future-proof semantic tier alias (`@coding`, `@deep`, `@fast`, `@auto`) on `ask_gemini_web` / `submit_gemini_web_task`.
- **Accurate 4-State Auth Detection**: Distinguishes `signed_in`, `guest`, `auth_wall`, and `captcha` so you never accidentally burn prompts in Guest mode.
- **Thinking-Model Safe & Clean Markdown Extraction**: Skips `<model-thoughts>` reasoning blocks and uses a layout-independent DOM-to-Markdown serializer preserving headings, lists, tables, inline code, and fenced ```` ```lang ```` code blocks.
- **Account-Safety Guardrails**: Genuine local Chrome without `--enable-automation` (`navigator.webdriver === false`), strict `127.0.0.1` loopback binding, sensitive-file blocklist, and automatic cooldown circuit breakers on CAPTCHA or rate limits.

---

## Requirements

- **Node.js `>= 22.0.0`**
- **Google Chrome** (or Chromium / Brave) installed locally (macOS, Linux, or Windows; override path with `GEMINI_CHROME_BIN`)

---

## Quick Start

### 1. Clone the repository

```bash
git clone https://github.com/M0tasy/gemini-web-bot.git
cd gemini-web-bot
npm test
```

*(Optional)* Link the CLI globally:

```bash
chmod +x cli.mjs mcp-server.mjs
mkdir -p ~/.local/bin
ln -sf "$(pwd)/cli.mjs" ~/.local/bin/gemini-web-bot
```

### 2. Launch the isolated debug Chrome & sign in once

```bash
node cli.mjs start-chrome
```

An isolated Chrome window opens at `https://gemini.google.com/app` (profile stored in `~/.local/share/gemini-web-bot/chrome-profile`, completely separate from your main Chrome). **Sign in to your Google account once**, then you can minimize the window to the background.

### 3. Verify readiness, list models & send a test prompt

```bash
node cli.mjs status
node cli.mjs models
node cli.mjs ask --model @coding "Say hello in one sentence and show a 2-line Python example."
```

---

## Connecting to Mira (Mirasim), Orca, Claude Code, or Cursor

### Option A: Mira (Mirasim) via `ui-cli` (Recommended)

Register the global MCP server directly into your running Mira host (avoiding in-memory config overwrites):

```bash
~/.mirasim/bin/mirasim ui-cli --port 4970 mcp add \
  --name gemini-web-bot \
  --command "$(which node)" \
  --arg "/ABS/PATH/TO/gemini-web-bot/mcp-server.mjs" \
  --scope global

# Verify live handshake
~/.mirasim/bin/mirasim ui-cli --port 4970 mcp health --name gemini-web-bot --scope global
```

To set up a dedicated **Gemini Bot Assistant** in Mira Channels, see **[`docs/mira-bot-role.md`](docs/mira-bot-role.md)** for a complete responsibility charter and copy-paste system prompt.

### Option B: Orca (One-Command Plugin Install + Shared Cross-App Pool)

Install as an Orca MCP plugin (zero UI bloat, zero extra permissions):

```bash
orca plugin install M0tasy/gemini-web-bot
```

*(Optional)* Install the cross-agent Skill for Orca, Codex, Claude Code, and Pi:

```bash
mkdir -p ~/.agents/skills/gemini-web-bot
cp skills/gemini-web-bot/SKILL.md ~/.agents/skills/gemini-web-bot/SKILL.md
```

> **Cross-App Safe**: Because `send.lock`, per-tab leases, and `tasks.json` use cross-process file locks on disk, **Mira and Orca can run simultaneously** sharing the exact same signed-in Chrome (`127.0.0.1:9222`) without colliding.

### Option C: Standard `mcp.json` (Claude Code / Cursor / Any stdio MCP Client)

```json
{
  "mcpServers": {
    "gemini-web-bot": {
      "command": "node",
      "args": ["/ABS/PATH/TO/gemini-web-bot/mcp-server.mjs"]
    }
  }
}
```

---

## MCP Tools Reference (8 Tools)

| Tool | Read-Only | Description |
|---|---|---|
| `gemini_web_status` | Yes | Checks CDP reachability (`127.0.0.1:9222`), `authState`, `currentModel`, pooled tab usage (`busyTabCount` / `maxTabs`), and cooldown timer. |
| `list_gemini_web_models` | Yes | Opens the live Gemini Web model picker menu and returns all available models/modes plus a dynamic semantic `tierMap` (`@coding`, `@deep`, `@fast`, `@auto`). |
| `start_gemini_web_chrome` | No | Launches (or restores a window for) the isolated debug Chrome at `https://gemini.google.com/app`. |
| `ask_gemini_web` | No | Sends `prompt` (with optional `model`, `attach_files`, `context_files`, `context_dirs`, `git_diff_cwd`, `new_chat`, `timeout_sec`, `tab_id`) and waits synchronously for the complete Markdown reply. |
| `submit_gemini_web_task` | No | Non-blocking async dispatch: claims a pooled Gemini tab slot, uploads attachments/context, clicks Send, and returns `{ taskId, tabId }` in ~3–6s. |
| `poll_gemini_web_task` | Yes | Checks progress (`wait_sec=0`) or long-polls (`wait_sec=10..300`) for a `task_id` from `submit_gemini_web_task`, releasing the tab slot upon completion. |
| `get_gemini_web_last_reply` | Yes | Reads the latest Markdown reply from a Gemini tab without sending a new prompt. |
| `list_gemini_web_tabs` | Yes | Lists open `gemini.google.com` tabs in the debug Chrome. |

## CLI Reference

```bash
gemini-web-bot start-chrome                      # Launch/bring up isolated debug Chrome on 127.0.0.1:9222
gemini-web-bot status                            # Inspect CDP, login status, model, and tab pool usage
gemini-web-bot models                            # List available Gemini Web models & semantic tierMap
gemini-web-bot tabs                              # List open Gemini tabs
gemini-web-bot ask <prompt> [--model @coding] [--attach img.png] [--file a.ts] [--dir src/] [--git-diff .] [--new-chat]
gemini-web-bot submit <prompt> [same options]    # Non-blocking async submit -> returns { taskId, tabId }
gemini-web-bot poll <taskId> [--wait 60]         # Poll or collect final Markdown reply for async taskId
gemini-web-bot last [--tab <tabId>]              # Print latest Markdown reply from a tab
gemini-web-bot debug-dom [--tab <tabId>]         # Inspect live DOM selectors if Gemini Web UI changes
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `GEMINI_CDP_PORT` | `9222` | Loopback CDP port used to talk to the isolated Chrome instance. |
| `GEMINI_CHROME_BIN` | Auto-detected | Custom path to Google Chrome / Chromium / Brave executable. |
| `GEMINI_MAX_TABS` | `2` (max `3`) | Max concurrent Gemini tabs in the tab pool (hard-capped at `3` for account safety). |

---

## Project Layout

```text
gemini-web-bot/
├── cdp.mjs                 # Zero-dependency loopback CDP client + silent DOM.setFileInputFiles
├── context-packer.mjs      # Secret filter, multimodal validator, git_diff/dir packer, >30KiB .md bundler
├── locks.mjs               # Two-level locks (send.lock + per-tab leases) & async task store
├── gemini-web.mjs          # Gemini Web DOM driver, 4-state auth, semantic tiers, unified submit/poll/ask
├── mcp-server.mjs          # Standard stdio JSON-RPC 2.0 MCP server (8 tools, batch + cancellation)
├── cli.mjs                 # Terminal CLI wrapper
├── orca-plugin.json        # Orca plugin manifest (`orca plugin install M0tasy/gemini-web-bot`)
├── orca-worker.mjs         # Minimal Orca worker recording installed MCP entry path
├── skills/
│   └── gemini-web-bot/
│       └── SKILL.md        # Universal Agent Skill (Orca / Mira / Codex / Claude Code / Pi)
├── test.mjs                # Unit tests (`npm test`)
├── docs/
│   └── mira-bot-role.md    # Ready-to-use role charter, NEED_FILES protocol & system prompt
├── package.json
├── README.md
├── README.zh-CN.md
└── LICENSE                 # MIT
```

---

## Compliance, Privacy & Safety Notice

Please understand the boundaries honestly before using this tool:

1. **Official vs. Unofficial Channel**: Google's officially sanctioned programmatic interface is the **Gemini API** (Google AI Studio / Vertex AI). Driving the consumer web interface (`gemini.google.com`) via local browser automation is not an officially endorsed API channel and remains subject to Google's Terms of Service.
2. **Design Choices to Minimize Risk**:
   - **Zero credential harvesting**: Never extracts cookies, OAuth tokens, or passwords; never proxies traffic to third-party servers.
   - **Human-in-the-loop red lines**: Never automates Google sign-in or CAPTCHA solving; stops immediately and asks you to handle them manually.
   - **Low-frequency personal assistance**: Short send pacing (`>=4s`) + capped 2–3 tab pool + automatic cooldown circuit breakers.
3. **Best Practices**: Use strictly for personal, human-paced assistance (architecture, reviews, deep reading). Do **not** run 24/7 high-frequency automated loops. If you require zero ToS ambiguity for unattended workloads, use an official Gemini API key or sign into a dedicated secondary Google account in the isolated Chrome profile.

---

## Co-creators

- [@M0tasy](https://github.com/M0tasy)
- [@ianchenyj](https://github.com/ianchenyj)

---

## License

[MIT](LICENSE)
