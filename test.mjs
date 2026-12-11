import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildPromptWithContext, isSensitiveFilePath } from './gemini-web.mjs'
import { TOOLS, createMcpHandler } from './mcp-server.mjs'

test('isSensitiveFilePath blocks secrets, keys, .env, and credentials', () => {
  assert.equal(isSensitiveFilePath('/Users/alice/proj/.env'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/proj/.env.production'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/.ssh/id_ed25519'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/.gemini/oauth_creds.json'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/.mirasim/setting.json'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/cert.pem'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/server.key'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/proj/src/index.ts'), false)
  assert.equal(isSensitiveFilePath('/Users/alice/proj/README.md'), false)
})

test('buildPromptWithContext inlines text files and rejects sensitive or binary files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gwb-test-'))
  try {
    const codeFile = join(dir, 'sample.ts')
    const envFile = join(dir, '.env')
    const binFile = join(dir, 'blob.bin')
    await writeFile(codeFile, 'export const x = 42;\r\n', 'utf8')
    await writeFile(envFile, 'SECRET=123', 'utf8')
    await writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))

    const combined = await buildPromptWithContext('Review this', [codeFile])
    assert.match(combined, /=== File: sample\.ts/)
    assert.match(combined, /export const x = 42;/)
    assert.match(combined, /=== Request ===\nReview this/)
    assert.equal(combined.includes('\r\n'), false)

    await assert.rejects(() => buildPromptWithContext('Leak', [envFile]), /Blocked sensitive file/)
    await assert.rejects(() => buildPromptWithContext('Bin', [binFile]), /Binary file/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP handler supports initialize, tools/list, JSON-RPC batch, and notifications/cancelled', async () => {
  let receivedSignal = null
  const handle = createMcpHandler({
    getStatus: async () => ({ ok: true, cdpReachable: true, authState: 'signed_in', loggedIn: true }),
    askGemini: async ({ prompt, signal }) => {
      receivedSignal = signal
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 5000)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t)
            reject(new Error('Request cancelled'))
          },
          { once: true }
        )
      })
      return { ok: true, status: 'done', elapsedSec: 0.1, url: 'https://gemini.google.com/app', reply: prompt }
    },
  })

  const initRes = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  })
  assert.equal(initRes.result.serverInfo.name, 'gemini-web-bot')

  // Batch request support (used by Mira's gemini-schema.cjs wrapper)
  const batchRes = await handle([
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_web_status', arguments: {} } },
  ])
  assert.equal(Array.isArray(batchRes), true)
  assert.equal(batchRes.length, 2)
  assert.equal(batchRes[0].result.tools.length, TOOLS.length)
  assert.match(batchRes[1].result.content[0].text, /"authState": "signed_in"/)

  // In-flight cancellation via notifications/cancelled
  const callPromise = handle({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'ask_gemini_web', arguments: { prompt: 'Long task' } },
  })
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(receivedSignal)
  await handle({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 99 },
  })
  const cancelledRes = await callPromise
  assert.equal(cancelledRes.result.isError, true)
  assert.match(cancelledRes.result.content[0].text, /cancelled/i)
})
