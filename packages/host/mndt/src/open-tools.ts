/**
 * The tools each mounted connector opens to the agents, by name: its
 * descriptor's `allow` list (mount-connector.sh), less its `deny` list. Read by
 * the host at each run and held at the call (tool-policy.ts), beside the proxy
 * that holds the same lists in front of the server.
 *
 * A connector without a list opens nothing, and `*` alone is not a list: an
 * action nobody named is never open because somebody mounted a server.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { personalCatalog, personalOf } from './personal-sources.ts'
import { isServerName, opens } from './tool-policy.ts'
import type { OpenTools, ServerTools } from './tool-policy.ts'

/** The approvals' tools the agents have: the cards. Deciding one is a person's, never an agent's. */
export const APPROVALS_TOOLS: readonly string[] = [
  'request_approval', 'propose_agent', 'propose_context', 'propose_schedule', 'propose_memory', 'propose_memory_scope',
  'ask_peers', 'list_pending_approvals', 'read_approval',
]

/**
 * The agents' computer opens a page, reads it, captures it, and closes it. No
 * click, no typing, no terminal, no desktop: any of them can send, pay or
 * publish, and no card is bound to what it does. The API refuses the same
 * operations (POST /me/machine/act), whoever asks.
 */
export const MACHINE_TOOLS: readonly string[] = ['machine_browser_open', 'machine_browser_read', 'machine_browser_screenshot', 'machine_close']

/** The host's own servers whose list is the host's, whatever their descriptor says or lacks. */
const HOST_LISTS: ReadonlyMap<string, readonly string[]> = new Map([
  ['approvals', APPROVALS_TOOLS],
  ['workbench_facts', ['workbench_facts']],
])

/** Said to an admin of a connector that opens nothing (served with the mounted connectors, and logged at start). */
export const CONNECTOR_CLOSED = 'aucun outil ouvert : ce connecteur est monté sans la liste de ses outils permis. Le remonter avec --allow, en les nommant.'

/** A tool name, or a prefix ending with `*`: never `*` alone. */
const PATTERN = /^[A-Za-z0-9_.:-]+\*?$/

/** @param value - a descriptor's list. @returns its patterns, or undefined when it is not a list of names. */
function patternsOf(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && PATTERN.test(item)) ? value as string[] : undefined
}

/**
 * @param folder - the connectors' descriptors.
 * @returns by server, the tools it opens. A server absent here opens none: no
 * descriptor, one that does not read, or one without a list. A server has one
 * descriptor, named after it (mount-connector.sh): a file that names another
 * server opens nothing and closes the server it names, whatever the order they
 * are read in and whether or not the other one reads.
 */
export function openTools(folder: string): OpenTools {
  const open = new Map<string, ServerTools>([...HOST_LISTS].map(([server, allow]) => [server, { allow, deny: [] }]))
  let names: string[]
  try {
    names = readdirSync(folder).filter(name => name.endsWith('.json'))
  } catch {
    return open
  }
  const closed = new Set<string>()
  const catalog = personalCatalog()
  for (const name of names) {
    try {
      const { serverName, allow, deny, personal, command } = JSON.parse(readFileSync(join(folder, name), 'utf8')) as Record<string, unknown>
      const file = name.slice(0, -'.json'.length)
      const server = typeof serverName === 'string' && serverName !== '' ? serverName : file
      if (HOST_LISTS.has(server) || !isServerName(server)) continue
      if (server !== file) {
        closed.add(server)
        continue
      }
      const named = patternsOf(allow)
      const denied = deny === undefined ? [] : patternsOf(deny)
      if (named === undefined || named.length === 0 || denied === undefined) continue
      const entry = { allow: named, deny: denied }
      const own = server === 'machine' ? undefined : personalOf(server, { personal, command }, catalog)
      const held = server === 'machine'
        ? { allow: MACHINE_TOOLS.filter(tool => opens(entry, tool)), deny: [] }
        : {
          ...entry,
          ...(own === undefined ? {} : { personal: own.words }),
          ...(own?.notice === undefined ? {} : { personalNotice: own.notice }),
        }
      if (held.allow.length > 0) open.set(server, held)
    } catch {
      // A descriptor that does not read opens nothing.
    }
  }
  for (const server of closed) open.delete(server)
  return open
}

/**
 * @param folder - the connectors' descriptors.
 * @returns the servers mounted by a descriptor that opens none of their tools, sorted.
 */
export function closedConnectors(folder: string): readonly string[] {
  const open = openTools(folder)
  let files: string[]
  try {
    files = readdirSync(folder).filter(name => name.endsWith('.json'))
  } catch {
    return []
  }
  return files.map(name => name.slice(0, -'.json'.length)).filter(server => !open.has(server)).sort()
}

/**
 * @param entry - what a mounted connector opens, if anything.
 * @returns what GET /connectors says of it besides its name: closed, or whether it is personal.
 */
export function personalRow(
  entry: ServerTools | undefined,
): { readonly closed?: string; readonly personal?: boolean; readonly reads?: string; readonly personalNotice?: string } {
  if (entry === undefined) return { closed: CONNECTOR_CLOSED }
  if (entry.personal === undefined) return { personal: false }
  return { personal: true, reads: entry.personal, ...(entry.personalNotice === undefined ? {} : { personalNotice: entry.personalNotice }) }
}
