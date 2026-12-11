// Unified input & repository context packer for gemini-web-bot (v0.5.0).
// Single source of truth for sensitive-path filtering, file attachments, git_diff_cwd,
// context_dirs traversal, and automatic >30 KiB text-to-attachment routing.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const INLINE_TEXT_THRESHOLD_BYTES = 30 * 1024 // <= 30 KiB inlined; > 30 KiB uploaded as .md attachment
export const MAX_PACKED_CONTEXT_BYTES = 2 * 1024 * 1024 // 2 MiB combined text context cap
export const MAX_SINGLE_TEXT_FILE_BYTES = 512 * 1024 // 512 KiB single text file cap
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024 // 20 MiB per binary/document attachment
export const MAX_ATTACHMENTS_PER_TURN = 10

const SENSITIVE_PATH_PATTERNS = [
  /(^|[\\/])\.env($|\.)/i,
  /(^|[\\/])\.(ssh|aws|gnupg|kube)([\\/]|$)/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|[\\/])(oauth_creds|credentials|client_secret|account-bindings|setting)\.json$/i,
  /(^|[\\/])secret\.key$/i,
  /(^|[\\/])cookies(\.sqlite|\.txt)?$/i,
]

const IGNORED_DIR_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  'coverage',
  '.idea',
  '.vscode',
  '.mirasim',
  'chrome-profile',
])

const MEDIA_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.heic',
  '.heif',
  '.mp4',
  '.mov',
  '.webm',
])

export function isSensitiveFilePath(filePath) {
  const normalized = String(filePath || '')
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(normalized))
}

export function classifyAttachmentKind(filePath) {
  const ext = extname(String(filePath || '')).toLowerCase()
  return MEDIA_EXTENSIONS.has(ext) ? 'media' : 'document'
}

function isBinaryBuffer(buf) {
  return buf.subarray(0, 4096).includes(0)
}

async function readSafeTextFile(rawPath, maxSingleBytes = MAX_SINGLE_TEXT_FILE_BYTES) {
  const absPath = resolve(String(rawPath))
  if (isSensitiveFilePath(absPath)) {
    throw new Error(
      `Blocked sensitive file for security: ${absPath} (never send secrets/keys/.env to web chat)`
    )
  }
  const st = await stat(absPath)
  if (!st.isFile()) throw new Error(`Context entry is not a regular file: ${absPath}`)
  if (st.size > maxSingleBytes) {
    throw new Error(`Text file too large (${st.size} bytes > ${maxSingleBytes}): ${absPath}`)
  }
  const buf = await readFile(absPath)
  if (isBinaryBuffer(buf)) {
    throw new Error(
      `Binary file cannot be inlined as text context (pass it in attach_files instead): ${absPath}`
    )
  }
  return {
    absPath,
    name: basename(absPath),
    bytes: buf.length,
    text: buf.toString('utf8').replace(/\r\n/g, '\n'),
  }
}

export async function validateAttachmentFiles(attachFiles = []) {
  if (!Array.isArray(attachFiles) || attachFiles.length === 0) {
    return { mediaFiles: [], docFiles: [] }
  }
  if (attachFiles.length > MAX_ATTACHMENTS_PER_TURN) {
    throw new Error(
      `Too many attach_files (${attachFiles.length} > max ${MAX_ATTACHMENTS_PER_TURN} per request).`
    )
  }

  const mediaFiles = []
  const docFiles = []
  const seen = new Set()

  for (const rawPath of attachFiles) {
    const absPath = resolve(String(rawPath))
    if (seen.has(absPath)) continue
    seen.add(absPath)

    if (isSensitiveFilePath(absPath)) {
      throw new Error(
        `Blocked sensitive attachment for security: ${absPath} (never upload secrets/keys/.env)`
      )
    }
    const st = await stat(absPath)
    if (!st.isFile()) throw new Error(`attach_files entry is not a regular file: ${absPath}`)
    if (st.size === 0) throw new Error(`attach_files entry is empty (0 bytes): ${absPath}`)
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes limit (${st.size} bytes): ${absPath}`
      )
    }

    if (classifyAttachmentKind(absPath) === 'media') {
      mediaFiles.push(absPath)
    } else {
      docFiles.push(absPath)
    }
  }

  return { mediaFiles, docFiles }
}

export async function collectGitContext(
  cwd,
  { baseRef = null, staged = false, maxBytes = 512 * 1024 } = {}
) {
  const absCwd = resolve(String(cwd))
  const st = await stat(absCwd)
  if (!st.isDirectory()) throw new Error(`git_diff_cwd is not a directory: ${absCwd}`)

  if (baseRef !== null && baseRef !== undefined && String(baseRef).trim() !== '') {
    const ref = String(baseRef).trim()
    if (ref.startsWith('-') || /[\s\0]/.test(ref)) {
      throw new Error(`Invalid git_diff_base ref: ${ref}`)
    }
  }

  const gitOpts = { cwd: absCwd, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }
  const { stdout: statusOut } = await execFileAsync(
    'git',
    ['status', '--short', '--branch'],
    gitOpts
  )

  const diffArgs = ['--no-pager', 'diff', '--no-ext-diff', '--no-color']
  if (staged) diffArgs.push('--staged')
  if (baseRef && String(baseRef).trim()) diffArgs.push(String(baseRef).trim())

  const { stdout: diffOut } = await execFileAsync('git', diffArgs, gitOpts)
  const cleanStatus = statusOut.replace(/\r\n/g, '\n').trim()
  let cleanDiff = diffOut.replace(/\r\n/g, '\n').trim()
  let truncated = false

  if (Buffer.byteLength(cleanDiff, 'utf8') > maxBytes) {
    cleanDiff = Buffer.from(cleanDiff, 'utf8').subarray(0, maxBytes).toString('utf8') + '\n... [GIT DIFF TRUNCATED]'
    truncated = true
  }

  const header = `=== Git Repository (${absCwd}${staged ? ' | --staged' : ''}${baseRef ? ` | base=${baseRef}` : ''}) ===`
  const body = [
    header,
    '--- git status --short --branch ---',
    '```text',
    cleanStatus || '(clean working tree)',
    '```',
    `--- git diff${truncated ? ' (truncated)' : ''} ---`,
    '```diff',
    cleanDiff || '(no diff)',
    '```',
  ].join('\n')

  return { text: body, bytes: Buffer.byteLength(body, 'utf8'), truncated }
}

