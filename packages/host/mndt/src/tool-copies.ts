/**
 * The connector tools a tenant runs are copies, in its tools folder, that
 * create-tenant.sh renews: an image updated without them keeps the older
 * connectors (E of the 14th: an older machine connector sends no run token, and
 * every computer action is refused). At start, each copy is compared with this
 * image's own file; a copy that differs, or is missing, is said in the
 * operator's log, and served to the check after installation.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** The copies create-tenant.sh installs, by name in the tools folder, and where the image keeps each. */
export const TOOL_COPIES: readonly (readonly [string, string])[] = [
  ['approvals-mcp.mjs', 'connectors/approvals-mcp.mjs'],
  ['mcp-proxy.mjs', 'connectors/mcp-proxy.mjs'],
  ['office365-mcp.mjs', 'connectors/office365-mcp.mjs'],
  ['facts-mcp.mjs', 'connectors/facts-mcp.mjs'],
  ['mcp-check.mjs', 'connectors/mcp-check.mjs'],
  ['machine-mcp.mjs', 'machine-mcp.mjs'],
  ['workbench-entrypoint.sh', 'workbench-entrypoint.sh'],
]

/** @param path - a file. @returns its sha-256, or undefined when it cannot be read. */
async function digest(path: string): Promise<string | undefined> {
  try {
    return createHash('sha256').update(await readFile(path)).digest('hex')
  } catch {
    return undefined
  }
}

/**
 * @param toolsDir - the tenant's tools folder, as the workbench mounts it.
 * @param deployDir - this image's deploy folder.
 * @returns the copies that differ from this image's, or are missing; empty when all match.
 */
export async function staleToolCopies(toolsDir: string, deployDir: string): Promise<string[]> {
  const stale: string[] = []
  for (const [name, source] of TOOL_COPIES) {
    const [copy, own] = await Promise.all([digest(join(toolsDir, name)), digest(join(deployDir, source))])
    // Not in this image (a test, a workstation): nothing to compare with.
    if (own === undefined) continue
    if (copy !== own) stale.push(copy === undefined ? `${name} (missing)` : name)
  }
  return stale
}
