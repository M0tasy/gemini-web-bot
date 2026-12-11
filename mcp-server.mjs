#!/usr/bin/env node
// Zero-dependency stdio MCP Server exposing Gemini Web (via local Chrome CDP) to Mira / Mirasim — v0.5.0.

import { realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  askGemini,
  getLastReply,
  getStatus,
  listGeminiTabs,
  listModels,
  pollGeminiTask,
  startChrome,
  submitGeminiTask,
} from './gemini-web.mjs'

export const SERVER_INFO = {
  name: 'gemini-web-bot',
  version: '0.5.0',
}

// Shared request properties for both synchronous `ask_gemini_web` and async `submit_gemini_web_task` (zero schema duplication)
const TASK_INPUT_PROPERTIES = {
  prompt: {
    type: 'string',
    description: 'The prompt, task, or review request to send to Gemini Web.',
  },
  model: {
    type: 'string',
    description:
      'Optional Gemini Web model or semantic tier alias: "@coding" (coding & complex tasks), "@deep" (deep analysis/reasoning), "@fast" (everyday fast help), "@auto" (automatic), or any literal model name from list_gemini_web_models.',
  },
  attach_files: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Optional list of absolute file paths (images PNG/JPG/WebP/GIF, PDFs, CSV/XLSX, docs, or code; <= 20 MiB each, max 10) to upload natively to Gemini Web.',
  },
  context_files: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Optional list of absolute local text/code file paths. Combined context <= 30 KiB is inlined; > 30 KiB (up to 2 MiB) is automatically bundled as a .md file attachment.',
  },
  context_dirs: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Optional list of local directory paths to snapshot (tree + non-binary source files, automatically skipping .git, node_modules, target, build, and secrets).',
  },
  git_diff_cwd: {
    type: 'string',
    description:
      'Optional local Git repository directory path; automatically collects `git status --short` and `git diff` for effortless code reviews.',
  },
  git_diff_base: {
    type: 'string',
    description: 'Optional Git base ref (e.g. "HEAD~1" or "main") when git_diff_cwd is set.',
  },
  git_diff_staged: {
    type: 'boolean',
    description: 'If true with git_diff_cwd, collects `--staged` diff.',
  },
  new_chat: {
    type: 'boolean',
    description:
      'If true, starts a fresh Gemini conversation before sending. Default false (continues the chosen tab conversation).',
  },
  timeout_sec: {
    type: 'number',
    description: 'Maximum seconds allowed for Gemini generation (15–600, default 180).',
  },
  tab_id: {
    type: 'string',
    description: 'Optional CDP target tab ID from list_gemini_web_tabs (useful for follow-ups in a specific tab).',
  },
}

export const TOOLS = [
  {
    name: 'gemini_web_status',
    description:
      'Check local debug Chrome (CDP 127.0.0.1:9222), Gemini Web login state (signed_in vs guest vs auth_wall), currently selected model, and pooled tab usage (busyTabCount / maxTabs).',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'list_gemini_web_models',
    description:
      'Inspect the live Gemini Web model picker menu and return all available models/modes plus a dynamic semantic tierMap (@coding, @deep, @fast, @auto).',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: {
          type: 'string',
          description: 'Optional CDP target tab ID from list_gemini_web_tabs.',
        },
      },
    },
  },
  {
    name: 'start_gemini_web_chrome',
    description:
      'Launch or bring up the isolated debug Google Chrome instance (127.0.0.1:9222) at https://gemini.google.com/app. Call this first if Chrome is not running or user needs to sign in.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ask_gemini_web',
    description:
      'Send a task (with optional multimodal attach_files, context_files, context_dirs, or git_diff_cwd) to Gemini Web and wait synchronously for the complete Markdown reply. Uses a 2–3 tab concurrency pool.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: { ...TASK_INPUT_PROPERTIES },
    },
  },
  {
    name: 'submit_gemini_web_task',
    description:
      'Non-blocking async dispatch: claim an idle Gemini tab slot (up to GEMINI_MAX_TABS), upload any attachments/context, click Send, and return { taskId, tabId } immediately (~3–6s) so you can do other work in parallel and collect the reply via poll_gemini_web_task.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: { ...TASK_INPUT_PROPERTIES },
    },
  },
  {
    name: 'poll_gemini_web_task',
    description:
      'Check progress or collect the final Markdown reply for a taskId returned by submit_gemini_web_task. Set wait_sec=0 for an instant non-blocking check, or wait_sec=10..120 to long-poll.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: {
          type: 'string',
          description: 'The taskId returned by submit_gemini_web_task.',
        },
        wait_sec: {
          type: 'number',
          description:
            'Optional seconds to wait if the task is still generating (0 for instant status check, up to 300; default 0).',
        },
      },
    },
  },
  {
    name: 'get_gemini_web_last_reply',
    description:
      'Read the latest Gemini Markdown response from a gemini.google.com tab without sending a new prompt.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: {
          type: 'string',
          description: 'Optional CDP target tab ID from list_gemini_web_tabs or submit_gemini_web_task.',
        },
      },
    },
  },
  {
    name: 'list_gemini_web_tabs',
    description: 'List currently open gemini.google.com tabs in the local debug Chrome.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
]

function textResult(text, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: String(text) }],
  }
}

function mapTaskArgs(args = {}, signal = null) {
  return {
    prompt: args?.prompt,
    model: args?.model || null,
    attachFiles: args?.attach_files || [],
    contextFiles: args?.context_files || [],
    contextDirs: args?.context_dirs || [],
    gitDiffCwd: args?.git_diff_cwd || null,
    gitDiffBase: args?.git_diff_base || null,
    gitDiffStaged: Boolean(args?.git_diff_staged),
    newChat: Boolean(args?.new_chat),
    timeoutSec: args?.timeout_sec || 180,
    tabId: args?.tab_id || null,
    signal,
  }
}

