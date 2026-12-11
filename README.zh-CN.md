[English](README.md) | **简体中文**

# gemini-web-bot

> **零依赖本地 MCP Server & CLI** —— 让 **Mira（Mirasim）**、**Claude Code**、**Cursor**、**Antigravity** 等支持 stdio MCP 的本地 Agent，直接把重度思考、架构设计、独立 Code Review、长文本研读等重活委派给本机已登录的 **Gemini 网页端（`gemini.google.com`）**，**主 Agent 等待期消耗 0 Token**。

无需公网 HTTPS 隧道（`ngrok` / `cloudflared`）。  
无需开启美区英文版 Gemini Developer Mode。  
无需 `npm install`、无需下载 Playwright、不碰 Cookie、不做 OAuth 反代。

---

## 为什么做 `gemini-web-bot`？

在日常用主 Agent（如 Antigravity、Claude Code、Cursor、Pi）写代码时，大量的 Token 和额度其实消耗在“架构讨论、独立代码审查、长文档/多文件阅读、排错假设推演”这些纯思考环节；而另一方面，个人订阅的 **Gemini 网页端额度**往往处于闲置状态。

`gemini-web-bot` 采用**极简本地只读参谋架构**：
* **清晰分工**：主 Agent 通过 MCP 把背景问题（以及可选的本地代码/文档 `context_files`）发给本机已登录的 Gemini 网页端，等待期 **0 主代理 Token**，拿回结构完整的 **Markdown 回复**（完整保留标题、列表、表格和带语言标记的 ```` ```lang ```` 代码块），最后由主 Agent 自己在本地改代码、跑测试。
* **纯 Node.js 22+ 原生实现**：直接利用 Node 22 内置的 `WebSocket` 与 `fetch`，通过纯回环（`127.0.0.1:9222`）Chrome DevTools Protocol（CDP）驱动本机独立目录的正版 Chrome，零第三方依赖。

### 架构示意

```mermaid
flowchart LR
    A["Mira / Claude Code / Cursor / Antigravity"] -->|"stdio MCP (JSON-RPC 2.0)"| B["mcp-server.mjs"]
    CLI["终端 CLI (gemini-web-bot)"] --> C
    B --> C["gemini-web.mjs（串行锁 · 敏感文件拦截 · 护号限速熔断）"]
    C -->|"回环 CDP 127.0.0.1:9222"| D["独立配置目录的本机 Chrome (gemini.google.com)"]
    D -->|"清洗后的 Markdown 回复"| C
    C --> B --> A
```

### 与常见方案对比

| 维度 | `gemini-web-bot` | 逆向 Cookie 转 API 反代 | 公网隧道 MCP 网关（如 GemLatch） | 官方 Gemini API |
|---|---|---|---|---|
| **消耗 Gemini 网页端额度** | 支持 | 支持 | 支持 | 否（按 API 计费） |
| **需要公网 HTTPS 隧道** | **不需要** | 不需要 | 需要（`ngrok`/`cloudflared`） | 不需要 |
| **强制美区英文 Developer Mode** | **不需要** | 不需要 | 需要（4 项硬门槛） | 不需要 |
| **外部依赖** | **零依赖（仅 Node 22+）** | 各类脚本/库 | Rust 二进制 + 隧道 | SDK / HTTP |
| **触碰 Cookie / OAuth Token** | **绝不触碰** | 是（极易触发封号） | 不触碰 | API Key |
| **Gemini 直接修改本地文件** | 否（只读参谋，主 Agent 落地） | 否 | 支持（通过反向 MCP） | 视客户端工具而定 |

---

## 核心特性

* **真正的零依赖**：纯 ESM 脚本，直接跑在 Node.js `>= 22` 上，无需安装任何 npm 包或浏览器驱动。
* **动态模型探测与“免改名”语义档位别名**：提供 `list_gemini_web_models` 动态探测当前账号网页端可用模型及 `tierMap` 档位映射，在 `ask_gemini_web` 中既可传具体模型名，也可直接传语义档位别名（**`@coding`** / **`@deep`** / **`@fast`** / **`@auto`**）——以后即便 Google 把模型代号从 `Hydrogen` 换成 `Krypton` 也无需修改任何代码或 Bot 提示词。
* **精准四态登录检测（防访客态误判）**：准确区分 `signed_in`（已登录账号）、`guest`（未登录但页面显示输入框和 `Sign in` 按钮）、`auth_wall`（跳转登录页）和 `captcha`（验证码拦截），绝不会在未登录访客态下白发请求。
* **适配 Thinking 思考模型 + 高保真 Markdown 还原**：
  * 自动跳过 `<model-thoughts>` 思考过程块，只提取最终正文并等待完整生成。
  * 自研不依赖渲染布局的 DOM → Markdown 序列化器，完整保留各级标题、段落、有序/无序列表、Markdown 表格、行内代码与围栏代码块（```` ```python ```` 等）。
