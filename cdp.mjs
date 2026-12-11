// Minimal zero-dependency Chrome DevTools Protocol (CDP) client for Node 22+
// Uses built-in fetch and WebSocket; strictly loopback-only (127.0.0.1).

export const DEFAULT_CDP_PORT = Number(process.env.GEMINI_CDP_PORT || 9222)
export const CDP_HOST = '127.0.0.1'

export function cdpBaseUrl(port = DEFAULT_CDP_PORT) {
  return `http://${CDP_HOST}:${port}`
}

export async function getCdpVersion(port = DEFAULT_CDP_PORT) {
  const res = await fetch(`${cdpBaseUrl(port)}/json/version`, {
    signal: AbortSignal.timeout(3000),
  })
  if (!res.ok) throw new Error(`CDP /json/version HTTP ${res.status}`)
  return res.json()
}

export async function listTargets(port = DEFAULT_CDP_PORT) {
  const res = await fetch(`${cdpBaseUrl(port)}/json/list`, {
    signal: AbortSignal.timeout(3000),
  })
  if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`)
  const list = await res.json()
  return Array.isArray(list) ? list : []
}

export async function createTab(url, port = DEFAULT_CDP_PORT) {
  const endpoint = `${cdpBaseUrl(port)}/json/new?${encodeURIComponent(url)}`
  // Chrome >= 115 requires PUT for /json/new; fall back to GET, then browser-level Target.createTarget
  // (needed on macOS when the Chrome process is alive in the Dock with zero open windows).
  let res = await fetch(endpoint, { method: 'PUT', signal: AbortSignal.timeout(5000) }).catch(() => null)
  if (res && res.status === 405) {
    res = await fetch(endpoint, { method: 'GET', signal: AbortSignal.timeout(5000) }).catch(() => null)
  }
  if (res && res.ok) {
    return res.json()
  }

  // Fallback via browser-level WebSocket Target.createTarget
  const version = await getCdpVersion(port)
  if (!version?.webSocketDebuggerUrl) {
    throw new Error(`CDP /json/new failed (${res?.status || 'network error'}) and no browser WebSocket URL found`)
  }
  const browserCdp = new CdpSession(version.webSocketDebuggerUrl)
  try {
    await browserCdp.connect(5000)
    const { targetId } = await browserCdp.send('Target.createTarget', { url })
    const targets = await listTargets(port)
    const created = targets.find((t) => t.id === targetId)
    if (created) return created
    return {
      id: targetId,
      type: 'page',
      title: '',
      url,
      webSocketDebuggerUrl: `ws://${CDP_HOST}:${port}/devtools/page/${targetId}`,
    }
  } finally {
    browserCdp.close()
  }
}

export async function activateTab(targetId, port = DEFAULT_CDP_PORT) {
  const res = await fetch(`${cdpBaseUrl(port)}/json/activate/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(3000),
  })
  return res.ok
}

export async function closeTab(targetId, port = DEFAULT_CDP_PORT) {
  const res = await fetch(`${cdpBaseUrl(port)}/json/close/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(3000),
  })
  return res.ok
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
  }

  async connect(timeoutMs = 8000) {
    if (!this.wsUrl) throw new Error('Missing webSocketDebuggerUrl for target')
    return new Promise((resolve, reject) => {
      let settled = false
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { ws.close() } catch {}
        reject(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      ws.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(this)
      })

      ws.addEventListener('error', (ev) => {
        clearTimeout(timer)
        const err = new Error(`CDP WebSocket error: ${ev?.message || 'connection failed'}`)
        this._rejectAll(err)
        if (!settled) {
          settled = true
          reject(err)
        }
      })

      ws.addEventListener('close', () => {
        clearTimeout(timer)
        const err = new Error('CDP WebSocket closed')
        this._rejectAll(err)
        if (!settled) {
          settled = true
          reject(err)
        }
      })

      ws.addEventListener('message', (ev) => {
        let msg
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
        } catch {
          return
        }
        if (msg.id && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          clearTimeout(entry.timer)
          if (msg.error) {
            entry.reject(
              new Error(`CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`)
            )
          } else {
            entry.resolve(msg.result || {})
          }
        }
      })
    })
  }

  _rejectAll(err) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP WebSocket is not open'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  async eval(expression, { awaitPromise = true, timeoutMs = 15000, userGesture = false } = {}) {
    // Note: Runtime.evaluate works directly without Runtime.enable / Page.enable,
    // avoiding persistent inspector domain hooks.
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture,
      },
      timeoutMs
    )
    if (res.exceptionDetails) {
      const text =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Runtime evaluation exception'
      throw new Error(`Page eval error: ${text}`)
    }
    return res.result?.value
  }

  async setFileInputFiles(selector, files, timeoutMs = 15000) {
    const evalRes = await this.send(
      'Runtime.evaluate',
      {
        expression: `document.querySelector(${JSON.stringify(selector)})`,
        returnByValue: false,
      },
      timeoutMs
    )
    const objectId = evalRes?.result?.objectId
    if (!objectId) return { ok: false, reason: 'input_not_found' }
    try {
      await this.send('DOM.setFileInputFiles', { objectId, files }, timeoutMs)
      return { ok: true }
    } finally {
      await this.send('Runtime.releaseObject', { objectId }, 3000).catch(() => {})
    }
  }

  close() {
    this._rejectAll(new Error('CDP session closed'))
    if (this.ws) {
      try { this.ws.close() } catch {}
      this.ws = null
    }
  }
}
