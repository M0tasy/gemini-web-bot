// Gemini Web browser driver over loopback Chrome DevTools Protocol (CDP) — v0.5.0.
// Zero external dependencies. Delegates input packing to ./context-packer.mjs and
// two-level concurrency / async task state to ./locks.mjs (zero duplicated logic).

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  CDP_HOST,
  CdpSession,
  DEFAULT_CDP_PORT,
  activateTab,
  createTab,
  getCdpVersion,
  listTargets,
} from './cdp.mjs'
import {
  buildPromptWithContext,
  isSensitiveFilePath,
  prepareRequestPayload,
} from './context-packer.mjs'
import {
  CAPTCHA_COOLDOWN_MS,
  DEFAULT_DATA_DIR,
  MIN_REQUEST_INTERVAL_MS,
  RATE_LIMIT_COOLDOWN_MS,
  generateTaskId,
  getMaxTabs,
  getTaskRecord,
  readSafetyState,
  readTabLease,
  releaseTabLease,
  saveTaskRecord,
  sleep,
  tryAcquireTabLease,
  updateSafetyState,
  updateTaskRecord,
  withSendLock,
} from './locks.mjs'

export { buildPromptWithContext, isSensitiveFilePath, prepareRequestPayload }

export const DATA_DIR = DEFAULT_DATA_DIR
export const CHROME_PROFILE_DIR = join(DATA_DIR, 'chrome-profile')
const GEMINI_APP_URL = 'https://gemini.google.com/app'

export function findChromeBinary() {
  const envBin = process.env.GEMINI_CHROME_BIN || process.env.CHROME_BIN
  if (envBin && existsSync(envBin)) return envBin

  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            join(homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/brave-browser',
          ]

  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

export async function startChrome(port = DEFAULT_CDP_PORT) {
  try {
    const version = await getCdpVersion(port)
    let tabs = await listGeminiTabs(port)
    let openedNewTab = false
    if (tabs.length === 0) {
      const created = await createTab(GEMINI_APP_URL, port)
      if (created?.id) await activateTab(created.id, port).catch(() => {})
      await sleep(800)
      tabs = await listGeminiTabs(port)
      openedNewTab = true
    } else {
      await activateTab(tabs[0].id, port).catch(() => {})
    }
    return {
      alreadyRunning: true,
      openedNewTab,
      geminiTabCount: tabs.length,
      port,
      browser: version.Browser,
      profileDir: CHROME_PROFILE_DIR,
    }
  } catch {}

  const bin = findChromeBinary()
  if (!bin) {
    throw new Error('Could not find Google Chrome/Chromium. Set GEMINI_CHROME_BIN to your browser binary path.')
  }

  await mkdir(CHROME_PROFILE_DIR, { recursive: true, mode: 0o700 })
  const args = [
    `--remote-debugging-address=${CDP_HOST}`,
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${CHROME_PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    GEMINI_APP_URL,
  ]

  const child = spawn(bin, args, {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()

  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    await sleep(300)
    try {
      const version = await getCdpVersion(port)
      return {
        alreadyRunning: false,
        started: true,
        pid: child.pid,
        port,
        browser: version.Browser,
        profileDir: CHROME_PROFILE_DIR,
      }
    } catch {}
  }
  throw new Error(`Launched Chrome (pid ${child.pid}), but CDP port ${port} did not respond within 10s.`)
}

export async function listGeminiTabs(port = DEFAULT_CDP_PORT) {
  const targets = await listTargets(port)
  return targets
    .filter(
      (t) =>
        t.type === 'page' &&
        typeof t.url === 'string' &&
        !t.url.includes('/RotateCookiesPage') &&
        !t.url.includes('/glic') &&
        (t.url.includes('gemini.google.com') || t.url.includes('accounts.google.com'))
    )
    .map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      wsUrl: t.webSocketDebuggerUrl,
    }))
}

async function resolveGeminiTab({ port = DEFAULT_CDP_PORT, tabId = null, autoOpen = true } = {}) {
  const tabs = await listGeminiTabs(port)
  if (tabId) {
    const found = tabs.find((t) => t.id === tabId)
    if (!found) throw new Error(`Gemini tab ${tabId} not found.`)
    return found
  }
  const appTab =
    tabs.find((t) => t.url.includes('gemini.google.com/app')) ||
    tabs.find((t) => t.url.includes('gemini.google.com')) ||
    tabs[0]
  if (appTab) return appTab

  if (!autoOpen) return null
  const created = await createTab(GEMINI_APP_URL, port)
  await sleep(1500)
  const refreshed = await listGeminiTabs(port)
  return (
    refreshed.find((t) => t.id === created.id) ||
    refreshed[0] || {
      id: created.id,
      title: created.title,
      url: created.url,
      wsUrl: created.webSocketDebuggerUrl,
    }
  )
}

