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
    A["Mira / Claude Code / Cursor / Antigravity"] -->|"stdio MCP (8 个工具 · 同步与异步)"| B["mcp-server.mjs"]
    CLI["终端 CLI (gemini-web-bot)"] --> C
    B --> P["context-packer.mjs (多模态上传 · git_diff · >30KiB 自动转 .md)"]
    P --> C["gemini-web.mjs + locks.mjs (短发信锁 · 2-3 Tab 并发池)"]
    C -->|"回环 CDP 127.0.0.1:9222"| D["独立配置目录的本机 Chrome (2-3 个 Gemini 标签页)"]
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
* **原生静默多模态上传 + `>30 KiB` 大文本自动转附件**：
  * 支持通过 `attach_files` 直接上传本地图片（PNG/JPG/WebP/GIF）、PDF 论文、CSV/XLSX 表格或代码文档（单文件 `<= 20 MiB`），基于 CDP `DOM.setFileInputFiles` 静默挂载，**零系统文件弹窗、不抢前台焦点**。
  * 汇总纯文本上下文 `<= 30 KiB` 时直接内联；超过 **`30 KiB`**（最高 `2 MiB`）时**自动打包为临时 `.md` 文件走原生附件上传**，发完立即清理临时文件，彻底根治 Quill 富文本大段粘贴卡顿。
* **两级轻量锁 + 2~3 Tab 并发池 + 异步派单（`submit` / `poll`）**：
  * 将并发控制拆分为全局短发信锁 `send.lock`（仅占用 ~3~6 秒并强制遵守 4s 发信间隔护号）与按 Tab 独立的生成租约锁（`GEMINI_MAX_TABS` 默认 `2`，硬封顶 `3`），支持 2~3 个任务在不同标签页**真正并行思考输出**。
  * 同时提供非阻塞的 `submit_gemini_web_task` + `poll_gemini_web_task` 与同步的 `ask_gemini_web`（底层 100% 复用同一套引擎，零重复代码）。
* **内置 Git Diff 与目录上下文打包器**：
  * `git_diff_cwd`（配合可选 `git_diff_base` / `git_diff_staged`）一键提取 `git status` + `git diff`，一句话搞定 Code Review。
  * `context_dirs` 自动生成目录树并收集源码，智能跳过 `.git`、`node_modules`、`target`、软链、二进制与敏感密钥文件。
* **动态模型探测与“免改名”语义档位别名**：提供 `list_gemini_web_models` 动态输出模型清单与 `tierMap`，支持直接传 **`@coding`** / **`@deep`** / **`@fast`** / **`@auto`** 语义档位，无惧 Google 更换模型代号。
* **精准四态登录检测 + 高保真 Markdown 还原 + 护号熔断**：准确区分 `signed_in` / `guest` / `auth_wall` / `captcha`；自动剥离 `<model-thoughts>` 思考过程，完整保留标题、列表、表格与代码块；遇验证码或限流自动进入冷却熔断。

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

## 接入 Mira（Mirasim）、Orca、Claude Code 或 Cursor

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

### 方式二：接入 Orca（一行命令装插件 + 与 Mira 共享并发池）

作为轻量 MCP 插件直接安装到 Orca（零多余权限声明）：

```bash
orca plugin install M0tasy/gemini-web-bot
```

（可选）安装通用 Agent Skill（同时覆盖 Orca / Codex / Claude Code / Pi）：

```bash
mkdir -p ~/.agents/skills/gemini-web-bot
cp skills/gemini-web-bot/SKILL.md ~/.agents/skills/gemini-web-bot/SKILL.md
```

> **支持 Mira 与 Orca 同时并跑**：底层 `send.lock`、按 Tab 租约锁与 `tasks.json` 全为跨进程文件锁，Mira 与 Orca 同时调用同一个 `127.0.0.1:9222` 已登录 Chrome 也不会互相冲突。

### 方式三：标准 `mcp.json`（适配 Claude Code / Cursor / 任意 stdio MCP 客户端）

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

## MCP 工具列表（共 8 个）