function formatCompletedReply(res) {
  const extras = []
  if (res.tabId) extras.push(`tab=${res.tabId}`)
  if (res.attachedCount > 0) extras.push(`attachments=${res.attachedCount}`)
  if (res.packedAsAttachment) extras.push('packed=md')
  const extraStr = extras.length ? ` | ${extras.join(' | ')}` : ''
  const meta = `[Gemini Web | status=${res.status} | model=${res.model || 'unknown'} | elapsed=${res.elapsedSec}s${extraStr} | url=${res.url}]\n\n`
  return meta + res.reply
}

export function createMcpHandler(deps = {}) {
  const runners = {
    getStatus: deps.getStatus || getStatus,
    listModels: deps.listModels || listModels,
    startChrome: deps.startChrome || startChrome,
    listGeminiTabs: deps.listGeminiTabs || listGeminiTabs,
    getLastReply: deps.getLastReply || getLastReply,
    askGemini: deps.askGemini || askGemini,
    submitGeminiTask: deps.submitGeminiTask || submitGeminiTask,
    pollGeminiTask: deps.pollGeminiTask || pollGeminiTask,
  }

  const inflightControllers = new Map()

  async function callTool(name, args = {}, signal = null) {
    switch (name) {
      case 'gemini_web_status': {
        const status = await runners.getStatus()
        return textResult(JSON.stringify(status, null, 2), !status.ok)
      }

      case 'list_gemini_web_models': {
        const res = await runners.listModels({ tabId: args?.tab_id || null, signal })
        return textResult(JSON.stringify(res, null, 2), !res.ok)
      }

      case 'start_gemini_web_chrome': {
        const res = await runners.startChrome()
        return textResult(JSON.stringify(res, null, 2))
      }

      case 'list_gemini_web_tabs': {
        const tabs = await runners.listGeminiTabs()
        const safeTabs = tabs.map(({ id, title, url }) => ({ id, title, url }))
        return textResult(JSON.stringify({ count: safeTabs.length, tabs: safeTabs }, null, 2))
      }

      case 'get_gemini_web_last_reply': {
        const res = await runners.getLastReply({ tabId: args?.tab_id || null })
        const header = `[Gemini Web | auth=${res.authState} | model=${res.currentModel || 'unknown'} | generating=${res.isGenerating} | url=${res.url}]\n\n`
        return textResult(header + (res.reply || '(empty)'))
      }

      case 'ask_gemini_web': {
        const res = await runners.askGemini(mapTaskArgs(args, signal))
        if (!res.ok) return textResult(JSON.stringify(res, null, 2), true)
        return textResult(formatCompletedReply(res))
      }

      case 'submit_gemini_web_task': {
        const res = await runners.submitGeminiTask(mapTaskArgs(args, signal))
        return textResult(JSON.stringify(res, null, 2), !res.ok)
      }

      case 'poll_gemini_web_task': {
        const res = await runners.pollGeminiTask({
          taskId: args?.task_id,
          waitSec: args?.wait_sec ?? 0,
          signal,
        })
        if (!res.ok) return textResult(JSON.stringify(res, null, 2), true)
        if (res.status === 'done' || res.status === 'rate_limited') {
          return textResult(formatCompletedReply(res))
        }
        return textResult(JSON.stringify(res, null, 2))
      }

      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  }

  async function handleSingle(msg) {
    const { id, method, params } = msg || {}
    try {
      if (method === 'initialize') {
        const protocolVersion = params?.protocolVersion || '2024-11-05'
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        }
      }
      if (method === 'notifications/initialized') return null
      if (method === 'notifications/cancelled') {
        const reqId = params?.requestId
        if (reqId !== undefined && inflightControllers.has(reqId)) {
          inflightControllers.get(reqId).abort()
          inflightControllers.delete(reqId)
        }
        return null
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      if (method === 'tools/call') {
        const ac = new AbortController()
        if (id !== undefined) inflightControllers.set(id, ac)
        try {
          const result = await callTool(params?.name, params?.arguments || {}, ac.signal)
          return { jsonrpc: '2.0', id, result }
        } finally {
          if (id !== undefined) inflightControllers.delete(id)
        }
      }
      if (id === undefined) return null
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    } catch (err) {
      if (id === undefined) return null
      if (method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: textResult(String(err?.message || err), true),
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32000, message: String(err?.message || err) } }
    }
  }

  return async (msg) => {
    if (Array.isArray(msg)) {
      const replies = (await Promise.all(msg.map((m) => handleSingle(m)))).filter(Boolean)
      return replies.length > 0 ? replies : null
    }
    return handleSingle(msg)
  }
}

export function startStdioServer() {
  process.stdout.on('error', () => process.exit(0))
  const handle = createMcpHandler()
  let activeCount = 0
  let stdinClosed = false

  const maybeExit = () => {
    if (stdinClosed && activeCount === 0) process.exit(0)
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    activeCount++
    try {
      const msg = JSON.parse(trimmed)
      const reply = await handle(msg)
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n')
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${err?.message || err}` },
        }) + '\n'
      )
    } finally {
      activeCount--
      maybeExit()
    }
  })

  rl.on('close', () => {
    stdinClosed = true
    maybeExit()
  })
}

let isMain = false
try {
  isMain =
    Boolean(process.argv[1]) &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
} catch {}
if (isMain) {
  startStdioServer()
}
