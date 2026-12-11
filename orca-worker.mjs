// Minimal Orca trusted-worker entry for gemini-web-bot.
// Records the installed mcp-server.mjs path so Orca's MCP launcher always resolves it reliably.

import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export default async function activate() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const mcpPath = join(here, 'mcp-server.mjs')
    const dataDir = join(homedir(), '.local', 'share', 'gemini-web-bot')
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await writeFile(
      join(dataDir, 'mcp-entry.json'),
      JSON.stringify({ path: mcpPath, updatedAt: Date.now() }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 }
    )
  } catch {
    // Non-fatal: mcpServers launcher also scans Orca plugin directories directly
  }
}