* **支持新开对话与多轮追问**：独立任务传 `new_chat: true`（优先点网页原生 `New chat` 走 SPA 秒切，回退整页导航并等待就绪），同一话题追问传 `new_chat: false`。
* **本地 `context_files` 安全内联**：支持直接传入本地代码/文本文件绝对路径（合并上限 `180 KiB`），自动拦截二进制文件及敏感凭证路径（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`oauth_creds.json`、`setting.json` 等），防止密钥外泄。
* **多重护号与稳健性设计**：
  * 拉起正版 Chrome 时**不加** `--enable-automation`（保持 `navigator.webdriver === false`），严格绑定 `127.0.0.1` 回环与独立 `--user-data-dir`。
  * 自动禁用后台窗口渲染节流，Chrome 最小化放后台也能稳定流式输出，日常派单不抢窗口焦点。
  * 跨进程文件锁保证串行单并发 + 最小 `4s` 请求间隔 + 自然随机停顿；一旦检测到 **CAPTCHA 验证码**或 **限流（Rate Limit）**，立即触发自动冷却熔断，绝不死循环硬撞风控。
* **完整 MCP 协议适配**：支持 `initialize`、`ping`、`tools/list`（含只读/破坏性注解）、`tools/call`、JSON-RPC 批量请求（Batch）及 `notifications/cancelled`（在 Mira 点停止可立即取消等待并释放锁），已通过 Mira `gemini-schema.cjs` 校验。

---

## 运行前提

* **Node.js `>= 22.0.0`**
* 本机已安装 **Google Chrome**（或 Chromium / Brave，支持 macOS / Linux / Windows，可用 `GEMINI_CHROME_BIN` 指定路径）

---

## 快速开始

### 1. 克隆仓库并跑单元测试

```bash
git clone https://github.com/M0tasy/gemini-web-bot.git
cd gemini-web-bot
npm test
```

（可选）把命令行软链到 `PATH`：

```bash
chmod +x cli.mjs mcp-server.mjs
ln -sf "$(pwd)/cli.mjs" ~/.local/bin/gemini-web-bot
```

### 2. 拉起独立调试版 Chrome 并登录一次

```bash
node cli.mjs start-chrome
```

系统会弹出一个使用独立用户目录（`~/.local/share/gemini-web-bot/chrome-profile`）的 Chrome 窗口并打开 `https://gemini.google.com/app`，**不影响你日常使用的 Chrome**。在里面手动登录一次你的 Google 账号即可，之后可以最小化放后台。

### 3. 检查状态、查看模型并做一次收发测试

```bash
node cli.mjs status
node cli.mjs models
node cli.mjs ask --model @coding "请用一句话打个招呼，并给出一个 2 行的 Python hello world 代码块。"
```

---

## 接入 Mira（Mirasim）、Claude Code 或 Cursor

### 方式一：通过 Mira 官方 `ui-cli` 注册全局 MCP（推荐）

直接向运行中的 Mira 宿主注册，避免手改配置文件被内存状态覆盖：

```bash
~/.mirasim/bin/mirasim ui-cli --port 4970 mcp add \
  --name gemini-web-bot \
  --command "$(which node)" \
  --arg "/你的绝对路径/gemini-web-bot/mcp-server.mjs" \
  --scope global

# 验证实时握手健康状态
~/.mirasim/bin/mirasim ui-cli --port 4970 mcp health --name gemini-web-bot --scope global
```

如果你想在 Mira 频道里专门建一个 **Gemini Bot 协作助手**，可直接参考 **[`docs/mira-bot-role.md`](docs/mira-bot-role.md)** 中的完整职责矩阵与开箱即用的系统提示词（System Prompt）。

### 方式二：标准 `mcp.json`（适配 Claude Code / Cursor / 任意 stdio MCP 客户端）

