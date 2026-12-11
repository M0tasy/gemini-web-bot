#!/usr/bin/env node
import {
  askGemini,
  debugDom,
  getLastReply,
  getStatus,
  listGeminiTabs,
  listModels,
  pollGeminiTask,
  startChrome,
  submitGeminiTask,
} from './gemini-web.mjs'

function usage() {
  console.log(`gemini-web-bot v0.5.0 — Local Chrome CDP bridge for Gemini Web + Mira MCP

Usage:
  gemini-web-bot start-chrome                      Launch or bring up isolated debug Chrome on 127.0.0.1:9222
  gemini-web-bot status                            Check CDP, login state, model, and tab pool usage
  gemini-web-bot models                            List available Gemini Web models & semantic tierMap
  gemini-web-bot tabs                              List open gemini.google.com tabs
  gemini-web-bot ask <prompt> [options]            Send task and wait synchronously for Markdown reply
  gemini-web-bot submit <prompt> [options]         Async dispatch: send task and return { taskId, tabId }
  gemini-web-bot poll <taskId> [--wait <sec>]      Poll or collect reply for a submitted async taskId
  gemini-web-bot last [--tab <tabId>]              Fetch latest Markdown reply from a Gemini tab
  gemini-web-bot debug-dom [--tab <tabId>]         Inspect DOM selectors on a Gemini tab

Task Options (for 'ask' and 'submit'):
  -m, --model <name|@tier>     Model name or semantic tier (@coding | @deep | @fast | @auto)
  -a, --attach <path>          Attach local image/PDF/doc/code file natively (repeatable, <= 20 MiB)
  -f, --file <path>            Include text/code file (repeatable; >30 KiB auto-bundles as .md upload)
  -d, --dir <path>             Snapshot directory tree + source files (repeatable)
      --git-diff <repoDir>     Auto-collect 'git status' + 'git diff' from repository
      --git-base <ref>         Optional base ref for --git-diff (e.g. HEAD~1, main)
      --staged                 Use '--staged' with --git-diff
      --new-chat               Start a fresh Gemini conversation before sending
  -t, --timeout <sec>          Max generation timeout in seconds (15–600, default 180)
      --tab <tabId>            Target a specific tab ID from 'gemini-web-bot tabs'
      --allow-guest            Allow sending even if tab is in signed-out Guest mode
`)
}

function parseTaskCliArgs(rawArgs) {
  const promptParts = []
  const attachFiles = []
  const contextFiles = []
  const contextDirs = []
  let gitDiffCwd = null
  let gitDiffBase = null
  let gitDiffStaged = false
  let model = null
  let newChat = false
  let allowGuest = false
  let timeoutSec = 180
  let tabId = null

  const takeValue = (flag, idx) => {
    if (!rawArgs[idx + 1]) throw new Error(`${flag} requires a value`)
    return rawArgs[idx + 1]
  }

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]
    if (a === '--new-chat') newChat = true
    else if (a === '--allow-guest') allowGuest = true
    else if (a === '--staged') gitDiffStaged = true
    else if (a === '--model' || a === '-m') model = takeValue(a, i++)
    else if (a === '--attach' || a === '-a') attachFiles.push(takeValue(a, i++))
    else if (a === '--file' || a === '-f') contextFiles.push(takeValue(a, i++))
    else if (a === '--dir' || a === '-d') contextDirs.push(takeValue(a, i++))
    else if (a === '--git-diff') gitDiffCwd = takeValue(a, i++)
    else if (a === '--git-base') gitDiffBase = takeValue(a, i++)
    else if (a === '--timeout' || a === '-t') timeoutSec = Number(takeValue(a, i++))
    else if (a === '--tab') tabId = takeValue(a, i++)
    else promptParts.push(a)
  }

  return {
    prompt: promptParts.join(' ').trim(),
    model,
    attachFiles,
    contextFiles,
    contextDirs,
    gitDiffCwd,
    gitDiffBase,
    gitDiffStaged,
    newChat,
    allowGuest,
    timeoutSec,
    tabId,
  }
}

async function main() {
  const args = process.argv.slice(2)
  const cmd = args[0]
  if (!cmd || cmd === '-h' || cmd === '--help') {
    usage()
    return
  }

  if (cmd === 'start-chrome') {
    console.log(JSON.stringify(await startChrome(), null, 2))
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
    const tabIdx = args.indexOf('--tab')
    const tabId = tabIdx >= 0 ? args[tabIdx + 1] || null : null
    const res = await getLastReply({ tabId })
    console.log(res.reply || '')
    return
  }

  if (cmd === 'debug-dom') {
    const tabIdx = args.indexOf('--tab')
    const tabId = tabIdx >= 0 ? args[tabIdx + 1] || null : null
    console.log(JSON.stringify(await debugDom(undefined, tabId), null, 2))
    return
  }

  if (cmd === 'ask' || cmd === 'submit') {
    const opts = parseTaskCliArgs(args.slice(1))
    if (!opts.prompt) {
      usage()
      process.exitCode = 1
      return
    }
    if (cmd === 'submit') {
      const res = await submitGeminiTask(opts)
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    const res = await askGemini(opts)
    if (!res.ok) {
      console.error(JSON.stringify(res, null, 2))
      process.exitCode = 1
      return
    }
    console.log(res.reply)
    return
  }

  if (cmd === 'poll') {
    const taskId = args[1]
    if (!taskId || taskId.startsWith('-')) {
      console.error('Usage: gemini-web-bot poll <taskId> [--wait <sec>]')
      process.exitCode = 1
      return
    }
    let waitSec = 0
    for (let i = 2; i < args.length; i++) {
      if (args[i] === '--wait' || args[i] === '-w') {
        waitSec = Number(args[++i] || 0)
      }
    }
    const res = await pollGeminiTask({ taskId, waitSec })
    if (!res.ok) {
      console.error(JSON.stringify(res, null, 2))
      process.exitCode = 1
      return
    }
    if (res.status === 'done' || res.status === 'rate_limited') {
      console.log(res.reply)
    } else {
      console.log(JSON.stringify(res, null, 2))
    }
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