export async function collectDirContext(
  dirs = [],
  { maxFiles = 80, maxSingleBytes = 192 * 1024, maxTotalBytes = 1536 * 1024 } = {}
) {
  if (!Array.isArray(dirs) || dirs.length === 0) return { text: '', bytes: 0, fileCount: 0 }

  let totalBytes = 0
  let fileCount = 0
  const sections = []

  for (const rawDir of dirs) {
    const rootDir = resolve(String(rawDir))
    const rootStat = await stat(rootDir)
    if (!rootStat.isDirectory()) throw new Error(`context_dirs entry is not a directory: ${rootDir}`)

    const treeLines = []
    const fileBlocks = []

    async function walk(currentDir, depth) {
      if (depth > 6 || fileCount >= maxFiles || totalBytes >= maxTotalBytes) return
      const entries = await readdir(currentDir, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))

      for (const entry of entries) {
        if (fileCount >= maxFiles || totalBytes >= maxTotalBytes) break
        if (entry.isSymbolicLink()) continue // Never follow symlinks outside tree
        const fullPath = join(currentDir, entry.name)
        const relPath = relative(rootDir, fullPath)

        if (entry.isDirectory()) {
          if (IGNORED_DIR_NAMES.has(entry.name)) continue
          treeLines.push(`${relPath}/`)
          await walk(fullPath, depth + 1)
          continue
        }

        if (!entry.isFile()) continue
        if (isSensitiveFilePath(fullPath)) {
          treeLines.push(`${relPath} (skipped: sensitive)`)
          continue
        }

        const fStat = await stat(fullPath).catch(() => null)
        if (!fStat) continue
        if (fStat.size > maxSingleBytes) {
          treeLines.push(`${relPath} (skipped: ${fStat.size} bytes)`)
          continue
        }
        if (totalBytes + fStat.size > maxTotalBytes) {
          treeLines.push(`${relPath} (skipped: context budget reached)`)
          continue
        }

        const buf = await readFile(fullPath).catch(() => null)
        if (!buf) continue
        if (isBinaryBuffer(buf)) {
          treeLines.push(`${relPath} (binary)`)
          continue
        }

        treeLines.push(relPath)
        totalBytes += buf.length
        fileCount++
        const ext = extname(entry.name).replace(/^\./, '')
        const content = buf.toString('utf8').replace(/\r\n/g, '\n')
        fileBlocks.push(`### File: ${relPath}\n\`\`\`${ext}\n${content}\n\`\`\``)
      }
    }

    await walk(rootDir, 0)
    sections.push(
      [
        `=== Directory Snapshot: ${basename(rootDir)} (${rootDir}) ===`,
        '```text',
        treeLines.length ? treeLines.join('\n') : '(empty directory)',
        '```',
        ...fileBlocks,
      ].join('\n\n')
    )
  }

  const combined = sections.join('\n\n')
  return { text: combined, bytes: Buffer.byteLength(combined, 'utf8'), fileCount }
}

