import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildPromptWithContext,
  buildTierMap,
  isSensitiveFilePath,
  matchModelOption,
  matchesCurrentModelLabel,
} from './gemini-web.mjs'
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

test('matchesCurrentModelLabel and matchModelOption match English, CJK, disabled, and reject ambiguous/variant false positives', () => {
  assert.equal(matchesCurrentModelLabel('Neon', 'Neon'), true)
  assert.equal(matchesCurrentModelLabel('4 neon', 'Neon'), true)
  assert.equal(matchesCurrentModelLabel('Gemini 4 Neon', 'Neon'), true)
  assert.equal(matchesCurrentModelLabel('auto', '自動'), true)
  assert.equal(matchesCurrentModelLabel('Carbon', 'Neon'), false)
  // Must NOT falsely shortcut when trailing variant or version differs
  assert.equal(matchesCurrentModelLabel('4 Neon Thinking', 'Neon'), false)
  assert.equal(matchesCurrentModelLabel('2.5 Flash Thinking', '2.5 Flash'), false)
  assert.equal(matchesCurrentModelLabel('2.5 Pro', 'Pro'), false)
  assert.equal(matchesCurrentModelLabel('3.1 Pro', 'Pro'), false)

  const options = [
    { index: 0, testId: 'opt-auto', title: '自動', subtitle: '根據需求調整回覆', label: '自動 (根據需求調整回覆)', selected: false, disabled: false },
    { index: 1, testId: 'opt-h', title: '全天候貼心協助', subtitle: '4 Hydrogen', label: '全天候貼心協助 (4 Hydrogen)', selected: false, disabled: false },
    { index: 2, testId: 'opt-n', title: '深入分析', subtitle: '4 Neon', label: '深入分析 (4 Neon)', selected: true, disabled: false },
    { index: 3, testId: 'opt-c', title: '程式編寫與複雜任務', subtitle: '4 Carbon', label: '程式編寫與複雜任務 (4 Carbon)', selected: false, disabled: false },
    { index: 4, testId: 'opt-x', title: 'Deep Think', subtitle: '4 Ultra', label: 'Deep Think (4 Ultra)', selected: false, disabled: true },
  ]

  assert.equal(matchModelOption('carbon', options).matched?.testId, 'opt-c')
  assert.equal(matchModelOption('4 Carbon', options).matched?.testId, 'opt-c')
  assert.equal(matchModelOption('Hydrogen', options).matched?.testId, 'opt-h')
  assert.equal(matchModelOption('auto', options).matched?.testId, 'opt-auto')
  assert.equal(matchModelOption('深入分析', options).matched?.testId, 'opt-n')
  assert.equal(matchModelOption('Ultra', options).disabled, true)
  assert.equal(matchModelOption('nonexistent-model', options).matched, null)

  // Ambiguous bare query ("4") matches Hydrogen, Neon, Carbon, Ultra -> must flag ambiguous instead of picking Hydrogen
  const amb = matchModelOption('4', options)
  assert.equal(amb.matched, null)
  assert.equal(amb.ambiguous, true)
  assert.equal(amb.candidates.length, 4)
})

