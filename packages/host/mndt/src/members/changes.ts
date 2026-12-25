/**
 * The members' changes followed by the workbench, durably (contrat-membres.md,
 * C on #233, point 2). The members service writes the role table; the gateway
 * then tells the API (POST /members/applied), but that call can be lost (a
 * timeout, a restart). So the workbench keeps its own record of who held which
 * role (member-changes.json, beside the state) and compares it with the table:
 * at its start, every 30 s, and on each call of the gateway. Each difference is
 * first written down as pending, then journalled once, then its tidying done
 * (a person who leaves, or comes back, keeps no domain and no connection),
 * tried again until it succeeds, and taken off only then. Replayed, nothing is
 * done twice: the journal line is marked written, and each tidying is itself
 * without effect the second time.
 */
import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import { forgetMemberDomains } from '../memory/domains.ts'
import type { GrantSource } from '../policy.ts'
import { roleOf } from '../policy.ts'

/** A change of a person's role not yet fully followed. */
export interface PendingChange {
  readonly subject: string
  readonly before: Role | null
  readonly after: Role | null
  /** Who made it, when the gateway said so; « mndt » when found by comparison. */
  readonly actor?: string
  /** Its journal line is written: never again. */
  readonly journalled?: boolean
}

/** The record on disk. */
interface Record_ {
  /** Each person's role as last followed. */
  readonly roles: Readonly<Record<string, Role>>
  readonly pending: readonly PendingChange[]
}

export interface MemberChangesOptions {
  readonly grants: GrantSource
  /** member-changes.json, beside the state. */
  readonly file: string
  /** Journal one change (the API's journal of role changes). */
  readonly journal: (actor: string, change: PendingChange) => Promise<void>
  /**
   * What a change leaves to tidy, done again until it no longer throws: called
   * for a person who leaves (after null) and one who arrives (before null).
   */
  readonly tidy: (change: PendingChange) => Promise<void>
  readonly warn: (line: string) => void
}

/** What a pass did for one person, when asked. */
export type Followed = 'done' | 'failed' | 'none'

export interface MemberChanges {
  /**
   * Compare the table with the record, then follow every pending change.
   * @param said - the change the gateway says it applied, with its author.
   * @returns what was done for `said`'s person, when given.
   */
  follow(said?: { readonly actor: string; readonly subject: string }): Promise<Followed>
}

/** @param value - parsed JSON. @returns the record, or undefined when it is not one. */
function recordOf(value: unknown): Record_ | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { roles, pending } = value as { roles?: unknown; pending?: unknown }
  if (typeof roles !== 'object' || roles === null || !Array.isArray(pending)) return undefined
  return { roles: roles as Record<string, Role>, pending: pending as PendingChange[] }
}

/**
 * @param options - the table, the file, the journal and the tidying.
 * @returns the follower; one pass at a time.
 */
export function createMemberChanges(options: MemberChangesOptions): MemberChanges {
  let line: Promise<unknown> = Promise.resolve()
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = line.then(work, work)
    line = next.catch(() => undefined)
    return next
  }

  const write = async (record: Record_): Promise<void> => {
    const next = `${options.file}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(next, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(next, options.file)
  }

  const pass = async (said?: { readonly actor: string; readonly subject: string }): Promise<Followed> => {
    const table = await options.grants.grants()
    // An unreadable table is no departure: nothing compared, nothing written.
    if (!table.ok) return 'none'
    const now = new Map<string, Role>()
    for (const grant of table.grants) {
      const subject = grant.subject.trim().toLowerCase()
      if (!now.has(subject)) now.set(subject, roleOf(table.grants, grant.subject) as Role)
    }
    const text = await readFile(options.file, 'utf8').catch((error: unknown) => ((error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null))
    if (text === null) {
      options.warn(`mndt members: ${options.file} cannot be read: the members' changes are not followed until it is`)
      return 'failed'
    }
    let record: Record_
    if (text === undefined) {
      // The first start: today's table is the starting point, nothing to follow before it.
      record = { roles: Object.fromEntries(now), pending: [] }
      await write(record)
    } else {
      let parsed: Record_ | undefined
      try { parsed = recordOf(JSON.parse(text)) } catch { parsed = undefined }
      if (parsed === undefined) {
        options.warn(`mndt members: ${options.file} is not a record of the members' changes: they are not followed until it is repaired`)
        return 'failed'
      }
      record = parsed
    }
    // The differences, written down before anything is done.
    const found: PendingChange[] = []
    for (const [subject, before] of Object.entries(record.roles)) {
      const after = now.get(subject)
      if (after === undefined) found.push({ subject, before, after: null })
      else if (after !== before) found.push({ subject, before, after })
    }
    for (const [subject, after] of now) if (record.roles[subject] === undefined) found.push({ subject, before: null, after })
    let pending = [...record.pending, ...found]
    if (said !== undefined) {
      const who = said.subject.trim().toLowerCase()
      const unnamed = (change: PendingChange): boolean => change.subject === who && change.journalled !== true && change.actor === undefined
      pending = pending.map(change => (unnamed(change) ? { ...change, actor: said.actor } : change))
    }
    if (found.length > 0 || pending.length !== record.pending.length || said !== undefined) {
      record = { roles: Object.fromEntries(now), pending }
      await write(record)
    }
    let result: Followed = 'none'
    // Written as each is journalled, so a restart never journals one twice.
    const state = [...pending]
    const failed = new Set<number>()
    for (const [index, first] of pending.entries()) {
      let change = first
      const asked = said !== undefined && change.subject === said.subject.trim().toLowerCase()
      try {
        if (change.journalled !== true) {
          await options.journal(change.actor ?? 'mndt', change)
          change = { ...change, journalled: true }
          state[index] = change
          await write({ roles: record.roles, pending: state })
        }
        if (change.before === null || change.after === null) await options.tidy(change)
        if (asked) result = 'done'
      } catch (error) {
        options.warn(`mndt members: the change of ${change.subject} (${change.before ?? 'none'} -> ${change.after ?? 'none'}) is not fully followed yet `
          + `(${error instanceof Error ? error.name : 'error'}): tried again`)
        failed.add(index)
        if (asked) result = 'failed'
      }
    }
    if (failed.size !== state.length) await write({ roles: record.roles, pending: state.filter((_, index) => failed.has(index)) })
    return result
  }

  return {
    follow(said) {
      return serial(() => pass(said))
    },
  }
}

/**
 * The workbench's tidying of a change: a person who leaves, or who comes back,
 * keeps no domain (member-domains.json); one who leaves keeps no connection
 * (the vault) and nothing running (members/leave.ts). Each step is without effect done twice; a failure throws, and the
 * follower tries again.
 * @param options - the domains file and the vault, when the space has them.
 * @returns the tidying.
 */
export function workbenchTidying(options: {
  readonly domainsFile?: string
  readonly vault?: { removeMember(subject: string): Promise<number> }
  readonly connectionsRemoved?: (subject: string) => Promise<void>
  /** What a person who leaves started, stopped (members/leave.ts); throws when a part could not. */
  readonly leave?: (subject: string) => Promise<void>
}): (change: PendingChange) => Promise<void> {
  return async (change) => {
    if (change.after === null && options.leave !== undefined) await options.leave(change.subject)
    if (options.domainsFile !== undefined) await forgetMemberDomains(options.domainsFile, change.subject)
    if (change.after === null && options.vault !== undefined) {
      const removed = await options.vault.removeMember(change.subject)
      if (removed > 0) await options.connectionsRemoved?.(change.subject)
    }
  }
}