// Pure browser-side DOM inspector & Markdown serializer.
export function inspectGeminiPage() {
  const url = location.href
  const title = document.title
  const host = location.hostname
  const pathname = location.pathname || ''
  const readyState = document.readyState

  const isVisible = (el) => {
    if (!el) return false
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  const findEditor = () => {
    const selectors = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]',
      'textarea[placeholder]',
    ]
    for (const sel of selectors) {
      const el = document.querySelector(sel)
      if (isVisible(el)) {
        const text = (el.innerText || el.value || '').trim()
        return { el, selector: sel, hasDraft: text.length > 0 }
      }
    }
    return null
  }

  const findSendButton = () => {
    const selectors = [
      'button[data-test-id="send-button"]',
      'button.send-button',
      'button[aria-label="Send message"]',
      'button[aria-label="Send"]',
      'button[aria-label*="傳送"]',
      'button[aria-label*="发送"]',
      'button[aria-label*="Send" i]',
      'button[mattooltip*="傳送"]',
      'button[mattooltip*="发送"]',
      'button[mattooltip*="Send" i]',
    ]
    for (const sel of selectors) {
      const els = document.querySelectorAll(sel)
      for (const el of els) {
        if (isVisible(el)) {
          const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true'
          return { selector: sel, disabled, ariaLabel: el.getAttribute('aria-label') || '' }
        }
      }
    }
    return null
  }

  const findStopButton = () => {
    const selectors = [
      'button[data-test-id="stop-button"]',
      'button[aria-label="Stop response"]',
      'button.stop-button',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'button[mattooltip*="Stop" i]',
      'button[mattooltip*="停止"]',
      'mat-icon[fonticon="stop"]',
      'mat-icon[data-mat-icon-name="stop"]',
    ]
    for (const sel of selectors) {
      const els = document.querySelectorAll(sel)
      for (const el of els) {
        const btn = el.closest('button') || el
        if (isVisible(btn)) {
          const label = (btn.getAttribute('aria-label') || btn.textContent || '').toLowerCase()
          if (
            !label.includes('record') &&
            !label.includes('voice') &&
            !label.includes('dictat') &&
            !label.includes('录音') &&
            !label.includes('語音') &&
            !label.includes('语音')
          ) {
            return { selector: sel, ariaLabel: btn.getAttribute('aria-label') || '' }
          }
        }
      }
    }
    return null
  }

  const detectAuthState = (editorObj) => {
    const bodySample = (document.body?.innerText || '').slice(0, 1500)
    const hasCaptchaFrame = Boolean(
      document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, #captcha-form')
    )
    if (
      pathname.startsWith('/sorry') ||
      hasCaptchaFrame ||
      /unusual traffic from your computer|检测到您的计算机网络中存在异常流量/i.test(bodySample)
    ) {
      return 'captcha'
    }

    if (host.includes('accounts.google.com') || /ServiceLogin|InteractiveLogin/i.test(url)) {
      return 'auth_wall'
    }

    const accountIndicator = document.querySelector(
      'a[aria-label*="Google Account" i], button[aria-label*="Google Account" i], a[aria-label*="Google 账号"], button[aria-label*="Google 账号"], a[aria-label*="Google 帳戶"], button[aria-label*="Google 帳戶"], a[href*="SignOutOptions"], img[src*="googleusercontent.com/ogw/"], img[src*="lh3.googleusercontent.com/a/"], a.gb_B[aria-label], [data-test-id="conversation"]'
    )
    const signInCandidates = Array.from(
      document.querySelectorAll(
        'a[href*="/signin"], a[href*="ServiceLogin"], a[href*="InteractiveLogin"], a[href*="accounts.google.com"], button, [role="button"]'
      )
    )
    const hasVisibleSignInCta = signInCandidates.some((el) => {
      if (!isVisible(el)) return false
      const href = el.getAttribute('href') || ''
      if (/\/signin|ServiceLogin|InteractiveLogin/i.test(href)) return true
      const txt = (el.innerText || el.textContent || '').trim()
      const aria = (el.getAttribute('aria-label') || '').trim()
      return /^(sign in|登录|登入)$/i.test(txt) || /^(sign in|登录|登入)$/i.test(aria)
    })

    if (hasVisibleSignInCta && !isVisible(accountIndicator)) {
      return editorObj ? 'guest' : 'auth_wall'
    }

    if (!editorObj) {
      if (/sign in|登录|登入/i.test(bodySample)) return 'auth_wall'
      return 'loading'
    }

    if (!accountIndicator && typeof performance !== 'undefined' && performance.now() < 3500) {
      return 'loading'
    }

    return 'signed_in'
  }

  const SKIP_TAGS = new Set([
    'MODEL-THOUGHTS',
    'BUTTON',
    'MAT-ICON',
    'SCRIPT',
    'STYLE',
    'SVG',
    'NOSCRIPT',
    'MESSAGE-ACTIONS',
  ])

  const shouldSkipElement = (el) => {
    if (SKIP_TAGS.has(el.tagName)) return true
    if (el.getAttribute('aria-hidden') === 'true') return true
    const testId = el.getAttribute('data-test-id') || ''
    if (testId.includes('thought')) return true
    const cls = typeof el.className === 'string' ? el.className : ''
    if (
      /\b(thoughts-container|model-thoughts|code-block-decoration|response-footer|citation-marker|source-footnote)\b/.test(
        cls
      )
    ) {
      return true
    }
    return false
  }

  const serializeTable = (tableEl) => {
    const rows = Array.from(tableEl.querySelectorAll('tr'))
    if (!rows.length) return ''
    const matrix = rows.map((tr) =>
      Array.from(tr.querySelectorAll('th, td')).map((cell) =>
        serializeChildren(cell).replace(/\s*\n+\s*/g, ' ').replace(/\|/g, '\\|').trim()
      )
    )
    const colCount = Math.max(0, ...matrix.map((r) => r.length))
    if (colCount === 0) return ''
    const lines = []
    matrix.forEach((row, idx) => {
      while (row.length < colCount) row.push('')
      lines.push('| ' + row.join(' | ') + ' |')
      if (idx === 0) {
        lines.push('| ' + Array(colCount).fill('---').join(' | ') + ' |')
      }
    })
    return '\n\n' + lines.join('\n') + '\n\n'
  }

  function serializeNode(node) {
    if (!node) return ''
    if (node.nodeType === 3) return node.nodeValue || ''
    if (node.nodeType !== 1) return ''
    const el = node
    if (shouldSkipElement(el)) return ''

    const tag = el.tagName
    if (tag === 'BR') return '\n'
    if (tag === 'HR') return '\n\n---\n\n'
    if (tag === 'TABLE') return serializeTable(el)

    if (tag === 'PRE') {
      const codeEl = el.querySelector('code')
      const cls = codeEl?.className || el.className || ''
      const langMatch = String(cls).match(/language-([a-zA-Z0-9_+#.-]+)/)
      const lang = langMatch ? langMatch[1] : ''
      const rawCode = (codeEl ? codeEl.textContent : el.textContent) || ''
      return '\n\n```' + lang + '\n' + rawCode.replace(/\r\n/g, '\n').replace(/\n$/, '') + '\n```\n\n'
    }

    if (tag === 'CODE') {
      const txt = (el.textContent || '').replace(/\r\n/g, '\n')
      return txt.includes('`') ? '`` ' + txt + ' ``' : '`' + txt + '`'
    }

    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1])
      const inner = serializeChildren(el).replace(/\s*\n+\s*/g, ' ').trim()
      return inner ? '\n\n' + '#'.repeat(level) + ' ' + inner + '\n\n' : ''
    }

    if (tag === 'LI') {
      const parentTag = el.parentElement?.tagName
      let prefix = '- '
      if (parentTag === 'OL') {
        const siblings = Array.from(el.parentElement.children).filter((c) => c.tagName === 'LI')
        const idx = siblings.indexOf(el)
        prefix = `${idx >= 0 ? idx + 1 : 1}. `
      }
      const inner = serializeChildren(el).trim().replace(/\n/g, '\n  ')
      return inner ? '\n' + prefix + inner : ''
    }

    if (tag === 'UL' || tag === 'OL') return '\n' + serializeChildren(el) + '\n'

    if (tag === 'BLOCKQUOTE') {
      const inner = serializeChildren(el).trim()
      if (!inner) return ''
      return (
        '\n\n' +
        inner
          .split('\n')
          .map((l) => '> ' + l)
          .join('\n') +
        '\n\n'
      )
    }

    if (
      tag === 'P' ||
      tag === 'DIV' ||
      tag === 'SECTION' ||
      tag === 'ARTICLE' ||
      tag === 'MESSAGE-CONTENT'
    ) {
      const inner = serializeChildren(el)
      return inner ? '\n\n' + inner + '\n\n' : ''
    }

    return serializeChildren(el)
  }

  function serializeChildren(parent) {
    let out = ''
    for (const child of parent.childNodes) out += serializeNode(child)
    return out
  }

  const cleanMarkdown = (root) => {
    if (!root) return ''
    return serializeNode(root)
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  const findMainAnswerNode = (responseNode) => {
    const candidates = [
      '.markdown-main-panel',
      'message-content .markdown',
      'message-content',
      '.model-response-text',
      '.markdown',
    ]
    for (const sel of candidates) {
      const matches = responseNode.querySelectorAll(sel)
      for (const m of matches) {
        if (!m.closest('model-thoughts, .thoughts-container, [data-test-id*="thought"]')) {
          return m
        }
      }
    }
    return responseNode
  }

  const getResponses = () => {
    const containerSelectors = [
      'model-response',
      '[data-test-id*="model-response"]',
      'message-content.model-response-text',
      '.model-response-text',
      '.response-container-content',
    ]
    let nodes = []
    let matchedSelector = null
    for (const sel of containerSelectors) {
      const found = Array.from(document.querySelectorAll(sel))
      if (found.length > 0) {
        nodes = found
        matchedSelector = sel
        break
      }
    }

    const items = nodes.map((node) => {
      const hasThoughts = Boolean(
        node.querySelector('model-thoughts, .thoughts-container, [data-test-id*="thought"]')
      )
      const hasSpinner = Boolean(
        node.querySelector(
          'mat-progress-spinner, mat-progress-bar, [aria-busy="true"], .loading-indicator, .thinking-indicator, .pending'
        )
      )
      const hasFooterActions = Boolean(
        node.querySelector(
          'message-actions button, button[aria-label*="Copy" i], button[aria-label*="复制"], button[aria-label*="複製"], button[data-test-id*="copy"], button[aria-label*="Good response" i], thumb-up-button'
        )
      )
      const body = findMainAnswerNode(node)
      const text = cleanMarkdown(body)
      const thinking = hasSpinner || (hasThoughts && !text && !hasFooterActions)
      return { text, thinking, hasThoughts, hasFooterActions }
    })
    return { matchedSelector, count: items.length, items }
  }

  const findModelPicker = () => {
    const selectors = [
      'button[data-test-id="bard-mode-menu-button"]',
      'button[aria-label*="mode picker" i]',
      'button[aria-label*="模式挑選器"]',
      'button[aria-label*="模式选择器"]',
      'button.input-area-switch',
    ]
    for (const sel of selectors) {
      const el = document.querySelector(sel)
      if (isVisible(el)) {
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
        const aria = (el.getAttribute('aria-label') || '').trim()
        return { selector: sel, label: text || aria || null, ariaLabel: aria }
      }
    }
    return null
  }

  const inspectAttachments = () => {
    const chips = Array.from(document.querySelectorAll('uploader-file-preview')).filter(isVisible)
    const uploading = chips.some((c) =>
      Boolean(
        c.querySelector(
          'mat-progress-spinner, mat-spinner, mat-progress-bar, [role="progressbar"], .loading, .uploading'
        )
      )
    )
    return { count: chips.length, uploading }
  }

  const editor = findEditor()
  const sendBtn = findSendButton()
  const stopBtn = findStopButton()
  const modelPicker = findModelPicker()
  const attachments = inspectAttachments()
  const authState = detectAuthState(editor)
  const responses = getResponses()
  const lastResp = responses.items[responses.items.length - 1] || null

  const recentText = (lastResp?.text || '') + '\n' + (document.body?.innerText || '').slice(0, 600)
  const rateLimited =
    /you('ve| have) reached your (gemini|chat|usage|daily|prompt)? ?limit|too many requests|quota exceeded|配额已用完|已达到.*上限|已達到.*上限|请求过多|請求過多/i.test(
      recentText
    )

  return {
    url,
    title,
    readyState,
    authState,
    loggedIn: authState === 'signed_in',
    needsLogin: authState === 'auth_wall' || authState === 'guest',
    needsHuman: authState === 'captcha' || authState === 'auth_wall' || authState === 'guest',
    rateLimited,
    currentModel: modelPicker?.label || null,
    modelPickerSelector: modelPicker?.selector || null,
    attachmentCount: attachments.count,
    attachmentUploading: attachments.uploading,
    editorSelector: editor?.selector || null,
    hasDraft: Boolean(editor?.hasDraft),
    sendButton: sendBtn,
    stopButton: stopBtn,
    isGenerating: Boolean(stopBtn) || Boolean(lastResp?.thinking),
    responseSelector: responses.matchedSelector,
    responseCount: responses.count,
    lastHasFooterActions: Boolean(lastResp?.hasFooterActions),
    lastReply: lastResp?.text || '',
  }
}