// Backward-compatible inline helper (<= MAX_PACKED_CONTEXT_BYTES)
export async function buildPromptWithContext(prompt, contextFiles = []) {
  const cleanPrompt = String(prompt || '').replace(/\r\n/g, '\n')
  if (!Array.isArray(contextFiles) || contextFiles.length === 0) return cleanPrompt
  let totalBytes = 0
  const blocks = []

  for (const rawPath of contextFiles) {
    const item = await readSafeTextFile(rawPath)
    totalBytes += item.bytes
    if (totalBytes > MAX_PACKED_CONTEXT_BYTES) {
      throw new Error(`Combined context_files exceed ${MAX_PACKED_CONTEXT_BYTES} bytes limit.`)
    }
    const ext = extname(item.name).replace(/^\./, '')
    blocks.push(`=== File: ${item.name} (${item.absPath}) ===\n\`\`\`${ext}\n${item.text}\n\`\`\``)
  }

  return `${blocks.join('\n\n')}\n\n=== Request ===\n${cleanPrompt}`
}

export async function prepareRequestPayload({
  prompt,
  contextFiles = [],
  contextDirs = [],
  gitDiffCwd = null,
  gitDiffBase = null,
  gitDiffStaged = false,
  attachFiles = [],
  tempDir = join(tmpdir(), 'gemini-web-bot-uploads'),
  inlineThresholdBytes = INLINE_TEXT_THRESHOLD_BYTES,
}) {
  const cleanPrompt = String(prompt || '').replace(/\r\n/g, '\n').trim()
  if (!cleanPrompt) {
    throw new Error('prompt is required and cannot be empty.')
  }

  const { mediaFiles, docFiles } = await validateAttachmentFiles(attachFiles)
  const contextParts = []

  if (gitDiffCwd && String(gitDiffCwd).trim()) {
    const gitCtx = await collectGitContext(gitDiffCwd, {
      baseRef: gitDiffBase,
      staged: Boolean(gitDiffStaged),
    })
    contextParts.push(gitCtx.text)
  }

  if (Array.isArray(contextDirs) && contextDirs.length > 0) {
    const dirCtx = await collectDirContext(contextDirs)
    if (dirCtx.text) contextParts.push(dirCtx.text)
  }

  if (Array.isArray(contextFiles) && contextFiles.length > 0) {
    for (const rawPath of contextFiles) {
      const item = await readSafeTextFile(rawPath)
      const ext = extname(item.name).replace(/^\./, '')
      contextParts.push(`=== File: ${item.name} (${item.absPath}) ===\n\`\`\`${ext}\n${item.text}\n\`\`\``)
    }
  }

  if (contextParts.length === 0) {
    return {
      promptText: cleanPrompt,
      mediaFiles,
      docFiles,
      cleanupFiles: [],
      packedAsAttachment: false,
      contextBytes: 0,
    }
  }

  const fullContextText = contextParts.join('\n\n')
  const contextBytes = Buffer.byteLength(fullContextText, 'utf8')
  if (contextBytes > MAX_PACKED_CONTEXT_BYTES) {
    throw new Error(
      `Combined text context (${contextBytes} bytes) exceeds ${MAX_PACKED_CONTEXT_BYTES} bytes (2 MiB) limit.`
    )
  }

  // Small/medium context (<= 30 KiB): inline directly for fast zero-upload turnaround
  if (contextBytes <= inlineThresholdBytes) {
    return {
      promptText: `${fullContextText}\n\n=== Request ===\n${cleanPrompt}`,
      mediaFiles,
      docFiles,
      cleanupFiles: [],
      packedAsAttachment: false,
      contextBytes,
    }
  }

  // Large context (> 30 KiB): bundle into a temporary .md file and upload via Gemini's native attachment input
  if (mediaFiles.length + docFiles.length + 1 > MAX_ATTACHMENTS_PER_TURN) {
    throw new Error(
      `Large context auto-bundle requires 1 attachment slot, exceeding max ${MAX_ATTACHMENTS_PER_TURN} attachments.`
    )
  }

  await mkdir(tempDir, { recursive: true, mode: 0o700 })
  const bundleName = `gemini-context-${Date.now()}-${randomBytes(4).toString('hex')}.md`
  const bundlePath = join(tempDir, bundleName)
  const bundleContent = `# Repository & File Context Bundle\n\n${fullContextText}\n`
  await writeFile(bundlePath, bundleContent, { encoding: 'utf8', mode: 0o600 })

  return {
    promptText: `[Attached context bundle: ${bundleName} (${(contextBytes / 1024).toFixed(1)} KiB) — please read the attached Markdown file thoroughly before answering]\n\n${cleanPrompt}`,
    mediaFiles,
    docFiles: [...docFiles, bundlePath],
    cleanupFiles: [bundlePath],
    packedAsAttachment: true,
    contextBytes,
  }
}