| 工具名 | 只读 | 说明 |
|---|---|---|
| `gemini_web_status` | 是 | 检查 `127.0.0.1:9222` CDP 连接、`authState`、`currentModel`、并发池占用（`busyTabCount` / `maxTabs`）与冷却时间。 |
| `list_gemini_web_models` | 是 | 动态打开网页模型选择器，返回所有可用模型/模式及自动识别的语义档位映射 `tierMap`（`@coding` / `@deep` / `@fast` / `@auto`）。 |
| `start_gemini_web_chrome` | 否 | 启动（或在 macOS 窗口被关后重开）独立调试版 Chrome 并打开 `https://gemini.google.com/app`。 |
| `ask_gemini_web` | 否 | 发送 `prompt`（支持 `model`、`attach_files` 多模态附件、`context_files`、`context_dirs`、`git_diff_cwd`、`new_chat` 等）并同步等待完整 Markdown 回复。 |
| `submit_gemini_web_task` | 否 | 非阻塞异步派单：从并发池分配空闲标签页、上传附件并点击发送，约 3~6 秒即刻返回 `{ taskId, tabId }`。 |
| `poll_gemini_web_task` | 是 | 查询 `submit_gemini_web_task` 返回的 `task_id` 状态（`wait_sec=0` 瞬时轮询，或 `wait_sec=10..300` 长轮询），完成后自动释放标签页槽位。 |
| `get_gemini_web_last_reply` | 是 | 不发新消息，直接读取指定 Gemini 标签页的最新一条 Markdown 回复。 |
| `list_gemini_web_tabs` | 是 | 列出调试版 Chrome 中当前打开的所有 `gemini.google.com` 标签页。 |

## 命令行（CLI）用法

```bash
gemini-web-bot start-chrome                      # 拉起或恢复独立调试版 Chrome（127.0.0.1:9222）
gemini-web-bot status                            # 检查 CDP、登录态、当前模型与标签页并发池占用
gemini-web-bot models                            # 列出当前账号下所有可选模型及 tierMap
gemini-web-bot tabs                              # 列出当前打开的 Gemini 标签页
gemini-web-bot ask <prompt> [--model @coding] [--attach img.png] [--file a.ts] [--dir src/] [--git-diff .] [--new-chat]
gemini-web-bot submit <prompt> [相同参数]        # 异步非阻塞派单，立即返回 { taskId, tabId }
gemini-web-bot poll <taskId> [--wait 60]         # 查询进度或等待异步任务返回最终 Markdown
gemini-web-bot last [--tab <tabId>]              # 读取最新一条 Markdown 回复
gemini-web-bot debug-dom [--tab <tabId>]         # 网页改版时快速排查实时 DOM 选择器
```

### 环境变量

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `GEMINI_CDP_PORT` | `9222` | 独立 Chrome 使用的本机回环 CDP 端口。 |
| `GEMINI_CHROME_BIN` | 自动探测 | 自定义 Chrome / Chromium / Brave 可执行文件路径。 |
| `GEMINI_MAX_TABS` | `2`（上限 `3`） | 标签页并发池最大并发 Tab 数（硬封顶为 `3` 以保护 Google 账号）。 |

---

## 目录结构

```text
gemini-web-bot/
├── cdp.mjs                 # 零依赖回环 CDP 客户端 + 静默 DOM.setFileInputFiles 原语
├── context-packer.mjs      # 敏感路径过滤、多模态校验、git_diff/目录打包、>30KiB 自动转 .md 附件
├── locks.mjs               # 两级并发锁（send.lock + 按 Tab 租约锁）与异步任务状态表
├── gemini-web.mjs          # Gemini 网页驱动、四态鉴权、语义档位切换、统一的 submit/poll/ask 引擎
├── mcp-server.mjs          # 标准 stdio JSON-RPC 2.0 MCP Server（8 个工具，支持 Batch 与请求取消）
├── cli.mjs                 # 终端命令行工具
├── orca-plugin.json        # Orca 插件清单（支持 `orca plugin install M0tasy/gemini-web-bot`）
├── orca-worker.mjs         # 极简 Orca Worker，自动记录安装后的 MCP 入口路径
├── skills/
│   └── gemini-web-bot/
│       └── SKILL.md        # 通用 Agent Skill（适配 Orca / Mira / Codex / Claude Code / Pi）
├── test.mjs                # 单元测试（npm test）
├── docs/
│   └── mira-bot-role.md    # Mira / Agent 专属 Gemini Bot 职责规划、NEED_FILES 协议与系统提示词模板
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
   * **贴近人类节奏**：全局发信间隔限速（`>=4s`）+ 最多 2~3 Tab 并发封顶 + 限流/验证码自动冷却熔断。
3. **使用建议**：仅用于个人低频高价值辅助（架构设计、代码审查、长文研读），**切勿**用于 7×24 高频无人值守刷单。如果对主力 Google 账号追求绝对 0 风险，建议在独立 Chrome 配置里登录专用副号，或改用官方 Gemini API。

---

## 共创者

* [@M0tasy](https://github.com/M0tasy)
* [@ianchenyj](https://github.com/ianchenyj)

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
