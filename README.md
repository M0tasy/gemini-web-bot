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
    A["Mira / Claude Code / Cursor / Antigravity"] -->|"stdio MCP (JSON-RPC 2.0)"| B["mcp-server.mjs"]
    CLI["Terminal CLI (gemini-web-bot)"] --> C
    B --> C["gemini-web.mjs (Serial Lock · Secret Filter · Rate Pacing)"]
    C -->|"Loopback CDP 127.0.0.1:9222"| D["Isolated Local Chrome (gemini.google.com)"]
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
- **Dynamic Model Discovery & Future-Proof Semantic Tiers**: Inspect available Gemini Web models/modes live via `list_gemini_web_models` (with automatic `tierMap`) and pass either a literal model name or a future-proof semantic tier alias (`@coding`, `@deep`, `@fast`, `@auto`) on `ask_gemini_web` — immune to Google renaming model codenames, skips clicking if already selected, and fails closed if unavailable or rate-limited.
- **Accurate 4-State Auth Detection**: Distinguishes `signed_in`, `guest` (signed-out Gemini page where the input box is visible alongside a `Sign in` button), `auth_wall`, and `captcha` so you never accidentally burn prompts in Guest mode.
- **Thinking-Model Safe & Clean Markdown Extraction**:
  - Skips `<model-thoughts>` reasoning blocks while waiting for the final answer.
  - Uses a layout-independent DOM-to-Markdown serializer so headings, paragraphs, ordered/unordered lists, tables, inline code, and fenced ```` ```lang ```` code blocks are preserved intact.
- **SPA New Chat & Follow-up Support**: Pass `new_chat: true` to isolate unrelated tasks (clicks native `New chat` first, falling back to full navigation with ready-state verification), or `new_chat: false` to follow up in the same thread.
- **Safe `context_files` Inlining**: Pass local text/code file paths (up to `180 KiB` combined) directly in `ask_gemini_web`. Binary files and sensitive paths (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `oauth_creds.json`, `setting.json`, etc.) are automatically blocked before leaving disk.
- **Account-Safety Guardrails**:
  - Launches genuine local Chrome **without** `--enable-automation` (`navigator.webdriver === false`), strictly on `127.0.0.1`, in an isolated `--user-data-dir`.
  - Disables background occlusion throttling so Gemini keeps streaming smoothly while Chrome is minimized.
  - Cross-process serial file lock (no concurrent tab collisions), minimum 4s request pacing + natural human-like jitter, and automatic **cooldown circuit breakers** on CAPTCHA or rate limits.
- **Full MCP Spec Support**: `initialize`, `ping`, `tools/list` (with `readOnlyHint`/`destructiveHint` annotations), `tools/call`, JSON-RPC batch arrays, and `notifications/cancelled` (cancelling a turn in Mira immediately aborts waiting and releases the lock).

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

## Connecting to Mira (Mirasim), Claude Code, or Cursor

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

### Option B: Standard `mcp.json` (Claude Code / Cursor / Any stdio MCP Client)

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

## MCP Tools Reference

| Tool | Read-Only | Description |
|---|---|---|
| `gemini_web_status` | Yes | Checks CDP reachability (`127.0.0.1:9222`), active tab URL, `authState` (`signed_in` / `guest` / `auth_wall` / `captcha`), `currentModel`, generation status, and cooldown timer. |
| `list_gemini_web_models` | Yes | Opens the live Gemini Web model picker menu and returns all available models/modes (`title`, `subtitle`, `selected`, `disabled`) plus a dynamic semantic `tierMap` (`@coding`, `@deep`, `@fast`, `@auto`). |
| `start_gemini_web_chrome` | No | Launches (or restores a window for) the isolated debug Chrome at `https://gemini.google.com/app`. |
| `ask_gemini_web` | No | Sends `prompt` (plus optional `model` name or `@coding`/`@deep`/`@fast`/`@auto` tier alias, `context_files`, `new_chat`, `timeout_sec`, `tab_id`) to Gemini Web and returns the complete Markdown reply. |
| `get_gemini_web_last_reply` | Yes | Reads the latest Markdown reply from the active Gemini tab without sending a new prompt (handy if a very long answer timed out). |
| `list_gemini_web_tabs` | Yes | Lists open `gemini.google.com` tabs in the debug Chrome. |

## CLI Reference

```bash
gemini-web-bot start-chrome                      # Launch/bring up isolated debug Chrome on 127.0.0.1:9222
gemini-web-bot status                            # Inspect CDP, login status, and currently selected model
gemini-web-bot models                            # List available Gemini Web models/modes on current account
gemini-web-bot tabs                              # List open Gemini tabs
gemini-web-bot ask <prompt> [--model <name>] [--new-chat] [--file <path>] [--timeout <sec>] [--allow-guest]
gemini-web-bot last                              # Print latest Markdown reply from active tab
gemini-web-bot debug-dom                         # Inspect live DOM selectors if Gemini Web UI changes
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `GEMINI_CDP_PORT` | `9222` | Loopback CDP port used to talk to the isolated Chrome instance. |
| `GEMINI_CHROME_BIN` | Auto-detected | Custom path to Google Chrome / Chromium / Brave executable. |

---

## Project Layout

```text
gemini-web-bot/
├── cdp.mjs                 # Zero-dependency loopback CDP client (Node 22 WebSocket + fetch)
├── gemini-web.mjs          # Gemini Web automation, 4-state auth check, Markdown serializer, safety pacing
├── mcp-server.mjs          # Standard stdio JSON-RPC 2.0 MCP server (batch + cancellation support)
├── cli.mjs                 # Terminal CLI wrapper
├── test.mjs                # Unit tests (`npm test`)
├── docs/
│   └── mira-bot-role.md    # Ready-to-use role charter & system prompt for Mira / Agent assistants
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
   - **Low-frequency personal assistance**: Serialized single-tab execution with pacing and automatic cooldown circuit breakers.
3. **Best Practices**: Use strictly for personal, human-paced assistance (architecture, reviews, deep reading). Do **not** run 24/7 high-frequency automated loops. If you require zero ToS ambiguity for unattended workloads, use an official Gemini API key or sign into a dedicated secondary Google account in the isolated Chrome profile.

---

## License

[MIT](LICENSE)
