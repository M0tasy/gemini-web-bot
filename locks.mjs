// Two-level concurrency locks, tab-slot leases, safety state, and async task store (v0.5.0).
// - Level 1: short-lived global `send.lock` (~3-6s) enforcing 4s anti-ban pacing & atomic tab claim
// - Level 2: per-tab `tabs/tab-<id>.lock` lease held while Gemini streams in parallel (up to GEMINI_MAX_TABS)

import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_DATA_DIR =
  process.env.GEMINI_BOT_DATA_DIR || join(homedir(), '.local', 'share', 'gemini-web-bot')

export function getMaxTabs() {
  const raw = Number(process.env.GEMINI_MAX_TABS || 2)
  if (!Number.isFinite(raw)) return 2
  // Hard-capped at 3 concurrent tabs to protect Google account from rate/abuse flags
  return Math.max(1, Math.min(3, Math.floor(raw)))
}

export const MIN_REQUEST_INTERVAL_MS = 4000
export const RATE_LIMIT_COOLDOWN_MS = 120 * 1000
export const CAPTCHA_COOLDOWN_MS = 60 * 1000
const MAX_STORED_TASKS = 50

export function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.reject(new Error('Request cancelled'))
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      rejectPromise(new Error('Request cancelled'))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function sanitizeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_')
}