test('Semantic tier aliases (@coding, @deep, @fast, @auto) survive Google model renames (e.g. Hydrogen -> Krypton) and EN/CJK menus', () => {
  // Simulate Google retiring Hydrogen/Neon/Carbon and launching Krypton/Argon/Silicon
  const renamedMenu = [
    { index: 0, testId: 'opt-auto', title: '自動', subtitle: '根據需求調整回覆', label: '自動 (根據需求調整回覆)', selected: false, disabled: false },
    { index: 1, testId: 'opt-k', title: '全天候貼心協助', subtitle: '4 Krypton', label: '全天候貼心協助 (4 Krypton)', selected: false, disabled: false },
    { index: 2, testId: 'opt-a', title: '深入分析', subtitle: '4 Argon', label: '深入分析 (4 Argon)', selected: true, disabled: false },
    { index: 3, testId: 'opt-s', title: '程式編寫與複雜任務', subtitle: '4 Silicon', label: '程式編寫與複雜任務 (4 Silicon)', selected: false, disabled: false },
  ]

  assert.equal(matchModelOption('@auto', renamedMenu).matched?.testId, 'opt-auto')
  assert.equal(matchModelOption('@fast', renamedMenu).matched?.testId, 'opt-k')
  assert.equal(matchModelOption('@deep', renamedMenu).matched?.testId, 'opt-a')
  assert.equal(matchModelOption('@coding', renamedMenu).matched?.testId, 'opt-s')
  // Implicit fallback without '@' when no literal model has that name
  assert.equal(matchModelOption('coding', renamedMenu).matched?.testId, 'opt-s')
  assert.equal(matchModelOption('fast', renamedMenu).matched?.testId, 'opt-k')
  assert.equal(matchModelOption('deep', renamedMenu).matched?.testId, 'opt-a')

  const tierMap = buildTierMap(renamedMenu)
  assert.deepEqual(tierMap, {
    '@auto': '自動 (根據需求調整回覆)',
    '@fast': '全天候貼心協助 (4 Krypton)',
    '@deep': '深入分析 (4 Argon)',
    '@coding': '程式編寫與複雜任務 (4 Silicon)',
  })

  // Also test English public 2-tier menu (2.5 Flash + 2.5 Pro)
  const enMenu = [
    { index: 0, testId: 'en-f', title: 'Fast all-around help', subtitle: '2.5 Flash', label: 'Fast all-around help (2.5 Flash)', selected: true, disabled: false },
    { index: 1, testId: 'en-p', title: 'Reasoning, math & code', subtitle: '2.5 Pro', label: 'Reasoning, math & code (2.5 Pro)', selected: false, disabled: false },
  ]
  assert.equal(matchModelOption('@fast', enMenu).matched?.testId, 'en-f')
  assert.equal(matchModelOption('@deep', enMenu).matched?.testId, 'en-p')
  assert.equal(matchModelOption('@coding', enMenu).matched?.testId, 'en-p')
})

test('MCP handler supports initialize, tools/list, list_gemini_web_models, model arg, batch, and cancellation', async () => {
  let receivedSignal = null
  let receivedModel = null
  const handle = createMcpHandler({
    getStatus: async () => ({
      ok: true,
      cdpReachable: true,
      authState: 'signed_in',
      loggedIn: true,
      currentModel: 'Neon',
    }),
    listModels: async () => ({
      ok: true,
      currentModel: 'Neon',
      models: [
        { title: '深入分析', subtitle: '4 Neon', label: '深入分析 (4 Neon)', selected: true, disabled: false },
        { title: '程式編寫與複雜任務', subtitle: '4 Carbon', label: '程式編寫與複雜任務 (4 Carbon)', selected: false, disabled: false },
      ],
    }),
    askGemini: async ({ prompt, model, signal }) => {
      receivedSignal = signal
      receivedModel = model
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
      return {
        ok: true,
        status: 'done',
        model: model || 'Neon',
        elapsedSec: 0.1,
        url: 'https://gemini.google.com/app',
        reply: prompt,
      }
    },
  })

  const initRes = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  })
  assert.equal(initRes.result.serverInfo.name, 'gemini-web-bot')
  assert.equal(initRes.result.serverInfo.version, '0.4.0')

  // Batch request support (used by Mira's gemini-schema.cjs wrapper)
  const batchRes = await handle([
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_web_status', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_gemini_web_models', arguments: {} } },
  ])
  assert.equal(Array.isArray(batchRes), true)
  assert.equal(batchRes.length, 3)
  assert.equal(batchRes[0].result.tools.length, TOOLS.length)
  assert.match(batchRes[1].result.content[0].text, /"currentModel": "Neon"/)
  assert.match(batchRes[2].result.content[0].text, /4 Carbon/)

  // In-flight cancellation via notifications/cancelled + model propagation
  const callPromise = handle({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'ask_gemini_web', arguments: { prompt: 'Long task', model: 'Carbon' } },
  })
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(receivedSignal)
  assert.equal(receivedModel, 'Carbon')
  await handle({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 99 },
  })
  const cancelledRes = await callPromise
  assert.equal(cancelledRes.result.isError, true)
  assert.match(cancelledRes.result.content[0].text, /cancelled/i)
})
