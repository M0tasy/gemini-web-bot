#!/usr/bin/env node
// Zero-dependency stdio MCP Server exposing Gemini Web (via local Chrome CDP) to Mira / Mirasim.

import { realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  askGemini,
  getLastReply,
  getStatus,
  listGeminiTabs,
  listModels,
  startChrome,
} from './gemini-web.mjs'

export const SERVER_INFO = {
  name: 'gemini-web-bot',
  version: '0.4.0',
}

export const TOOLS = [
  {
    name: 'gemini_web_status',
    description:
      'Check whether the local debug Chrome (CDP 127.0.0.1:9222) and Gemini Web (gemini.google.com) session are running, signed into a Google account (signed_in vs guest vs auth_wall), and which Gemini model is currently selected.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'list_gemini_web_models',
    description:
      'Inspect the live Gemini Web model picker menu and list all available models/modes for the current signed-in account, plus a dynamic semantic tierMap (@coding, @deep, @fast, @auto).',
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
      'Launch or bring up the isolated debug Google Chrome instance (127.0.0.1:9222) at https://gemini.google.com/app. If the user is not signed in yet, call this first and ask the user to complete Google sign-in once.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ask_gemini_web',
    description:
      'Delegate a question, code review, architecture design, long-context analysis, or second-opinion task to Gemini Web (gemini.google.com) using the signed-in Google account quota, and wait for the complete Markdown reply. Serialized and rate-protected.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: {
          type: 'string',
          description: 'The prompt, task, or review request to send to Gemini Web.',
        },
        model: {
          type: 'string',
          description:
            'Optional Gemini Web model or future-proof semantic tier alias: "@coding" (coding & complex tasks), "@deep" (deep analysis/reasoning), "@fast" (everyday fast help), "@auto" (automatic), or any literal model name from list_gemini_web_models. Fails closed if unavailable or disabled.',
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of absolute local text/code file paths to inline into the prompt (combined cap 180 KiB; sensitive files like .env / keys are blocked).',
        },
        new_chat: {
          type: 'boolean',
          description:
            'If true, starts a fresh Gemini conversation before sending. Default false (continues the active tab conversation).',
        },
        timeout_sec: {
          type: 'number',
          description: 'Maximum seconds to wait for Gemini to finish generating (15–600, default 180).',
        },
        tab_id: {
          type: 'string',
          description: 'Optional CDP target tab ID from list_gemini_web_tabs.',
        },
      },
    },
  },
  {
    name: 'get_gemini_web_last_reply',
    description:
      'Read the latest Gemini Markdown response from the active gemini.google.com tab without sending a new prompt (useful if a long generation timed out and finished shortly after).',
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

export function createMcpHandler(deps = {}) {
  const runners = {
    getStatus: deps.getStatus || getStatus,
    listModels: deps.listModels || listModels,
    startChrome: deps.startChrome || startChrome,
    listGeminiTabs: deps.listGeminiTabs || listGeminiTabs,
    getLastReply: deps.getLastReply || getLastReply,
    askGemini: deps.askGemini || askGemini,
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
        const header = `[Gemini Web | auth=${res.authState} | generating=${res.isGenerating} | url=${res.url}]\n\n`
        return textResult(header + (res.reply || '(empty)'))
      }

      case 'ask_gemini_web': {
        const res = await runners.askGemini({
          prompt: args?.prompt,
          model: args?.model || null,
          contextFiles: args?.context_files || [],
          newChat: Boolean(args?.new_chat),
          timeoutSec: args?.timeout_sec || 180,
          tabId: args?.tab_id || null,
          signal,
        })
        if (!res.ok) {
          return textResult(JSON.stringify(res, null, 2), true)
        }
        const meta = `[Gemini Web | status=${res.status} | model=${res.model || 'unknown'} | elapsed=${res.elapsedSec}s | url=${res.url}]\n\n`
        return textResult(meta + res.reply)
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
    if (stdinClosed && activeCount === 0) {
      process.exit(0)
    }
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
