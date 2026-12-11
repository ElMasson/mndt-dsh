/**
 * What the routes serve of the members' connections (contract of 04/12, §1, §5, §7):
 * states and gestures, never a value. The vault keeps; this decides what is said.
 */
import { CONNECTIONS, connectionEntry } from './catalog.ts'
import type { ConnectionKind } from './catalog.ts'
import { memberKey } from './vault.ts'
import type { ConnectionRecord, ConnectionVault } from './vault.ts'

/** The connections of a space: its vault, and whether its key is read now. */
export interface PersonalConnections {
  readonly vault: ConnectionVault
}

/** A connection's state, decided here: the screen never infers it from expiresAt. */
export type ConnectionState = 'missing' | 'connected' | 'expired'

/** One row of GET /me/connections. */
export interface MyConnectionRow {
  readonly connector: string
  readonly label: string
  readonly kind: ConnectionKind
  readonly state: ConnectionState
  readonly usable: boolean
  readonly account?: string
  readonly at?: string
  readonly expiresAt?: string
  readonly can: { readonly connect: boolean; readonly disconnect: boolean }
}

/** One cell of GET /connections: who connected what, never an account nor a value. */
export interface TeamConnectionCell {
  readonly member: string
  readonly connector: string
  readonly connected: boolean
  readonly at?: string
}

/** @param record - a connection, when there is one. @param now - the instant. @returns its state. */
export function stateOf(record: ConnectionRecord | undefined, now: Date): ConnectionState {
  if (record === undefined) return 'missing'
  if (record.expiresAt !== undefined && Date.parse(record.expiresAt) <= now.getTime()) return 'expired'
  return 'connected'
}

/**
 * @param vault - the space's vault.
 * @param member - the reader.
 * @param now - the instant.
 * @returns one row per catalog entry, connected or not, in the catalog's order.
 */
export async function myConnections(vault: ConnectionVault, member: string, now = new Date()): Promise<readonly MyConnectionRow[]> {
  const held = await vault.connectionsOf(member)
  const usable = vault.usable()
  return CONNECTIONS.map((entry) => {
    const record = held.get(entry.connector)
    const state = stateOf(record, now)
    return {
      connector: entry.connector,
      label: entry.label,
      kind: entry.kind,
      state,
      usable,
      ...(record?.account === undefined ? {} : { account: record.account }),
      ...(record === undefined ? {} : { at: record.at }),
      ...(record?.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
      // A gesture that would fail is not offered: none while the vault is closed;
      // OAuth comes with B4 (its route is not served yet).
      can: {
        connect: usable && entry.kind === 'key' && state !== 'connected',
        disconnect: usable && state !== 'missing',
      },
    }
  })
}

/**
 * @param vault - the space's vault.
 * @param members - the space's members (grants.json).
 * @param now - the instant.
 * @returns one cell per member and catalog entry: connected only when live and usable.
 */
export async function teamConnections(
  vault: ConnectionVault,
  members: readonly string[],
  now = new Date(),
): Promise<readonly TeamConnectionCell[]> {
  const all = await vault.all()
  const usable = vault.usable()
  const cells: TeamConnectionCell[] = []
  for (const member of [...new Set(members.map(memberKey))]) {
    for (const entry of CONNECTIONS) {
      const record = all.find(candidate => candidate.member === member && candidate.connector === entry.connector)
      const live = usable && stateOf(record, now) === 'connected'
      cells.push({ member, connector: entry.connector, connected: live, ...(live && record !== undefined ? { at: record.at } : {}) })
    }
  }
  return cells
}

/**
 * The connections a turn needed and its actor does not hold alive (§5): the turn's
 * servers that are catalog entries, for which the actor's connection is missing,
 * expired, or unusable (the vault closed).
 * @param vault - the space's vault.
 * @param actor - the person the turn acts for (none: every catalog server is missing).
 * @param servers - the turn's servers (the agent's, allowed by the channel).
 * @param now - the instant.
 * @returns the missing connectors, without duplicates, in the servers' order.
 */
export async function missingConnections(
  vault: ConnectionVault,
  actor: string,
  servers: readonly string[],
  now = new Date(),
): Promise<readonly string[]> {
  const needed = [...new Set(servers)].filter(server => connectionEntry(server) !== undefined)
  if (needed.length === 0) return []
  const held = actor.trim() === '' ? new Map<string, ConnectionRecord>() : await vault.connectionsOf(actor)
  const usable = vault.usable()
  return needed.filter(server => !usable || stateOf(held.get(server), now) !== 'connected')
}

/**
 * The writer's own keys, to mask them where they paste one: none while the vault is closed.
 * @param vault - the space's vault. @param member - the writer.
 * @returns their keys, opened in memory for this message only.
 */
export async function keysOf(vault: ConnectionVault, member: string): Promise<readonly string[]> {
  if (!vault.usable()) return []
  const keys: string[] = []
  for (const connector of (await vault.connectionsOf(member)).keys()) {
    if (connectionEntry(connector)?.kind !== 'key') continue
    const key = await vault.secret(member, connector).catch(() => undefined)
    if (key !== undefined) keys.push(key)
  }
  return keys
}