```json
{
  "mcpServers": {
    "gemini-web-bot": {
      "command": "node",
      "args": ["/你的绝对路径/gemini-web-bot/mcp-server.mjs"]
    }
  }
}
```

---

## MCP 工具列表

| 工具名 | 只读 | 说明 |
|---|---|---|
| `gemini_web_status` | 是 | 检查 `127.0.0.1:9222` CDP 连接、当前标签页 URL、`authState`、`currentModel`（当前选中模型）、生成状态与剩余冷却时间。 |
| `list_gemini_web_models` | 是 | 动态打开网页模型选择器，返回当前账号下所有可用模型/模式及自动识别的语义档位映射 `tierMap`（`@coding` / `@deep` / `@fast` / `@auto`）。 |
| `start_gemini_web_chrome` | 否 | 启动（或在 macOS 窗口被关后重开）独立调试版 Chrome 并打开 `https://gemini.google.com/app`。 |
| `ask_gemini_web` | 否 | 向 Gemini 网页端发送 `prompt`（可选 `model` 具体模型名或 `@coding`/`@deep`/`@fast`/`@auto` 档位别名、`context_files`、`new_chat`、`timeout_sec`、`tab_id`）并等待返回完整 Markdown 回复。 |
| `get_gemini_web_last_reply` | 是 | 不发新消息，直接读取当前 Gemini 标签页的最新一条 Markdown 回复（适合超长生成超时后补抓）。 |
| `list_gemini_web_tabs` | 是 | 列出调试版 Chrome 中当前打开的所有 `gemini.google.com` 标签页。 |

## 命令行（CLI）用法

```bash
gemini-web-bot start-chrome                      # 拉起或恢复独立调试版 Chrome（127.0.0.1:9222）
gemini-web-bot status                            # 检查 CDP、登录态与当前选中模型
gemini-web-bot models                            # 列出当前账号下所有可选模型/模式
gemini-web-bot tabs                              # 列出当前打开的 Gemini 标签页
gemini-web-bot ask <prompt> [--model <name>] [--new-chat] [--file <path>] [--timeout <sec>] [--allow-guest]
gemini-web-bot last                              # 读取当前页最新一条 Markdown 回复
gemini-web-bot debug-dom                         # 网页改版时快速排查实时 DOM 选择器
```

### 环境变量

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `GEMINI_CDP_PORT` | `9222` | 独立 Chrome 使用的本机回环 CDP 端口。 |
| `GEMINI_CHROME_BIN` | 自动探测 | 自定义 Chrome / Chromium / Brave 可执行文件路径。 |

---

## 目录结构

```text
gemini-web-bot/
├── cdp.mjs                 # 零依赖回环 CDP 客户端（基于 Node 22 内置 WebSocket + fetch）
├── gemini-web.mjs          # Gemini 网页端自动化、四态鉴权检测、Markdown 序列化与护号熔断
├── mcp-server.mjs          # 标准 stdio JSON-RPC 2.0 MCP Server（支持 Batch 与请求取消）
├── cli.mjs                 # 终端命令行工具
├── test.mjs                # 单元测试（npm test）
├── docs/
│   └── mira-bot-role.md    # Mira / Agent 专属 Gemini Bot 职责规划与系统提示词模板
├── package.json
├── README.md               # 英文文档
├── README.zh-CN.md         # 中文文档
└── LICENSE                 # MIT 开源协议
```

---

## 合规与账号安全说明

使用前请清楚了解边界：

1. **渠道性质**：Google 官方面向程序自动化提供的正规接口是 **Gemini API**（Google AI Studio / Vertex AI）。通过本机浏览器自动化操作消费者网页版（`gemini.google.com`）不属于官方 API 渠道，仍受 Google 服务条款约束。
2. **风控最小化设计**：
   * **零凭证窃取**：不提取 Cookie、不抽取 OAuth Token、不经过任何第三方中转服务器。
   * **人机协同底线**：绝不自动填写 Google 账号密码或绕过 CAPTCHA 验证码，遇拦截立即停止并交由人工处理。
   * **贴近人类节奏**：单并发串行锁 + 最低间隔限速 + 限流/验证码自动冷却熔断。
3. **使用建议**：仅用于个人低频高价值辅助（架构设计、代码审查、长文研读），**切勿**用于 7×24 高频无人值守刷单。如果对主力 Google 账号追求绝对 0 风险，建议在独立 Chrome 配置里登录专用副号，或改用官方 Gemini API。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