const PAGE_INSPECT_EXPR = `(${inspectGeminiPage.toString()})()`

// --- Model & Semantic Tier Matching ---

const AUTO_ALIASES = new Set(['auto', '自动', '自動', 'default', '@auto', 'tier:auto'])
const GENERIC_FAMILY_LABELS = new Set(['pro', 'flash', 'ultra', 'nano', 'thinking'])

const EXPLICIT_TIER_ALIASES = new Map([
  ['@auto', '@auto'],
  ['tier:auto', '@auto'],
  ['@fast', '@fast'],
  ['@light', '@fast'],
  ['@daily', '@fast'],
  ['@quick', '@fast'],
  ['tier:fast', '@fast'],
  ['@deep', '@deep'],
  ['@reasoning', '@deep'],
  ['@think', '@deep'],
  ['@analysis', '@deep'],
  ['tier:deep', '@deep'],
  ['@coding', '@coding'],
  ['@code', '@coding'],
  ['@complex', '@coding'],
  ['@dev', '@coding'],
  ['tier:coding', '@coding'],
])

const IMPLICIT_TIER_ALIASES = new Map([
  ['fast', '@fast'],
  ['light', '@fast'],
  ['daily', '@fast'],
  ['quick', '@fast'],
  ['deep', '@deep'],
  ['reasoning', '@deep'],
  ['analysis', '@deep'],
  ['coding', '@coding'],
  ['code', '@coding'],
  ['complex', '@coding'],
])

let cachedMenuSnapshot = null
const MENU_CACHE_TTL_MS = 5 * 60 * 1000

function normalizeToken(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
}

export function resolveSemanticTier(query, { allowImplicit = false } = {}) {
  const q = normalizeToken(query)
  if (!q) return null
  if (AUTO_ALIASES.has(q)) return '@auto'
  if (EXPLICIT_TIER_ALIASES.has(q)) return EXPLICIT_TIER_ALIASES.get(q)
  if (allowImplicit && IMPLICIT_TIER_ALIASES.has(q)) return IMPLICIT_TIER_ALIASES.get(q)
  return null
}

function isAutoOption(title, subtitle) {
  return (
    AUTO_ALIASES.has(title) ||
    AUTO_ALIASES.has(subtitle) ||
    /^(auto|自动|自動)\b/i.test(title) ||
    /根据需求调整|根據需求調整|adjusts to your needs/i.test(`${title} ${subtitle}`)
  )
}

export function matchSemanticTier(tier, options = []) {
  if (!tier || !Array.isArray(options) || options.length === 0) {
    return { matched: null, disabled: false, ambiguous: false, candidates: [], tier }
  }

  const scored = []
  for (const opt of options) {
    const title = normalizeToken(opt.title)
    const subtitle = normalizeToken(opt.subtitle)
    const autoOpt = isAutoOption(title, subtitle)
    let score = 0

    if (tier === '@auto') {
      if (autoOpt) score += 10
    } else if (!autoOpt) {
      if (tier === '@fast') {
        if (
          /全天候|貼心協助|贴心协助|日常|快速|极速|極速|轻量|輕量|\b(everyday|all-day|all-around|fast|quick|daily|lightweight)\b/i.test(
            title
          )
        ) {
          score += 10
        }
        if (/\b(flash|lite|nano)\b/i.test(`${title} ${subtitle}`)) score += 4
      } else if (tier === '@deep') {
        if (
          /深入分析|深度分析|深度思考|深度推理|复杂推理|複雜推理|推理与分析|推理與分析|\b(deep analysis|in-depth|deep think|deep research|reasoning)\b/i.test(
            title
          )
        ) {
          score += 10
        }
        if (/\b(thinking|deep think)\b/i.test(`${title} ${subtitle}`)) score += 4
        if (/\bpro\b/i.test(subtitle)) score += 2
      } else if (tier === '@coding') {
        if (
          /程式編寫|程式设计|程序设计|代码编写|代碼編寫|编程|編程|複雜任務|复杂任务|代码|代碼|\b(coding|code|programming|complex tasks?|software)\b/i.test(
            title
          )
        ) {
          score += 10
        }
        if (/\b(pro|ultra)\b/i.test(subtitle)) score += 2
      }
    }

    if (score > 0) scored.push({ opt, score })
  }

  if (scored.length === 0) {
    return { matched: null, disabled: false, ambiguous: false, candidates: [], tier }
  }

  scored.sort((a, b) => b.score - a.score)
  const topScore = scored[0].score
  const topHits = scored.filter((s) => s.score === topScore)

  if (topHits.length > 1) {
    return {
      matched: null,
      disabled: false,
      ambiguous: true,
      candidates: topHits.map((h) => h.opt.label),
      tier,
    }
  }

  const winner = topHits[0].opt
  return {
    matched: winner,
    disabled: Boolean(winner.disabled),
    ambiguous: false,
    candidates: [winner.label],
    tier,
  }
}

export function buildTierMap(options = []) {
  const map = {}
  for (const tier of ['@auto', '@fast', '@deep', '@coding']) {
    const res = matchSemanticTier(tier, options)
    map[tier] = res.matched ? res.matched.label : null
  }
  return map
}

export function matchesCurrentModelLabel(requestedModel, currentModel) {
  const q = normalizeToken(requestedModel)
  const cur = normalizeToken(currentModel)
  if (!q || !cur) return false
  if (q === cur) return true
  if (AUTO_ALIASES.has(q) && AUTO_ALIASES.has(cur)) return true
  if (q.startsWith('@') || q.startsWith('tier:')) return false
  if (GENERIC_FAMILY_LABELS.has(cur)) return false

  const curEscaped = cur.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (cur.length >= 3 && new RegExp(`^(?:gemini\\s+)?(?:\\d+(?:\\.\\d+)?\\s+)?${curEscaped}$`, 'i').test(q)) {
    return true
  }
  return false
}