async function acquireMutexFile(
  lockPath,
  { ttlMs = 90000, waitTimeoutMs = 120000, checkPid = true, meta = {}, signal = null } = {}
) {
  const deadline = Date.now() + waitTimeoutMs
  while (true) {
    if (signal?.aborted) throw new Error('Request cancelled')
    const now = Date.now()
    try {
      const fh = await open(lockPath, 'wx', 0o600)
      const payload = {
        pid: process.pid,
        startedAt: now,
        expiresAt: now + ttlMs,
        ...meta,
      }
      await fh.writeFile(JSON.stringify(payload), 'utf8')
      await fh.close()
      let released = false
      return {
        payload,
        async release() {
          if (released) return
          released = true
          await unlink(lockPath).catch(() => {})
        },
      }
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      try {
        const raw = await readFile(lockPath, 'utf8')
        const parsed = JSON.parse(raw)
        const expired = parsed?.expiresAt ? Date.now() > parsed.expiresAt : false
        const deadPid = checkPid && parsed?.pid ? !isPidAlive(parsed.pid) : false
        if (expired || deadPid) {
          await unlink(lockPath).catch(() => {})
          continue
        }
      } catch {
        const st = await stat(lockPath).catch(() => null)
        if (!st || Date.now() - st.mtimeMs > ttlMs) {
          await unlink(lockPath).catch(() => {})
          continue
        }
      }

      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for lock: ${lockPath}`)
      }
      await sleep(250, signal)
    }
  }
}

export async function withSendLock(
  fn,
  { dataDir = DEFAULT_DATA_DIR, waitTimeoutMs = 120000, signal = null } = {}
) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const lock = await acquireMutexFile(join(dataDir, 'send.lock'), {
    ttlMs: 90000,
    waitTimeoutMs,
    checkPid: true,
    signal,
  })
  try {
    return await fn()
  } finally {
    await lock.release()
  }
}

function tabLockPath(tabId, dataDir = DEFAULT_DATA_DIR) {
  return join(dataDir, 'tabs', `tab-${sanitizeId(tabId)}.lock`)
}

export async function readTabLease(tabId, { dataDir = DEFAULT_DATA_DIR } = {}) {
  const p = tabLockPath(tabId, dataDir)
  try {
    const raw = await readFile(p, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed?.expiresAt && Date.now() > parsed.expiresAt) {
      await unlink(p).catch(() => {})
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export async function tryAcquireTabLease(
  tabId,
  { taskId, ttlMs = 10 * 60 * 1000, dataDir = DEFAULT_DATA_DIR } = {}
) {
  const tabsDir = join(dataDir, 'tabs')
  await mkdir(tabsDir, { recursive: true, mode: 0o700 })
  const p = tabLockPath(tabId, dataDir)

  // Reclaim expired lease if present
  await readTabLease(tabId, { dataDir })

  const now = Date.now()
  const payload = {
    tabId,
    taskId,
    pid: process.pid,
    startedAt: now,
    expiresAt: now + ttlMs,
  }
  try {
    const fh = await open(p, 'wx', 0o600)
    await fh.writeFile(JSON.stringify(payload), 'utf8')
    await fh.close()
    return { acquired: true, lease: payload }
  } catch (err) {
    if (err?.code === 'EEXIST') return { acquired: false, lease: null }
    throw err
  }
}

export async function releaseTabLease(
  tabId,
  { taskId = null, dataDir = DEFAULT_DATA_DIR } = {}
) {
  if (!tabId) return
  const p = tabLockPath(tabId, dataDir)
  if (taskId) {
    try {
      const raw = await readFile(p, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed?.taskId && parsed.taskId !== taskId) {
        return // Belongs to a newer task on this tab; do not unlink
      }
    } catch {
      return
    }
  }
  await unlink(p).catch(() => {})
}

async function withStateLock(fn, dataDir = DEFAULT_DATA_DIR) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const lock = await acquireMutexFile(join(dataDir, 'state.lock'), {
    ttlMs: 10000,
    waitTimeoutMs: 10000,
    checkPid: true,
  })
  try {
    return await fn()
  } finally {
    await lock.release()
  }
}

async function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  await writeFile(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 })
  await rename(tmpPath, filePath)
}

export async function readSafetyState(dataDir = DEFAULT_DATA_DIR) {
  try {
    const raw = await readFile(join(dataDir, 'safety-state.json'), 'utf8')
    return JSON.parse(raw) || {}
  } catch {
    return {}
  }
}

export async function updateSafetyState(patchOrFn, dataDir = DEFAULT_DATA_DIR) {
  return withStateLock(async () => {
    const filePath = join(dataDir, 'safety-state.json')
    const cur = await readSafetyState(dataDir)
    const next =
      typeof patchOrFn === 'function' ? patchOrFn(cur) : { ...cur, ...patchOrFn }
    await writeJsonAtomic(filePath, next)
    return next
  }, dataDir)
}

export function generateTaskId() {
  return `gwb_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
}

async function readTasksMap(dataDir = DEFAULT_DATA_DIR) {
  try {
    const raw = await readFile(join(dataDir, 'tasks.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export async function saveTaskRecord(task, dataDir = DEFAULT_DATA_DIR) {
  return withStateLock(async () => {
    const filePath = join(dataDir, 'tasks.json')
    const map = await readTasksMap(dataDir)
    map[task.taskId] = task

    // Prune oldest completed/expired entries beyond MAX_STORED_TASKS
    const keys = Object.keys(map)
    if (keys.length > MAX_STORED_TASKS) {
      keys
        .sort((a, b) => (map[a]?.createdAt || 0) - (map[b]?.createdAt || 0))
        .slice(0, keys.length - MAX_STORED_TASKS)
        .forEach((k) => delete map[k])
    }

    await writeJsonAtomic(filePath, map)
    return task
  }, dataDir)
}

export async function getTaskRecord(taskId, dataDir = DEFAULT_DATA_DIR) {
  const map = await readTasksMap(dataDir)
  return map[taskId] || null
}

export async function updateTaskRecord(taskId, patch, dataDir = DEFAULT_DATA_DIR) {
  return withStateLock(async () => {
    const filePath = join(dataDir, 'tasks.json')
    const map = await readTasksMap(dataDir)
    if (!map[taskId]) return null
    map[taskId] = { ...map[taskId], ...patch, updatedAt: Date.now() }
    await writeJsonAtomic(filePath, map)
    return map[taskId]
  }, dataDir)
}
