/**
 * What the routes serve of the members' connections (contract of 04/12, §1, §5, §7):
 * states and gestures, never a value. The vault keeps; this decides what is said.
 */
import { CONNECTIONS, connectionEntry } from './catalog.ts'
import type { ConnectionKind } from './catalog.ts'
import { MAX_KNOWN_KEYS } from './mask.ts'
import { memberKey, VaultDamaged, VaultUnavailable } from './vault.ts'
import type { ConnectionRecord, ConnectionVault } from './vault.ts'

/** The connections of a space: its vault, and whether its key is read now. */
export interface PersonalConnections {
  readonly vault: ConnectionVault
}

/**
 * A connection's state, decided here: the screen never infers it from expiresAt.
 * `damaged`: a file is there that does not open as this connection's (altered,
 * truncated, copied): never read as missing; its member replaces or removes it.
 */
export type ConnectionState = 'missing' | 'connected' | 'expired' | 'damaged'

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
  /** A file is there that does not open: said to those who decide, never what it held. */
  readonly damaged?: true
}

/** @param record - a connection, when there is one. @param now - the instant. @returns its state. */
export function stateOf(record: ConnectionRecord | undefined, now: Date): ConnectionState {
  if (record === undefined) return 'missing'
  if (record.damaged === true) return 'damaged'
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
  const open = vault.usable()
  return CONNECTIONS.map((entry) => {
    const record = held.get(entry.connector)
    const state = stateOf(record, now)
    // Sealed under a key version not read now: not usable until it is.
    const usable = open && record?.locked !== true
    return {
      connector: entry.connector,
      label: entry.label,
      kind: entry.kind,
      state,
      usable,
      ...(record?.account === undefined ? {} : { account: record.account }),
      ...(record?.at === undefined ? {} : { at: record.at }),
      ...(record?.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
      // A gesture that would fail is not offered: none while the vault is closed;
      // OAuth comes with B4 (its route is not served yet). A damaged connection is
      // replaced (a new key) or removed.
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
 * @param warn - where the operator is told of a member's folder that cannot be read.
 * @param now - the instant.
 * @returns one cell per member and catalog entry: connected only when live and usable.
 */
export async function teamConnections(
  vault: ConnectionVault,
  members: readonly string[],
  warn: (line: string) => void,
  now = new Date(),
): Promise<readonly TeamConnectionCell[]> {
  const usable = vault.usable()
  const cells: TeamConnectionCell[] = []
  for (const member of [...new Set(members.map(memberKey))]) {
    // Each member's own folder, read as their row reads it: a damaged file is said, never skipped.
    // A folder that cannot be read marks that member's cells damaged; the grid still answers.
    let held: ReadonlyMap<string, ConnectionRecord>
    try {
      held = await vault.connectionsOf(member)
    } catch (error) {
      // Its cause by category, never a path (the folder's name is a member's digest).
      warn(`mndt: a member's connections cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown'}): marked damaged on the team grid`)
      held = new Map(CONNECTIONS.map(entry => [entry.connector, { member, connector: entry.connector, damaged: true as const }]))
    }
    for (const entry of CONNECTIONS) {
      const record = held.get(entry.connector)
      const state = stateOf(record, now)
      const live = usable && state === 'connected' && record?.locked !== true
      cells.push({
        member,
        connector: entry.connector,
        connected: live,
        ...(live && record?.at !== undefined ? { at: record.at } : {}),
        ...(state === 'damaged' ? { damaged: true as const } : {}),
      })
    }
  }
  return cells
}

/**
 * The connections a turn needed and its actor does not hold alive (§5): the turn's
 * servers that are catalog entries, for which the actor's connection is missing,
 * expired, or locked (its key not loaded).
 * @param vault - the space's vault.
 * @param actor - the person the turn acts for (none: every catalog server is missing).
 * @param servers - the turn's servers (the agent's, allowed by the channel).
 * @param now - the instant.
 * @returns the missing connectors, without duplicates, in the servers' order.
 * @throws VaultUnavailable when the vault cannot be read: not verified, never « missing ».
 */
export async function missingConnections(
  vault: ConnectionVault,
  actor: string,
  servers: readonly string[],
  now = new Date(),
): Promise<readonly string[]> {
  const needed = [...new Set(servers)].filter(server => connectionEntry(server) !== undefined)
  if (needed.length === 0) return []
  // A vault that cannot be read says nothing of the actor's connections: not verified, never « missing ».
  if (actor.trim() !== '' && !vault.usable()) throw new VaultUnavailable()
  const held = actor.trim() === '' ? new Map<string, ConnectionRecord>() : await vault.connectionsOf(actor)
  return needed.filter(server => held.get(server)?.locked === true || stateOf(held.get(server), now) !== 'connected')
}

/** A writer who holds more connection files than the masking reads: refused, never masked for a part. */
export class TooManyConnections extends Error {
  constructor(readonly held: number) {
    super(`mndt: ${held} connection files held, ${MAX_KNOWN_KEYS} at most are read for the masking`)
    this.name = 'TooManyConnections'
  }
}

/**
 * The writer's own keys, to mask them where they paste one. Fails closed: a writer who
 * holds a connection whose key cannot be opened now (the vault closed, a damaged file)
 * cannot be masked for, so their message is refused rather than kept in clear.
 *
 * Every file they hold is read, a connector out of the catalog included (dropped from it
 * since, or written by hand): its key is theirs all the same. At most
 * {@link MAX_KNOWN_KEYS} files: more is refused whole, so the masking's cost stays
 * O(text × MAX_KNOWN_KEYS), never a part of the keys silently left out.
 * @param vault - the space's vault. @param member - the writer.
 * @returns their keys, opened in memory for this message only: one per file at most.
 * @throws VaultUnavailable when the vault is closed and they hold a connection;
 * VaultDamaged when one of their files does not open; TooManyConnections beyond the cap.
 */
export async function keysOf(vault: ConnectionVault, member: string): Promise<readonly string[]> {
  const held = await vault.connectionsOf(member)
  if (held.size === 0) return []
  if (held.size > MAX_KNOWN_KEYS) throw new TooManyConnections(held.size)
  if (!vault.usable()) throw new VaultUnavailable()
  const keys: string[] = []
  for (const [connector, record] of held) {
    if (record.damaged === true) throw new VaultDamaged(connector)
    const key = await vault.secret(member, connector)
    if (key !== undefined) keys.push(key)
  }
  return keys
}