export function matchModelOption(requestedModel, options = []) {
  const q = normalizeToken(requestedModel)
  if (!q || !Array.isArray(options) || options.length === 0) {
    return { matched: null, disabled: false, ambiguous: false, candidates: [] }
  }

  const explicitTier = resolveSemanticTier(q, { allowImplicit: false })
  if (explicitTier) return matchSemanticTier(explicitTier, options)

  const normalized = options.map((opt) => {
    const title = normalizeToken(opt.title)
    const subtitle = normalizeToken(opt.subtitle)
    const label = normalizeToken(opt.label)
    const combined = `${title} ${subtitle}`.trim()
    const shortSubtitle = subtitle.replace(/^(gemini\s*)?\d+(?:\.\d+)?\s+/i, '').trim()
    const shortTitle = title.replace(/^(gemini\s*)?\d+(?:\.\d+)?\s+/i, '').trim()
    return { opt, title, subtitle, label, combined, shortSubtitle, shortTitle }
  })

  let hits = normalized.filter(
    (x) =>
      x.title === q ||
      x.subtitle === q ||
      x.shortSubtitle === q ||
      x.shortTitle === q ||
      x.label === q
  )

  if (hits.length === 0) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(^|[\\s\\-_./])${escaped}($|[\\s\\-_./])`, 'i')
    hits = normalized.filter((x) => re.test(x.subtitle) || re.test(x.title))
  }

  if (hits.length === 0) {
    hits = normalized.filter((x) => x.combined.includes(q))
  }

  if (hits.length === 0) {
    const implicitTier = resolveSemanticTier(q, { allowImplicit: true })
    if (implicitTier) return matchSemanticTier(implicitTier, options)
  }

  if (hits.length === 0) {
    return { matched: null, disabled: false, ambiguous: false, candidates: [] }
  }

  if (hits.length > 1) {
    return {
      matched: null,
      disabled: false,
      ambiguous: true,
      candidates: hits.map((h) => h.opt.label),
    }
  }

  const hit = hits[0]
  return {
    matched: hit.opt,
    disabled: Boolean(hit.opt.disabled),
    ambiguous: false,
    candidates: [hit.opt.label],
  }
}

function browserReadVisibleModelOptions() {
  const selectors = [
    '[role="menuitemradio"][data-test-id^="bard-mode-option-"]',
    '[data-test-id^="bard-mode-option-"]',
    '[role="menuitemradio"]',
  ]
  let found = []
  for (const sel of selectors) {
    const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
    if (els.length > 0) {
      found = els
      break
    }
  }
  return found.map((el, index) => {
    const lines = (el.innerText || el.textContent || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const title = lines[0] || ''
    const subtitle = lines.slice(1).join(' — ')
    const label = subtitle ? `${title} (${subtitle})` : title
    const cls = typeof el.className === 'string' ? el.className : ''
    const isDisabled = Boolean(
      el.disabled ||
        el.hasAttribute('disabled') ||
        el.getAttribute('aria-disabled') === 'true' ||
        /\b(mdc-list-item--disabled|mat-mdc-menu-item-disabled)\b/i.test(cls) ||
        el.querySelector('[disabled], [aria-disabled="true"]')
    )
    return {
      index,
      testId: el.getAttribute('data-test-id') || null,
      title,
      subtitle,
      label,
      selected: el.getAttribute('aria-checked') === 'true',
      disabled: isDisabled,
    }
  })
}

function browserClickModelPickerIfClosed() {
  const alreadyOpen = Array.from(
    document.querySelectorAll(
      '[role="menuitemradio"][data-test-id^="bard-mode-option-"], [data-test-id^="bard-mode-option-"], [role="menuitemradio"]'
    )
  ).some((el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  })
  if (alreadyOpen) return { ok: true, alreadyOpen: true }

  const selectors = [
    'button[data-test-id="bard-mode-menu-button"]',
    'button[aria-label*="mode picker" i]',
    'button[aria-label*="模式挑選器"]',
    'button[aria-label*="模式选择器"]',
    'button.input-area-switch',
  ]
  for (const sel of selectors) {
    const btn = document.querySelector(sel)
    if (!btn) continue
    const r = btn.getBoundingClientRect()
    const disabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true'
    if (r.width > 0 && r.height > 0 && !disabled) {
      btn.click()
      return { ok: true, alreadyOpen: false, selector: sel }
    }
  }
  return { ok: false }
}

function browserClickModelOption(targetTestId, targetIndex) {
  if (targetTestId) {
    const candidates = Array.from(document.querySelectorAll('[data-test-id]'))
    const byId = candidates.find((el) => {
      if (el.getAttribute('data-test-id') !== targetTestId) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
    if (byId) {
      byId.click()
      return { clicked: true, via: 'testId' }
    }
  }
  const selectors = [
    '[role="menuitemradio"][data-test-id^="bard-mode-option-"]',
    '[data-test-id^="bard-mode-option-"]',
    '[role="menuitemradio"]',
  ]
  for (const sel of selectors) {
    const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
    if (els.length > 0) {
      if (els[targetIndex]) {
        els[targetIndex].click()
        return { clicked: true, via: 'index' }
      }
      break
    }
  }
  return { clicked: false }
}

async function closeOverlayMenuIfOpen(cdp) {
  const closedViaBackdrop = await cdp
    .eval(
      `(() => {
        const openMenu = Array.from(
          document.querySelectorAll('[role="menuitemradio"], [role="menu"]')
        ).some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!openMenu) return { wasOpen: false, closed: true };
        const backdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-backdrop');
        if (backdrop) {
          backdrop.click();
          return { wasOpen: true, closed: true, via: 'backdrop' };
        }
        return { wasOpen: true, closed: false };
      })()`,
      { userGesture: true }
    )
    .catch(() => ({ wasOpen: false, closed: true }))

  if (closedViaBackdrop?.wasOpen && !closedViaBackdrop?.closed) {
    await cdp
      .send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      })
      .catch(() => {})
    await cdp
      .send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      })
      .catch(() => {})
  }
}

async function openAndReadModelOptions(cdp, signal = null) {
  const opened = await cdp.eval(`(${browserClickModelPickerIfClosed.toString()})()`, {
    userGesture: true,
  })
  if (!opened?.ok) {
    return { ok: false, options: [], error: 'Model picker button was not found on the page.' }
  }

  const readExpr = `(${browserReadVisibleModelOptions.toString()})()`
  const deadline = Date.now() + 2500
  let options = []
  while (Date.now() < deadline) {
    if (!opened.alreadyOpen) await sleep(200, signal)
    options = await cdp.eval(readExpr)
    if (Array.isArray(options) && options.length > 0) break
    if (opened.alreadyOpen) await sleep(200, signal)
  }

  if (options.length > 0) {
    cachedMenuSnapshot = { at: Date.now(), options }
  }
  return { ok: options.length > 0, options }
}

async function selectModelInTab(cdp, requestedModel, currentModel, signal = null) {
  if (!requestedModel || !String(requestedModel).trim()) {
    return { ok: true, switched: false, selectedModel: currentModel || null }
  }
  if (matchesCurrentModelLabel(requestedModel, currentModel)) {
    return { ok: true, switched: false, selectedModel: currentModel }
  }

  const tier = resolveSemanticTier(requestedModel, { allowImplicit: true })
  if (
    tier &&
    currentModel &&
    cachedMenuSnapshot &&
    Date.now() - cachedMenuSnapshot.at < MENU_CACHE_TTL_MS
  ) {
    const cachedHit = matchSemanticTier(tier, cachedMenuSnapshot.options)
    if (
      cachedHit.matched &&
      !cachedHit.disabled &&
      matchesCurrentModelLabel(cachedHit.matched.subtitle || cachedHit.matched.title, currentModel)
    ) {
      return { ok: true, switched: false, selectedModel: currentModel }
    }
  }

  const menu = await openAndReadModelOptions(cdp, signal)
  if (!menu.ok) {
    await closeOverlayMenuIfOpen(cdp)
    return {
      ok: false,
      status: 'model_picker_unavailable',
      message: menu.error || 'Could not open Gemini model picker menu.',
    }
  }

  const availableSummary = menu.options.map((o) => ({
    title: o.title,
    subtitle: o.subtitle,
    selected: o.selected,
    disabled: o.disabled,
  }))

  const { matched, disabled, ambiguous, candidates } = matchModelOption(requestedModel, menu.options)
  if (ambiguous) {
    await closeOverlayMenuIfOpen(cdp)
    return {
      ok: false,
      status: 'model_ambiguous',
      requestedModel,
      candidates,
      availableModels: availableSummary,
      message: `Model query "${requestedModel}" matched multiple models (${candidates.join(', ')}). Please pass a more specific model name.`,
    }
  }

  if (!matched) {
    await closeOverlayMenuIfOpen(cdp)
    return {
      ok: false,
      status: 'model_not_found',
      requestedModel,
      availableModels: availableSummary,
      message: `Model "${requestedModel}" was not found in Gemini Web's model menu.`,
    }
  }

  if (disabled) {
    await closeOverlayMenuIfOpen(cdp)
    return {
      ok: false,
      status: 'model_disabled',
      requestedModel,
      matchedModel: matched.label,
      availableModels: availableSummary,
      message: `Model "${matched.label}" is currently disabled (likely rate-limited or unavailable on this account).`,
    }
  }

  if (matched.selected) {
    await closeOverlayMenuIfOpen(cdp)
    return {
      ok: true,
      switched: false,
      selectedModel: currentModel || matched.subtitle || matched.title,
    }
  }

  const clickRes = await cdp.eval(
    `(${browserClickModelOption.toString()})(${JSON.stringify(matched.testId)}, ${JSON.stringify(matched.index)})`,
    { userGesture: true }
  )

  if (!clickRes?.clicked) {
    await closeOverlayMenuIfOpen(cdp)
    return {
      ok: false,
      status: 'model_switch_failed',
      message: `Found model "${matched.label}", but clicking it failed.`,
    }
  }

  const deadline = Date.now() + 2500
  let updatedModel = currentModel
  let confirmed = false
  while (Date.now() < deadline) {
    await sleep(200, signal)
    const st = await cdp.eval(PAGE_INSPECT_EXPR)
    updatedModel = st.currentModel
    if (
      updatedModel &&
      ((currentModel && updatedModel !== currentModel) ||
        matchesCurrentModelLabel(requestedModel, updatedModel) ||
        matchesCurrentModelLabel(matched.subtitle || matched.title, updatedModel))
    ) {
      confirmed = true
      break
    }
  }

  await closeOverlayMenuIfOpen(cdp)

  if (!confirmed) {
    const verifyMenu = await openAndReadModelOptions(cdp, signal)
    await closeOverlayMenuIfOpen(cdp)
    const nowChecked = verifyMenu.options.find(
      (o) => (matched.testId && o.testId === matched.testId) || o.label === matched.label
    )
    if (!nowChecked?.selected) {
      return {
        ok: false,
        status: 'model_switch_unconfirmed',
        requestedModel,
        matchedModel: matched.label,
        currentModel: updatedModel,
        message: `Clicked model "${matched.label}", but Gemini Web stayed on "${updatedModel || 'unknown'}".`,
      }
    }
  }

  return {
    ok: true,
    switched: true,
    previousModel: currentModel || null,
    selectedModel: updatedModel || matched.subtitle || matched.title,
    matchedLabel: matched.label,
  }
}

