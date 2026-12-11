import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  classifyAttachmentKind,
  collectDirContext,
  collectGitContext,
  isSensitiveFilePath,
  prepareRequestPayload,
} from './context-packer.mjs'
import {
  buildPromptWithContext,
  buildTierMap,
  matchModelOption,
  matchesCurrentModelLabel,
} from './gemini-web.mjs'
import {
  getTaskRecord,
  releaseTabLease,
  saveTaskRecord,
  tryAcquireTabLease,
  updateTaskRecord,
  withSendLock,
} from './locks.mjs'
import { TOOLS, createMcpHandler } from './mcp-server.mjs'

const execFileAsync = promisify(execFile)

test('isSensitiveFilePath and classifyAttachmentKind classify secrets, media, and documents', () => {
  assert.equal(isSensitiveFilePath('/Users/alice/proj/.env'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/proj/.env.production'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/.ssh/id_ed25519'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/.gemini/oauth_creds.json'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/.mirasim/setting.json'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/cert.pem'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/server.key'), true)
  assert.equal(isSensitiveFilePath('/Users/alice/proj/src/index.ts'), false)

  assert.equal(classifyAttachmentKind('/tmp/chart.PNG'), 'media')
  assert.equal(classifyAttachmentKind('/tmp/photo.webp'), 'media')
  assert.equal(classifyAttachmentKind('/tmp/paper.pdf'), 'document')
  assert.equal(classifyAttachmentKind('/tmp/bundle.md'), 'document')
})

