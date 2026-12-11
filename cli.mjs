#!/usr/bin/env node
import {
  askGemini,
  debugDom,
  getLastReply,
  getStatus,
  listGeminiTabs,
  listModels,
  startChrome,
} from './gemini-web.mjs'

function usage() {
  console.log(`gemini-web-bot v0.4.0 — Local Chrome CDP bridge for Gemini Web + Mira MCP

Usage:
  gemini-web-bot start-chrome                      Launch or bring up isolated debug Chrome on 127.0.0.1:9222
  gemini-web-bot status                            Check CDP, login state, and currently selected model
  gemini-web-bot models                            List available Gemini Web models & semantic tierMap
  gemini-web-bot tabs                              List open gemini.google.com tabs
  gemini-web-bot ask <prompt> [--model <@coding|@deep|@fast|@auto|name>] [--new-chat] [--file <path>] [--timeout <sec>] [--allow-guest]
  gemini-web-bot last                              Fetch latest Markdown reply from active Gemini tab
  gemini-web-bot debug-dom                         Inspect DOM selectors on active Gemini tab
`)
}

async function main() {
  const args = process.argv.slice(2)
  const cmd = args[0]
  if (!cmd || cmd === '-h' || cmd === '--help') {
    usage()
    return
  }

  if (cmd === 'start-chrome') {
    const res = await startChrome()
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'status') {
    const res = await getStatus()
    console.log(JSON.stringify(res, null, 2))
    if (!res.ok) process.exitCode = 1
    return
  }

  if (cmd === 'models') {
    const res = await listModels()
    console.log(JSON.stringify(res, null, 2))
    if (!res.ok) process.exitCode = 1
    return
  }

  if (cmd === 'tabs') {
    const tabs = await listGeminiTabs()
    console.log(JSON.stringify(tabs.map(({ id, title, url }) => ({ id, title, url })), null, 2))
    return
  }

  if (cmd === 'last') {
    const res = await getLastReply()
    console.log(res.reply || '')
    return
  }

  if (cmd === 'debug-dom') {
    const res = await debugDom()
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'ask') {
    const promptParts = []
    const contextFiles = []
    let model = null
    let newChat = false
    let allowGuest = false
    let timeoutSec = 180
    let tabId = null

    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if (a === '--new-chat') {
        newChat = true
      } else if (a === '--allow-guest') {
        allowGuest = true
      } else if (a === '--model' || a === '-m') {
        if (!args[i + 1]) throw new Error(`${a} requires a model name`)
        model = args[++i]
      } else if (a === '--file' || a === '-f') {
        if (!args[i + 1]) throw new Error(`${a} requires a file path`)
        contextFiles.push(args[++i])
      } else if (a === '--timeout' || a === '-t') {
        if (!args[i + 1]) throw new Error(`${a} requires seconds`)
        timeoutSec = Number(args[++i])
      } else if (a === '--tab') {
        if (!args[i + 1]) throw new Error(`${a} requires a tab id`)
        tabId = args[++i]
      } else {
        promptParts.push(a)
      }
    }

    const prompt = promptParts.join(' ').trim()
    if (!prompt) {
      usage()
      process.exitCode = 1
      return
    }

    const res = await askGemini({ prompt, model, contextFiles, newChat, allowGuest, timeoutSec, tabId })
    if (!res.ok) {
      console.error(JSON.stringify(res, null, 2))
      process.exitCode = 1
      return
    }
    console.log(res.reply)
    return
  }

  console.error(`Unknown command: ${cmd}`)
  usage()
  process.exitCode = 1
}

main().catch((err) => {
  console.error(`Error: ${err?.message || err}`)
  process.exitCode = 1
})