// --- Native Multimodal & Document Attachment Upload ---

async function clearDraftAttachments(cdp, signal = null) {
  const removed = await cdp.eval(
    `(() => {
      const btns = Array.from(document.querySelectorAll('uploader-file-preview button'));
      let count = 0;
      for (const b of btns) {
        const r = b.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && !b.disabled) {
          b.click();
          count++;
        }
      }
      return count;
    })()`,
    { userGesture: true }
  )
  if (removed > 0) await sleep(300, signal)
}

async function ensureHiddenFileInputsMounted(cdp, signal = null) {
  const hasInputs = await cdp.eval(
    `Boolean(document.querySelector('input[type="file"]'))`
  )
  if (hasInputs) return true

  // Click the "+" ("Upload & tools") trigger once to mount lazy uploader inputs, then close menu
  await cdp.eval(
    `(() => {
      const btn = document.querySelector('button[aria-label*="Upload & tools" i], button[aria-label*="上傳與工具"], button[aria-label*="上传与工具"]');
      if (btn) btn.click();
    })()`,
    { userGesture: true }
  )
  await sleep(300, signal)
  await closeOverlayMenuIfOpen(cdp)
  return Boolean(await cdp.eval(`Boolean(document.querySelector('input[type="file"]'))`))
}

async function uploadAttachmentsToTab(cdp, { mediaFiles = [], docFiles = [] }, signal = null) {
  const totalCount = mediaFiles.length + docFiles.length
  if (totalCount === 0) return { ok: true, uploadedCount: 0 }

  await clearDraftAttachments(cdp, signal)
  const mounted = await ensureHiddenFileInputsMounted(cdp, signal)
  if (!mounted) {
    return {
      ok: false,
      status: 'upload_input_not_found',
      message: 'Could not locate file upload inputs on Gemini Web (check if signed in).',
    }
  }

  if (mediaFiles.length > 0) {
    const res = await cdp.setFileInputFiles('input[type="file"][accept*="image"]', mediaFiles)
    if (!res.ok) {
      const fallback = await cdp.setFileInputFiles('input[type="file"]', mediaFiles)
      if (!fallback.ok) {
        return {
          ok: false,
          status: 'upload_input_not_found',
          message: 'Could not attach image/media files to Gemini Web file input.',
        }
      }
    }
    await sleep(350, signal)
  }

  if (docFiles.length > 0) {
    const res = await cdp.setFileInputFiles(
      'input[type="file"]:not([accept*="image"])',
      docFiles
    )
    if (!res.ok) {
      const fallback = await cdp.setFileInputFiles('input[type="file"]', docFiles)
      if (!fallback.ok) {
        return {
          ok: false,
          status: 'upload_input_not_found',
          message: 'Could not attach document/code files to Gemini Web file input.',
        }
      }
    }
    await sleep(350, signal)
  }

  // Wait up to 30s for all preview chips to appear and finish uploading
  const uploadDeadline = Date.now() + 30000
  while (Date.now() < uploadDeadline) {
    await sleep(350, signal)
    const st = await cdp.eval(PAGE_INSPECT_EXPR)
    if (st.attachmentCount >= totalCount && !st.attachmentUploading) {
      return { ok: true, uploadedCount: st.attachmentCount }
    }
  }

  return {
    ok: false,
    status: 'upload_timeout',
    message: `Timed out after 30s waiting for ${totalCount} attachment(s) to finish uploading in Gemini Web.`,
  }
}

// --- Tab Navigation & Pool Allocation ---

async function waitForReadyState(cdp, timeoutMs = 15000, signal = null) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await cdp.eval(PAGE_INSPECT_EXPR)
    if (state.authState !== 'loading') return state
    await sleep(400, signal)
  }
  return cdp.eval(PAGE_INSPECT_EXPR)
}

async function openFreshChatInTab(cdp, signal = null) {
  const clickedNew = await cdp.eval(
    `(() => {
      const selectors = [
        'a[data-test-id="new-chat-button"]',
        'button[data-test-id="new-chat-button"]',
        'a[aria-label*="New chat" i]',
        'button[aria-label*="New chat" i]',
        'a[aria-label*="新对话"]',
        'button[aria-label*="新对话"]',
        'a[aria-label*="新增對話"]',
        'button[aria-label*="新增對話"]',
        'a[aria-label*="发起新对话"]',
        'button[aria-label*="发起新对话"]',
        'a[href="/app"]'
      ];
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel)) {
          const r = el.getBoundingClientRect();
          const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
          if (r.width > 0 && r.height > 0 && !disabled) {
            el.click();
            return { clicked: true, selector: sel };
          }
        }
      }
      return { clicked: false };
    })()`,
    { userGesture: true }
  )

  if (clickedNew?.clicked) {
    const spaDeadline = Date.now() + 5000
    while (Date.now() < spaDeadline) {
      await sleep(350, signal)
      const st = await cdp.eval(PAGE_INSPECT_EXPR)
      if (st.responseCount === 0 && st.editorSelector) return st
    }
  }

  await cdp.send('Page.navigate', { url: GEMINI_APP_URL })
  await sleep(900, signal)
  const navDeadline = Date.now() + 15000
  while (Date.now() < navDeadline) {
    const st = await cdp.eval(PAGE_INSPECT_EXPR).catch(() => null)
    if (
      st &&
      st.readyState === 'complete' &&
      (st.needsHuman || (st.editorSelector && st.responseCount === 0))
    ) {
      return st
    }
    await sleep(400, signal)
  }
  return waitForReadyState(cdp, 5000, signal)
}

async function acquirePooledTabSlot({
  port = DEFAULT_CDP_PORT,
  tabId = null,
  taskId,
  leaseTtlMs,
  maxTabs = getMaxTabs(),
  dataDir = DATA_DIR,
  waitTimeoutMs = 180000,
  signal = null,
}) {
  const deadline = Date.now() + waitTimeoutMs

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Request cancelled')
    const tabs = await listGeminiTabs(port)

    // Case 1: Specific tab explicitly requested
    if (tabId) {
      const target = tabs.find((t) => t.id === tabId)
      if (!target) throw new Error(`Gemini tab ${tabId} not found.`)
      const claim = await tryAcquireTabLease(target.id, { taskId, ttlMs: leaseTtlMs, dataDir })
      if (claim.acquired) {
        return { target, freshlyCreated: false }
      }
      await sleep(500, signal)
      continue
    }

    // Case 2: Try any idle existing Gemini tab first
    const appTabs = [
      ...tabs.filter((t) => t.url.includes('gemini.google.com/app')),
      ...tabs.filter((t) => !t.url.includes('gemini.google.com/app')),
    ]

    for (const candidate of appTabs) {
      const claim = await tryAcquireTabLease(candidate.id, { taskId, ttlMs: leaseTtlMs, dataDir })
      if (!claim.acquired) continue

      // Verify the user isn't manually running a generation in this unleased tab
      const probeCdp = new CdpSession(candidate.wsUrl)
      let busyInPage = false
      try {
        await probeCdp.connect(4000)
        const st = await probeCdp.eval(PAGE_INSPECT_EXPR)
        busyInPage = Boolean(st.isGenerating)
      } catch {
        busyInPage = false
      } finally {
        probeCdp.close()
      }

      if (!busyInPage) {
        return { target: candidate, freshlyCreated: false }
      }
      await releaseTabLease(candidate.id, { taskId, dataDir })
    }

    // Case 3: All open tabs are busy, but pool has room (< maxTabs) -> spawn a new pooled tab
    if (appTabs.length < maxTabs) {
      const created = await createTab(GEMINI_APP_URL, port)
      await sleep(1400, signal)
      const refreshed = await listGeminiTabs(port)
      const target = refreshed.find((t) => t.id === created.id) || {
        id: created.id,
        title: created.title,
        url: created.url,
        wsUrl: created.webSocketDebuggerUrl,
      }
      const claim = await tryAcquireTabLease(target.id, { taskId, ttlMs: leaseTtlMs, dataDir })
      if (claim.acquired) {
        await updateSafetyState((cur) => {
          const managed = new Set(Array.isArray(cur.managedTabIds) ? cur.managedTabIds : [])
          managed.add(target.id)
          return { ...cur, managedTabIds: Array.from(managed) }
        }, dataDir)
        return { target, freshlyCreated: true }
      }
    }

    // Case 4: Pool is at maxTabs capacity -> wait briefly for the earliest tab lease to free up
    await sleep(600, signal)
  }

  throw new Error(
    `Timed out waiting for a free Gemini tab slot (max concurrent tabs = ${maxTabs}).`
  )
}