test('prepareRequestPayload inlines <=30 KiB text, auto-bundles >30 KiB as .md attachment, and validates attachFiles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gwb-pack-'))
  try {
    const smallFile = join(dir, 'small.ts')
    const largeFile = join(dir, 'large.py')
    const imgFile = join(dir, 'vqa.png')
    const pdfFile = join(dir, 'paper.pdf')
    const envFile = join(dir, '.env')
    const binFile = join(dir, 'raw.bin')

    await writeFile(smallFile, 'export const a = 1;\r\n', 'utf8')
    await writeFile(largeFile, '# header\n' + 'x = 1234567890\n'.repeat(2600), 'utf8') // ~39 KiB > 30 KiB
    await writeFile(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))
    await writeFile(pdfFile, '%PDF-1.7 sample', 'utf8')
    await writeFile(envFile, 'API_KEY=secret', 'utf8')
    await writeFile(binFile, Buffer.from([0x00, 0x01, 0x02]))

    // 1. Small context + multimodal attachFiles -> inlined text + split media/doc attachments
    const smallPayload = await prepareRequestPayload({
      prompt: 'Analyze code and image',
      contextFiles: [smallFile],
      attachFiles: [imgFile, pdfFile],
      tempDir: join(dir, 'tmp'),
    })
    assert.equal(smallPayload.packedAsAttachment, false)
    assert.equal(smallPayload.cleanupFiles.length, 0)
    assert.deepEqual(smallPayload.mediaFiles, [imgFile])
    assert.deepEqual(smallPayload.docFiles, [pdfFile])
    assert.match(smallPayload.promptText, /export const a = 1;/)

    // 2. Large context (>30 KiB) -> automatically written to temp .md attachment
    const largePayload = await prepareRequestPayload({
      prompt: 'Review large module',
      contextFiles: [largeFile],
      tempDir: join(dir, 'tmp'),
    })
    assert.equal(largePayload.packedAsAttachment, true)
    assert.equal(largePayload.cleanupFiles.length, 1)
    assert.equal(largePayload.docFiles.length, 1)
    assert.equal(existsSync(largePayload.cleanupFiles[0]), true)
    const bundledMd = await readFile(largePayload.cleanupFiles[0], 'utf8')
    assert.match(bundledMd, /Repository & File Context Bundle/)
    assert.match(bundledMd, /large\.py/)
    await unlink(largePayload.cleanupFiles[0])

    // 3. Rejects sensitive or binary in contextFiles, and rejects sensitive in attachFiles
    await assert.rejects(
      () => prepareRequestPayload({ prompt: 'x', attachFiles: [envFile] }),
      /Blocked sensitive attachment/
    )
    await assert.rejects(() => buildPromptWithContext('x', [binFile]), /Binary file/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('collectDirContext and collectGitContext package repo context while skipping ignored/secret files and flag injection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gwb-repo-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(dir, 'src', 'app.js'), 'console.log("hi")\n', 'utf8')
    await writeFile(join(dir, '.env'), 'TOKEN=abc\n', 'utf8')
    await writeFile(join(dir, 'node_modules', 'pkg', 'index.js'), 'ignored\n', 'utf8')

    const dirSnap = await collectDirContext([dir])
    assert.equal(dirSnap.fileCount, 1)
    assert.match(dirSnap.text, /src\/app\.js/)
    assert.match(dirSnap.text, /\.env \(skipped: sensitive\)/)
    assert.equal(dirSnap.text.includes('node_modules'), false)

    // Initialize temp Git repo & modify tracked file
    await execFileAsync('git', ['init'], { cwd: dir })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    await execFileAsync('git', ['add', 'src/app.js'], { cwd: dir })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir })
    await writeFile(join(dir, 'src', 'app.js'), 'console.log("updated")\n', 'utf8')

    const gitSnap = await collectGitContext(dir)
    assert.match(gitSnap.text, /\+console\.log\("updated"\)/)
    await assert.rejects(
      () => collectGitContext(dir, { baseRef: '--output=/tmp/evil' }),
      /Invalid git_diff_base/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Two-level locks allow independent parallel tab leases, guard taskId ownership, and persist task state', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gwb-locks-'))
  try {
    // Parallel tab leases on tabA and tabB
    const claimA1 = await tryAcquireTabLease('tabA', { taskId: 'task1', ttlMs: 60000, dataDir })
    const claimA2 = await tryAcquireTabLease('tabA', { taskId: 'task2', ttlMs: 60000, dataDir })
    const claimB1 = await tryAcquireTabLease('tabB', { taskId: 'task2', ttlMs: 60000, dataDir })
    assert.equal(claimA1.acquired, true)
    assert.equal(claimA2.acquired, false)
    assert.equal(claimB1.acquired, true)

    // Wrong taskId cannot release tabA's lease
    await releaseTabLease('tabA', { taskId: 'wrong_task', dataDir })
    assert.equal((await tryAcquireTabLease('tabA', { taskId: 'task3', dataDir })).acquired, false)

    // Matching taskId releases tabA cleanly
    await releaseTabLease('tabA', { taskId: 'task1', dataDir })
    assert.equal((await tryAcquireTabLease('tabA', { taskId: 'task3', dataDir })).acquired, true)

    // Expired lease is auto-reclaimed
    await tryAcquireTabLease('tabExp', { taskId: 'old', ttlMs: -10, dataDir })
    assert.equal((await tryAcquireTabLease('tabExp', { taskId: 'new', ttlMs: 5000, dataDir })).acquired, true)

    // Send lock serializes execution
    const order = []
    await Promise.all([
      withSendLock(async () => {
        order.push('start1')
        await new Promise((r) => setTimeout(r, 40))
        order.push('end1')
      }, { dataDir }),
      withSendLock(async () => {
        order.push('start2')
        order.push('end2')
      }, { dataDir }),
    ])
    assert.deepEqual(order, ['start1', 'end1', 'start2', 'end2'])

    // Task record persistence
    await saveTaskRecord({ taskId: 'gwb_1', status: 'running', tabId: 'tabA', createdAt: 100 }, dataDir)
    await updateTaskRecord('gwb_1', { status: 'done', reply: 'OK' }, dataDir)
    const rec = await getTaskRecord('gwb_1', dataDir)
    assert.equal(rec.status, 'done')
    assert.equal(rec.reply, 'OK')
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('matchesCurrentModelLabel, matchModelOption, and semantic tiers (@coding/@deep/@fast/@auto) survive model renames', () => {
  assert.equal(matchesCurrentModelLabel('Neon', 'Neon'), true)
  assert.equal(matchesCurrentModelLabel('4 neon', 'Neon'), true)
  assert.equal(matchesCurrentModelLabel('4 Neon Thinking', 'Neon'), false)
  assert.equal(matchesCurrentModelLabel('2.5 Pro', 'Pro'), false)

  const renamedMenu = [
    { index: 0, testId: 'opt-auto', title: '自動', subtitle: '根據需求調整回覆', label: '自動 (根據需求調整回覆)', selected: false, disabled: false },
    { index: 1, testId: 'opt-k', title: '全天候貼心協助', subtitle: '4 Krypton', label: '全天候貼心協助 (4 Krypton)', selected: false, disabled: false },
    { index: 2, testId: 'opt-a', title: '深入分析', subtitle: '4 Argon', label: '深入分析 (4 Argon)', selected: true, disabled: false },
    { index: 3, testId: 'opt-s', title: '程式編寫與複雜任務', subtitle: '4 Silicon', label: '程式編寫與複雜任務 (4 Silicon)', selected: false, disabled: false },
  ]
  assert.equal(matchModelOption('@fast', renamedMenu).matched?.testId, 'opt-k')
  assert.equal(matchModelOption('@deep', renamedMenu).matched?.testId, 'opt-a')
  assert.equal(matchModelOption('@coding', renamedMenu).matched?.testId, 'opt-s')
  assert.equal(matchModelOption('4', renamedMenu).ambiguous, true)
  assert.equal(buildTierMap(renamedMenu)['@fast'], '全天候貼心協助 (4 Krypton)')
})

test('MCP v0.5.0 exposes 8 tools, supports async submit/poll, multimodal/git args, batch, and cancellation', async () => {
  assert.equal(TOOLS.length, 8)
  let capturedSubmitArgs = null

  const handle = createMcpHandler({
    getStatus: async () => ({ ok: true, cdpReachable: true, authState: 'signed_in', maxTabs: 2, busyTabCount: 0 }),
    submitGeminiTask: async (args) => {
      capturedSubmitArgs = args
      return {
        ok: true,
        status: 'submitted',
        taskId: 'gwb_test_1',
        tabId: 'TAB_1',
        model: 'Carbon',
        url: 'https://gemini.google.com/app',
        attachedCount: args.attachFiles.length,
        packedAsAttachment: false,
      }
    },
    pollGeminiTask: async ({ taskId, waitSec }) => ({
      ok: true,
      status: waitSec > 0 ? 'done' : 'running',
      taskId,
      tabId: 'TAB_1',
      model: 'Carbon',
      elapsedSec: 4.2,
      url: 'https://gemini.google.com/app',
      attachedCount: 1,
      partialChars: 12,
      reply: 'Async review complete.',
    }),
    askGemini: async ({ signal }) => {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 5000)
        signal.addEventListener('abort', () => {
          clearTimeout(t)
          reject(new Error('Request cancelled'))
        }, { once: true })
      })
      return { ok: true, status: 'done', reply: 'ok' }
    },
  })

  const initRes = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(initRes.result.serverInfo.version, '0.5.0')

  const subRes = await handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'submit_gemini_web_task',
      arguments: {
        prompt: 'Review image and diff',
        model: '@coding',
        attach_files: ['/tmp/a.png'],
        git_diff_cwd: '/tmp/repo',
        new_chat: true,
      },
    },
  })
  assert.equal(capturedSubmitArgs.model, '@coding')
  assert.deepEqual(capturedSubmitArgs.attachFiles, ['/tmp/a.png'])
  assert.equal(capturedSubmitArgs.gitDiffCwd, '/tmp/repo')
  assert.match(subRes.result.content[0].text, /gwb_test_1/)

  const pollRunning = await handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'poll_gemini_web_task', arguments: { task_id: 'gwb_test_1', wait_sec: 0 } },
  })
  assert.match(pollRunning.result.content[0].text, /"status": "running"/)

  const pollDone = await handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'poll_gemini_web_task', arguments: { task_id: 'gwb_test_1', wait_sec: 15 } },
  })
  assert.match(pollDone.result.content[0].text, /Async review complete\./)

  // Cancellation
  const askPromise = handle({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'ask_gemini_web', arguments: { prompt: 'Cancel me' } },
  })
  await new Promise((r) => setTimeout(r, 25))
  await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } })
  const cancelled = await askPromise
  assert.equal(cancelled.result.isError, true)
})

test('orca-plugin.json manifest and universal SKILL.md are valid', async () => {
  const manifest = JSON.parse(await readFile(new URL('./orca-plugin.json', import.meta.url), 'utf8'))
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.id, 'gemini-web-bot')
  assert.equal(manifest.main, 'orca-worker.mjs')
  assert.equal(Array.isArray(manifest.contributes?.mcpServers), true)
  assert.equal(manifest.contributes.mcpServers[0].name, 'gemini-web-bot')
  assert.equal(existsSync(new URL('./orca-worker.mjs', import.meta.url)), true)

  const skill = await readFile(new URL('./skills/gemini-web-bot/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /^---\nname: gemini-web-bot\n/)
  assert.match(skill, /ask_gemini_web/)
  assert.match(skill, /NEED_FILES/)
})