// --- Public Read-Only Inspection APIs ---

export async function listModels({
  port = DEFAULT_CDP_PORT,
  tabId = null,
  dataDir = DATA_DIR,
  signal = null,
} = {}) {
  return withSendLock(
    async () => {
      try {
        await getCdpVersion(port)
      } catch {
        throw new Error(
          `Chrome CDP is not running on 127.0.0.1:${port}. Call start_gemini_web_chrome (or run "gemini-web-bot start-chrome") first.`
        )
      }

      const target = await resolveGeminiTab({ port, tabId, autoOpen: true })
      const cdp = new CdpSession(target.wsUrl)
      try {
        await cdp.connect()
        const state = await waitForReadyState(cdp, 10000, signal)
        if (state.needsHuman || !state.editorSelector) {
          return {
            ok: false,
            status: state.authState === 'captcha' ? 'needs_human' : 'needs_login',
            authState: state.authState,
            currentModel: state.currentModel,
            models: [],
            message:
              state.authState === 'guest'
                ? 'Gemini Web is in signed-out Guest mode. Please sign in to inspect your account models.'
                : 'Gemini chat page is not ready or not signed in.',
          }
        }
        if (state.isGenerating) {
          return {
            ok: false,
            status: 'busy',
            authState: state.authState,
            currentModel: state.currentModel,
            models: [],
            message:
              'Gemini Web is currently generating a response in this tab; wait for it to finish before opening the model menu.',
          }
        }
        const menu = await openAndReadModelOptions(cdp, signal)
        await closeOverlayMenuIfOpen(cdp)
        return {
          ok: menu.ok,
          authState: state.authState,
          url: state.url,
          currentModel: state.currentModel,
          tierMap: buildTierMap(menu.options),
          models: menu.options.map((o) => ({
            title: o.title,
            subtitle: o.subtitle,
            label: o.label,
            selected: o.selected,
            disabled: o.disabled,
          })),
        }
      } finally {
        cdp.close()
      }
    },
    { dataDir, signal }
  )
}

export async function getStatus(port = DEFAULT_CDP_PORT, dataDir = DATA_DIR) {
  let version
  try {
    version = await getCdpVersion(port)
  } catch (err) {
    return {
      ok: false,
      cdpReachable: false,
      port,
      error: `Chrome CDP is not reachable on 127.0.0.1:${port}. Call start_gemini_web_chrome (or run "gemini-web-bot start-chrome") first.`,
      detail: err.message,
    }
  }

  const safety = await readSafetyState(dataDir)
  const cooldownRemainingSec =
    safety.cooldownUntil && safety.cooldownUntil > Date.now()
      ? Math.ceil((safety.cooldownUntil - Date.now()) / 1000)
      : 0

  const tabs = await listGeminiTabs(port)
  const maxTabs = getMaxTabs()
  if (tabs.length === 0) {
    return {
      ok: true,
      cdpReachable: true,
      port,
      browser: version.Browser,
      geminiTabCount: 0,
      maxTabs,
      busyTabCount: 0,
      authState: 'no_tab',
      loggedIn: false,
      cooldownRemainingSec,
      note: 'Chrome is running on port 9222, but no gemini.google.com tab is open. Call start_gemini_web_chrome to pop open the Gemini window and sign in.',
    }
  }

  let busyTabCount = 0
  for (const t of tabs) {
    const lease = await readTabLease(t.id, { dataDir })
    if (lease) busyTabCount++
  }

  const target = tabs.find((t) => t.url.includes('gemini.google.com/app')) || tabs[0]
  const cdp = new CdpSession(target.wsUrl)
  try {
    await cdp.connect()
    const state = await cdp.eval(PAGE_INSPECT_EXPR)
    return {
      ok: true,
      cdpReachable: true,
      port,
      browser: version.Browser,
      geminiTabCount: tabs.length,
      maxTabs,
      busyTabCount,
      activeTab: { id: target.id, title: state.title, url: state.url },
      authState: state.authState,
      loggedIn: state.loggedIn,
      needsLogin: state.needsLogin,
      currentModel: state.currentModel,
      isGenerating: state.isGenerating,
      responseCount: state.responseCount,
      cooldownRemainingSec,
      editorSelector: state.editorSelector,
      responseSelector: state.responseSelector,
      ...(state.authState === 'guest'
        ? {
            note: 'Tab is currently in signed-out Guest mode ("Sign in" button is visible). Please click "Sign in" in the debug Chrome window to use your Google account quota.',
          }
        : {}),
    }
  } finally {
    cdp.close()
  }
}

export async function debugDom(port = DEFAULT_CDP_PORT, tabId = null) {
  const target = await resolveGeminiTab({ port, tabId, autoOpen: false })
  if (!target) throw new Error('No open gemini.google.com tab found.')
  const cdp = new CdpSession(target.wsUrl)
  try {
    await cdp.connect()
    const state = await cdp.eval(PAGE_INSPECT_EXPR)
    const buttons = await cdp.eval(`(() => {
      return Array.from(document.querySelectorAll('button, a[href*="ServiceLogin"]')).slice(0, 45).map((b) => ({
        tag: b.tagName,
        ariaLabel: b.getAttribute('aria-label'),
        testId: b.getAttribute('data-test-id'),
        tooltip: b.getAttribute('mattooltip'),
        cls: b.className,
        text: (b.innerText || '').trim().slice(0, 40),
        disabled: Boolean(b.disabled || b.getAttribute('aria-disabled') === 'true')
      })).filter((x) => x.ariaLabel || x.testId || x.tooltip || x.text)
    })()`)
    return { tab: { id: target.id, url: target.url }, state, sampleButtons: buttons }
  } finally {
    cdp.close()
  }
}

export async function getLastReply({ port = DEFAULT_CDP_PORT, tabId = null } = {}) {
  const target = await resolveGeminiTab({ port, tabId, autoOpen: false })
  if (!target) throw new Error('No open gemini.google.com tab found.')
  const cdp = new CdpSession(target.wsUrl)
  try {
    await cdp.connect()
    const state = await cdp.eval(PAGE_INSPECT_EXPR)
    return {
      url: state.url,
      title: state.title,
      authState: state.authState,
      currentModel: state.currentModel,
      isGenerating: state.isGenerating,
      responseCount: state.responseCount,
      reply: state.lastReply,
    }
  } finally {
    cdp.close()
  }
}

// --- Unified Submit + Poll + Sync Ask Engine (Zero Redundancy) ---

export async function submitGeminiTask({
  prompt,
  model = null,
  contextFiles = [],
  contextDirs = [],
  gitDiffCwd = null,
  gitDiffBase = null,
  gitDiffStaged = false,
  attachFiles = [],
  newChat = false,
  allowGuest = false,
  timeoutSec = 180,
  port = DEFAULT_CDP_PORT,
  tabId = null,
  dataDir = DATA_DIR,
  signal = null,
}) {
  const payload = await prepareRequestPayload({
    prompt,
    contextFiles,
    contextDirs,
    gitDiffCwd,
    gitDiffBase,
    gitDiffStaged,
    attachFiles,
    tempDir: join(dataDir, 'tmp-uploads'),
  })

  const timeoutMs = Math.max(15, Math.min(600, Number(timeoutSec) || 180)) * 1000
  const leaseTtlMs = timeoutMs + 45000
  const taskId = generateTaskId()
  let leasedTabId = null
  let keepLease = false

  try {
    try {
      await getCdpVersion(port)
    } catch {
      throw new Error(
        `Chrome CDP is not running on 127.0.0.1:${port}. Call start_gemini_web_chrome (or run "gemini-web-bot start-chrome") and sign in to https://gemini.google.com/app first.`
      )
    }

    // 1. Claim an idle tab slot from the pool (up to GEMINI_MAX_TABS, default 2)
    const slot = await acquirePooledTabSlot({
      port,
      tabId,
      taskId,
      leaseTtlMs,
      dataDir,
      signal,
    })
    leasedTabId = slot.target.id

    // 2. Acquire short-lived global send.lock (~3-6s) for anti-ban pacing & clean dispatch
    return await withSendLock(
      async () => {
        const safety = await readSafetyState(dataDir)
        const now = Date.now()
        if (safety.cooldownUntil && safety.cooldownUntil > now) {
          const retryAfterSec = Math.ceil((safety.cooldownUntil - now) / 1000)
          return {
            ok: false,
            status: safety.cooldownReason || 'cooldown',
            retryAfterSec,
            message: `Safety circuit breaker active (${safety.cooldownReason || 'cooldown'}): waiting ${retryAfterSec}s before sending automated requests to protect your Google account.`,
          }
        }

        if (safety.lastRequestAt && now - safety.lastRequestAt < MIN_REQUEST_INTERVAL_MS) {
          await sleep(MIN_REQUEST_INTERVAL_MS - (now - safety.lastRequestAt), signal)
        }

        const cdp = new CdpSession(slot.target.wsUrl)
        try {
          await cdp.connect()

          let state =
            newChat && !slot.freshlyCreated
              ? await openFreshChatInTab(cdp, signal)
              : await waitForReadyState(cdp, 15000, signal)

          if (state.authState === 'captcha') {
            await updateSafetyState(
              {
                cooldownUntil: Date.now() + CAPTCHA_COOLDOWN_MS,
                cooldownReason: 'captcha',
              },
              dataDir
            )
            await activateTab(slot.target.id, port).catch(() => {})
            return {
              ok: false,
              status: 'needs_human',
              authState: 'captcha',
              url: state.url,
              message:
                'Google displayed a CAPTCHA / verification prompt in the debug Chrome window. Ask the user (via hand_to_user) to solve it manually before retrying.',
            }
          }

          if (state.authState === 'auth_wall' || (state.authState === 'guest' && !allowGuest)) {
            await activateTab(slot.target.id, port).catch(() => {})
            return {
              ok: false,
              status: 'needs_login',
              authState: state.authState,
              url: state.url,
              message:
                state.authState === 'guest'
                  ? 'Gemini Web is currently in signed-out Guest mode ("Sign in" button is visible), so your Google account quota is not active. Ask the user (via hand_to_user) to click "Sign in" in the debug Chrome window on port 9222, then retry.'
                  : 'Gemini Web is not signed in. Ask the user (via hand_to_user) to sign in manually in the debug Chrome window on port 9222, then retry.',
            }
          }

          if (!state.editorSelector) {
            return {
              ok: false,
              status: 'editor_not_found',
              authState: state.authState,
              url: state.url,
              message: 'Gemini input editor was not found on the page. Run "gemini-web-bot debug-dom" to inspect.',
            }
          }

          if (state.isGenerating) {
            return {
              ok: false,
              status: 'busy',
              url: state.url,
              message:
                'Gemini Web is currently generating a response in this tab. Wait for it to finish or pass new_chat=true.',
            }
          }

          // 3. Optional model/tier switch
          let activeModel = state.currentModel
          if (model && String(model).trim()) {
            const sw = await selectModelInTab(cdp, String(model).trim(), state.currentModel, signal)
            if (!sw.ok) return { ok: false, ...sw, url: state.url }
            activeModel = sw.selectedModel || activeModel
            if (sw.switched) {
              await sleep(250, signal)
              state = await cdp.eval(PAGE_INSPECT_EXPR)
              activeModel = state.currentModel || activeModel
            }
          }

          const baselineCount = state.responseCount
          const baselineLastReply = state.lastReply

          // 4. Upload native attachments (images, PDFs, or auto-bundled >30 KiB context .md)
          const uploadRes = await uploadAttachmentsToTab(
            cdp,
            { mediaFiles: payload.mediaFiles, docFiles: payload.docFiles },
            signal
          )
          if (!uploadRes.ok) {
            return { ok: false, ...uploadRes, url: state.url }
          }

          // 5. Focus editor, clear draft text, type prompt, and click Send
          const focusRes = await cdp.eval(
            `(() => {
              const selectors = [
                'rich-textarea .ql-editor[contenteditable="true"]',
                'div.ql-editor[contenteditable="true"]',
                'rich-textarea [contenteditable="true"]',
                'div[role="textbox"][contenteditable="true"]',
                '[role="textbox"][contenteditable="true"]',
                'textarea[placeholder]'
              ];
              for (const sel of selectors) {
                const el = document.querySelector(sel);
                if (!el) continue;
                const r = el.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                el.focus();
                if (el.tagName === 'TEXTAREA') {
                  el.value = '';
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                } else {
                  const range = document.createRange();
                  range.selectNodeContents(el);
                  const selObj = window.getSelection();
                  selObj.removeAllRanges();
                  selObj.addRange(range);
                  document.execCommand('delete', false);
                }
                return { ok: true, selector: sel };
              }
              return { ok: false };
            })()`,
            { userGesture: true }
          )

          if (!focusRes?.ok) {
            throw new Error('Could not focus Gemini input box. Run "gemini-web-bot debug-dom" to inspect selectors.')
          }

          await sleep(160, signal)
          await cdp.send('Input.insertText', { text: payload.promptText }, 30000)

          const jitterMs = 350 + Math.floor(Math.random() * 300)
          await sleep(jitterMs, signal)

          let clicked = { clicked: false }
          const sendWaitDeadline = Date.now() + 2500
          while (Date.now() < sendWaitDeadline) {
            clicked = await cdp.eval(
              `(() => {
                const selectors = [
                  'button[data-test-id="send-button"]',
                  'button.send-button',
                  'button[aria-label="Send message"]',
                  'button[aria-label="Send"]',
                  'button[aria-label*="傳送"]',
                  'button[aria-label*="发送"]',
                  'button[aria-label*="Send" i]',
                  'button[mattooltip*="傳送"]',
                  'button[mattooltip*="发送"]',
                  'button[mattooltip*="Send" i]'
                ];
                for (const sel of selectors) {
                  for (const el of document.querySelectorAll(sel)) {
                    const r = el.getBoundingClientRect();
                    const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
                    if (r.width > 0 && r.height > 0 && !disabled) {
                      el.click();
                      return { clicked: true, selector: sel };
                    }
                  }
                }
                return { clicked: false };
              })()`,
              { userGesture: true }
            )
            if (clicked?.clicked) break
            await sleep(200, signal)
          }

          if (!clicked?.clicked) {
            await cdp.send('Input.dispatchKeyEvent', {
              type: 'keyDown',
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
            })
            await cdp.send('Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
            })
          }

          const submittedAt = Date.now()
          await updateSafetyState({ lastRequestAt: submittedAt }, dataDir)

          const taskRecord = {
            taskId,
            status: 'running',
            port,
            tabId: slot.target.id,
            url: state.url,
            model: activeModel || null,
            baselineCount,
            baselineLastReply,
            packedAsAttachment: payload.packedAsAttachment,
            attachedCount: payload.mediaFiles.length + payload.docFiles.length,
            createdAt: submittedAt,
            deadlineAt: submittedAt + timeoutMs,
            timeoutSec: Math.round(timeoutMs / 1000),
          }
          await saveTaskRecord(taskRecord, dataDir)
          keepLease = true

          return {
            ok: true,
            status: 'submitted',
            taskId,
            tabId: slot.target.id,
            model: activeModel || null,
            url: state.url,
            packedAsAttachment: payload.packedAsAttachment,
            contextBytes: payload.contextBytes,
            attachedCount: taskRecord.attachedCount,
          }
        } finally {
          cdp.close()
        }
      },
      { dataDir, signal }
    )
  } finally {
    // Always delete temporary auto-bundled .md context files right after upload/dispatch
    for (const f of payload.cleanupFiles) {
      await unlink(f).catch(() => {})
    }
    if (!keepLease && leasedTabId) {
      await releaseTabLease(leasedTabId, { taskId, dataDir })
    }
  }
}

export async function pollGeminiTask({
  taskId,
  waitSec = 0,
  port = null,
  dataDir = DATA_DIR,
  signal = null,
}) {
  if (!taskId || !String(taskId).trim()) {
    throw new Error('task_id is required.')
  }

  const task = await getTaskRecord(String(taskId).trim(), dataDir)
  if (!task) {
    return {
      ok: false,
      status: 'task_not_found',
      taskId,
      message: `Task "${taskId}" was not found in local task registry.`,
    }
  }

  // Return cached terminal states immediately
  if (task.status === 'done' || task.status === 'rate_limited') {
    return {
      ok: true,
      status: task.status,
      taskId: task.taskId,
      tabId: task.tabId,
      model: task.model || null,
      url: task.url,
      title: task.title || '',
      elapsedSec: task.elapsedSec || 0,
      packedAsAttachment: Boolean(task.packedAsAttachment),
      attachedCount: task.attachedCount || 0,
      reply: task.reply || '',
    }
  }
  if (task.status !== 'running') {
    return {
      ok: false,
      status: task.status,
      taskId: task.taskId,
      tabId: task.tabId,
      url: task.url,
      partialReply: task.partialReply || '',
      message: task.message || `Task ended with status "${task.status}".`,
    }
  }

  const targetPort = port || task.port || DEFAULT_CDP_PORT
  const tabs = await listGeminiTabs(targetPort)
  const target = tabs.find((t) => t.id === task.tabId)
  if (!target) {
    await releaseTabLease(task.tabId, { taskId: task.taskId, dataDir })
    const errRes = {
      status: 'tab_closed',
      message: `Gemini tab ${task.tabId} for task ${task.taskId} was closed before completion.`,
    }
    await updateTaskRecord(task.taskId, errRes, dataDir)
    return { ok: false, taskId: task.taskId, tabId: task.tabId, ...errRes }
  }

  const maxWaitMs = Math.max(0, Math.min(600, Number(waitSec) || 0)) * 1000
  const pollWindowEnd = Math.min(Date.now() + maxWaitMs, task.deadlineAt || Date.now() + 180000)

  const cdp = new CdpSession(target.wsUrl)
  try {
    await cdp.connect()

    let sawActivity = Boolean(task.sawActivity)
    let lastSeenText = task.lastSeenText || ''
    let stableSince = task.stableSince || 0
    let firstPass = true

    while (true) {
      if (!firstPass) {
        await sleep(550, signal)
      }
      firstPass = false

      const cur = await cdp.eval(PAGE_INSPECT_EXPR)
      const now = Date.now()
      const elapsedSec = Number(((now - task.createdAt) / 1000).toFixed(1))

      if (cur.authState === 'captcha' || cur.authState === 'auth_wall') {
        if (cur.authState === 'captcha') {
          await updateSafetyState(
            {
              cooldownUntil: now + CAPTCHA_COOLDOWN_MS,
              cooldownReason: 'captcha',
            },
            dataDir
          )
        }
        await releaseTabLease(task.tabId, { taskId: task.taskId, dataDir })
        const status = cur.authState === 'captcha' ? 'needs_human' : 'needs_login'
        const message = 'Session redirected to login or CAPTCHA verification during generation.'
        await updateTaskRecord(task.taskId, { status, url: cur.url, message }, dataDir)
        return {
          ok: false,
          status,
          taskId: task.taskId,
          tabId: task.tabId,
          authState: cur.authState,
          url: cur.url,
          message,
        }
      }

      const hasNewResponse =
        cur.responseCount > task.baselineCount ||
        (cur.lastReply.length > 0 && cur.lastReply !== task.baselineLastReply)

      if (cur.isGenerating || hasNewResponse) {
        sawActivity = true
      }

      if (sawActivity && hasNewResponse) {
        const text = cur.lastReply || ''
        if (cur.isGenerating) {
          lastSeenText = text
          stableSince = 0
        } else if (text.length > 0) {
          // If waitSec === 0 (instant poll) and footer actions are already rendered with stop button gone,
          // verify once over a brief 400ms check so single-shot poll doesn't require two manual calls.
          if (maxWaitMs === 0 && cur.lastHasFooterActions && !stableSince) {
            await sleep(400, signal)
            const recheck = await cdp.eval(PAGE_INSPECT_EXPR)
            if (!recheck.isGenerating && recheck.lastReply === text) {
              stableSince = now - 1200
              lastSeenText = text
            }
          }

          if (text === lastSeenText) {
            if (!stableSince) stableSince = now
            // Reduced from 1600ms -> 1000ms when Gemini's footer action bar (Copy/Thumb) is already rendered
            const requiredStableMs = cur.lastHasFooterActions ? 1000 : 2200
            if (now - stableSince >= requiredStableMs) {
              if (cur.rateLimited) {
                await updateSafetyState(
                  {
                    cooldownUntil: now + RATE_LIMIT_COOLDOWN_MS,
                    cooldownReason: 'rate_limited',
                  },
                  dataDir
                )
              }
              await releaseTabLease(task.tabId, { taskId: task.taskId, dataDir })
              const finalStatus = cur.rateLimited ? 'rate_limited' : 'done'
              const finalModel = cur.currentModel || task.model || null
              await updateTaskRecord(
                task.taskId,
                {
                  status: finalStatus,
                  model: finalModel,
                  url: cur.url,
                  title: cur.title,
                  elapsedSec,
                  reply: text,
                },
                dataDir
              )
              return {
                ok: true,
                status: finalStatus,
                taskId: task.taskId,
                tabId: task.tabId,
                model: finalModel,
                url: cur.url,
                title: cur.title,
                elapsedSec,
                packedAsAttachment: Boolean(task.packedAsAttachment),
                attachedCount: task.attachedCount || 0,
                reply: text,
              }
            }
          } else {
            lastSeenText = text
            stableSince = now
          }
        }
      }

      // Detect stuck send (no generation activity within 18s of submission)
      if (!sawActivity && now - task.createdAt > 18000) {
        await releaseTabLease(task.tabId, { taskId: task.taskId, dataDir })
        const message =
          'Prompt was typed, but no Gemini response started within 18s. Check the debug Chrome window or run "gemini-web-bot debug-dom".'
        await updateTaskRecord(
          task.taskId,
          { status: 'send_not_detected', url: cur.url, message },
          dataDir
        )
        return {
          ok: false,
          status: 'send_not_detected',
          taskId: task.taskId,
          tabId: task.tabId,
          url: cur.url,
          message,
        }
      }

      // Check overall task deadline
      if (task.deadlineAt && now >= task.deadlineAt) {
        await releaseTabLease(task.tabId, { taskId: task.taskId, dataDir })
        const partialReply = cur.lastReply || lastSeenText || ''
        const message = `Timed out after ${task.timeoutSec || 180}s while waiting for Gemini. Call get_gemini_web_last_reply (with tab_id="${task.tabId}") shortly to fetch the completed answer.`
        await updateTaskRecord(
          task.taskId,
          { status: 'timeout', url: cur.url, elapsedSec, partialReply, message },
          dataDir
        )
        return {
          ok: false,
          status: 'timeout',
          taskId: task.taskId,
          tabId: task.tabId,
          url: cur.url,
          elapsedSec,
          partialReply,
          message,
        }
      }

      // Check caller's poll window (`waitSec` expired while task is still actively generating)
      if (now >= pollWindowEnd) {
        await updateTaskRecord(
          task.taskId,
          { sawActivity, lastSeenText, stableSince, url: cur.url },
          dataDir
        )
        const liveText = cur.lastReply || lastSeenText || ''
        return {
          ok: true,
          status: 'running',
          taskId: task.taskId,
          tabId: task.tabId,
          model: cur.currentModel || task.model || null,
          url: cur.url,
          elapsedSec,
          isGenerating: cur.isGenerating,
          partialChars: liveText.length,
          partialPreview: liveText.slice(-300),
        }
      }
    }
  } finally {
    cdp.close()
  }
}

// Synchronous convenience wrapper — 100% composed from submitGeminiTask + pollGeminiTask (zero duplicated logic)
export async function askGemini(options = {}) {
  const timeoutSec = Math.max(15, Math.min(600, Number(options.timeoutSec) || 180))
  const dataDir = options.dataDir || DATA_DIR
  const sub = await submitGeminiTask({ ...options, timeoutSec, dataDir })
  if (!sub.ok) return sub

  try {
    return await pollGeminiTask({
      taskId: sub.taskId,
      waitSec: timeoutSec,
      port: options.port || DEFAULT_CDP_PORT,
      dataDir,
      signal: options.signal || null,
    })
  } catch (err) {
    // Release tab lease cleanly on AbortSignal cancellation
    await releaseTabLease(sub.tabId, { taskId: sub.taskId, dataDir })
    await updateTaskRecord(
      sub.taskId,
      { status: 'cancelled', message: String(err?.message || err) },
      dataDir
    ).catch(() => {})
    throw err
  }
}
