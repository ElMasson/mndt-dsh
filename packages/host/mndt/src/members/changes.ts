/**
 * The members' changes followed by the workbench (contrat-membres.md, C on #233).
 *
 * The only source is the ledger the members service writes (members/ledger.ts), that
 * the workbench mounts read-only: each change it applied, with its id, its person and
 * its author. A difference seen in the role table is never a change: a person missing
 * from it without a removal in the ledger (an invalid row, a table edited by hand) has
 * no access, is said once, and nothing of theirs is erased.
 *
 * First, whoever holds no role in the table read now has what they started stopped
 * (turns, tasks, computer: members/leave.ts), once, a removal or not: it is reversible.
 *
 * Then, for each applied change not yet followed, in the ledger's order:
 * - its journal line, once (by its id: a line already in the journal is not written again);
 * - a person who arrives starts with no domain (member-domains.json);
 * - a person who leaves: only when the ledger's last word on them is this removal, the
 *   ledger reads whole, and the raw table (every row, before any check of validity)
 *   is readable, not empty, has an owner and does not name them. Then their domains
 *   are cleared and their connections erased, the vault checking all of it again under
 *   its own lock (no connection made meanwhile is lost). Someone who came back: nothing
 *   is erased. A table that cannot say: tried again at the next pass.
 *
 * member-changes.json, beside the state, keeps only how far the following went: the ids
 * done, and the absences already said. Lost or edited, it never makes anything erased:
 * every removal is checked again as above, the journal is not doubled (ids), and only
 * the clearing of domains at an arrival is skipped (it would clear domains given since).
 */
import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { forgetMemberDomains } from '../memory/domains.ts'
import type { GrantSource } from '../policy.ts'
import type { LedgerChange } from './ledger.ts'
import { presenceIn, readLedger } from './ledger.ts'
import { standingInFile } from './standing.ts'
import type { Standing } from './standing.ts'
import type { Stopping } from './leave.ts'

/** How far the following went. */
interface Progress {
  readonly done: readonly string[]
  /** The people found missing without a removal, already said. */
  readonly said: readonly string[]
  /** Who held a role at the last pass. */
  readonly seen: readonly string[]
  /** The people without a role whose turns, missions and tasks were stopped. */
  readonly stopped?: readonly string[]
  /** The people without a role whose computer was turned off. */
  readonly off?: readonly string[]
  /** The people who left whose cards that engaged them alone were closed. */
  readonly closed?: readonly string[]
}

/**
 * Whether a removal may erase now: gone; back (a later addition applied, or the table
 * names them: the removal is closed); unsure (cannot tell now: asked again, never closed).
 */
export type Verdict = 'gone' | 'back' | 'unsure'

/** A verdict, with why when it is no erasing. */
type Gone = { readonly verdict: 'gone' } | { readonly verdict: 'back' | 'unsure'; readonly why: string }

/** Asked again under the vault's lock, just before erasing. */
export type StillGone = () => Promise<Verdict>

export interface MemberChangesOptions {
  /** changes.jsonl, in the members' folder (read-only here). */
  readonly ledgerFile: string
  /** grants.json, in the same folder, read raw. */
  readonly grantsFile: string
  /** The table as the API reads it: who holds a role now. */
  readonly grants: GrantSource
  /** member-changes.json, beside the state: the progress alone. */
  readonly file: string
  /** Journal one change; without effect when its id is already in the journal. */
  readonly journal: (change: LedgerChange) => Promise<void>
  /**
   * Stop what a person without a role started (members/leave.ts): reversible, so it follows
   * any loss of role, removal or not, at once when the gateway names them. The table is read
   * again just before each stop, and only what started before that reading is stopped; the
   * work of everyone first, then the computers. A part that throws is tried again next pass.
   */
  readonly stop?: Stopping
  /** The clock of `Stopping.work`'s `before` (tests). Default: performance.now(). */
  readonly clock?: () => number
  /** Clear a person's domains (member-domains.json). */
  readonly clearDomains?: (subject: string) => Promise<void>
  /**
   * Erase what a person who left holds (their connections), asking `stillGone` again under
   * its own lock. Throws when it could not: tried again.
   * @returns erased, back (closed without erasing), or unsure (asked again at the next pass).
   */
  readonly erase?: (subject: string, stillGone: StillGone) => Promise<'erased' | 'back' | 'unsure'>
  /** Whether a person still has connections (the vault), for `unerased`. */
  readonly holds?: (subject: string) => Promise<boolean>
  readonly warn: (line: string) => void
}

/** What the following did for one person's last change: followed, still to follow, or nothing new. */
export type Followed = 'done' | 'pending' | 'none'

export interface MemberChanges {
  /**
   * Follow every applied change not yet followed.
   * @param said - the person the gateway names, to answer for.
   * @returns where that person's last change stands, when given.
   */
  follow(said?: { readonly subject: string }): Promise<Followed>
  /**
   * The people without a role whose things are not erased: an absence without removal
   * already said, a removal not yet followed, or connections still held. The page offers
   * to remove them again (the members service then records the removal).
   */
  unerased(): Promise<readonly string[]>
}

/** @returns the last applied change of a person, if any. */
function lastApplied(changes: readonly LedgerChange[], subject: string): LedgerChange | undefined {
  let last: LedgerChange | undefined
  for (const change of changes) if (change.subject === subject && change.state === 'applied') last = change
  return last
}

/** @param value - parsed JSON. @returns the progress, or undefined when it is not one. */
function progressOf(value: unknown): Progress | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { done, said, seen, stopped, off, closed } = value as {
    done?: unknown
    said?: unknown
    seen?: unknown
    stopped?: unknown
    off?: unknown
    closed?: unknown
  }
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every(item => typeof item === 'string')
  if (!strings(done) || !strings(said) || !strings(seen)) return undefined
  return {
    done, said, seen, ...(strings(stopped) ? { stopped } : {}), ...(strings(off) ? { off } : {}), ...(strings(closed) ? { closed } : {}),
  }
}

/**
 * @param options - the ledger, the table, the progress file and what to do.
 * @returns the follower; one pass at a time.
 */
export function createMemberChanges(options: MemberChangesOptions): MemberChanges {
  let line: Promise<unknown> = Promise.resolve()
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = line.then(work, work)
    line = next.catch(() => undefined)
    return next
  }

  const write = async (progress: Progress): Promise<void> => {
    const next = `${options.file}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(next, `${JSON.stringify(progress)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(next, options.file)
  }

  /**
   * Read again, now: the ledger whole, its last word on the person this removal, the raw
   * table not naming them and able to say so.
   * @returns whether their things may be erased, or why not.
   */
  const gone = async (change: LedgerChange): Promise<Gone> => {
    const ledger = await readLedger(options.ledgerFile)
    if (!ledger.ok) return { verdict: 'unsure', why: `the ledger cannot be read (${ledger.reason})` }
    if (ledger.damaged > 0) return { verdict: 'unsure', why: `${ledger.damaged} line(s) of the ledger cannot be read` }
    const index = ledger.changes.findIndex(candidate => candidate.id === change.id)
    if (index < 0) return { verdict: 'unsure', why: 'the removal is no longer in the ledger' }
    const later = ledger.changes.slice(index + 1).filter(candidate => candidate.subject === change.subject)
    // A later change applied closes this removal (its own removal, if any, is followed in its turn);
    // one still « intended » only suspends it: it may yet end « abandoned ».
    if (later.some(candidate => candidate.state === 'applied')) return { verdict: 'back', why: 'a later change of theirs was applied' }
    if (later.some(candidate => candidate.state === 'intended')) return { verdict: 'unsure', why: 'a later change of theirs is under way' }
    const presence = presenceIn(await readFile(options.grantsFile, 'utf8').catch(() => undefined), change.subject)
    if (presence.kind === 'present') return { verdict: 'back', why: 'the role table names them' }
    if (presence.kind === 'unsure') return { verdict: 'unsure', why: presence.reason }
    return { verdict: 'gone' }
  }

  const pass = async (said?: { readonly subject: string }): Promise<Followed> => {
    const text = await readFile(options.file, 'utf8').catch((error: unknown) => ((error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null))
    let progress: Progress | undefined
    try { progress = text === undefined || text === null ? undefined : progressOf(JSON.parse(text)) } catch { progress = undefined }
    // Lost or not readable: every change is followed again, safely (see the head comment).
    const recovering = progress === undefined
    if (recovering && text !== undefined) options.warn(`mndt members: ${options.file} is not readable: every change is checked again, nothing is erased without a removal`)
    const done = new Set(progress?.done ?? [])
    const ledger = await readLedger(options.ledgerFile)
    if (!ledger.ok) {
      options.warn(`mndt members: the changes' ledger ${options.ledgerFile} cannot be read (${ledger.reason}): nothing followed`)
      return said === undefined ? 'none' : 'pending'
    }
    if (ledger.damaged > 0) options.warn(`mndt members: ${ledger.damaged} line(s) of ${options.ledgerFile} cannot be read: nothing is erased until it is repaired`)
    let state: Progress = {
      done: [...done], said: progress?.said ?? [], seen: progress?.seen ?? [], stopped: progress?.stopped ?? [], off: progress?.off ?? [],
      closed: progress?.closed ?? [],
    }
    // First what is reversible: whoever is gone (a sound table that does not name them)
    // stops. Unsure (members/standing.ts: unreadable, empty, no owner, an invalid row of
    // theirs) stops nobody; nothing new starts anyway (turns.ts, task-runs.ts).
    const table = await options.grants.grants()
    if (options.stop !== undefined) {
      const stop = options.stop
      const clock = options.clock ?? (() => performance.now())
      const standing = async (subject: string): Promise<Standing> =>
        standingInFile(await readFile(options.grantsFile, 'utf8').catch(() => undefined), subject)
      const named = new Set([
        ...state.seen, ...(state.stopped ?? []), ...(state.off ?? []), ...(state.closed ?? []),
        ...ledger.changes.filter(change => change.state === 'applied').map(change => change.subject),
      ])
      if (said !== undefined) named.add(said.subject.trim().toLowerCase())
      const stopped = new Set(state.stopped ?? [])
      const off = new Set(state.off ?? [])
      const closed = new Set(state.closed ?? [])
      const unsure = new Set<string>()
      // The work of everyone first: a slow computer never delays another person's stop.
      for (const subject of named) {
        // Taken before the reading: whatever started after it passed its own role check later.
        const before = clock()
        const now = await standing(subject)
        // A Lecteur writes no more (members/rights.ts): their work stops as at a departure,
        // nothing of theirs is closed nor erased. Back to Opérateur: nothing reopens.
        if (now.kind === 'holds' && now.role !== 'viewer') {
          stopped.delete(subject)
          off.delete(subject)
          closed.delete(subject)
          continue
        }
        if (now.kind === 'unsure') {
          unsure.add(subject)
          continue
        }
        if (!stopped.has(subject)) {
          try {
            await stop.work(subject, before, now.kind === 'holds' ? 'viewer' : 'gone')
            stopped.add(subject)
          } catch (error) {
            options.warn(`mndt members: what ${subject} started could not all be stopped (${error instanceof Error ? error.message : 'error'}): tried again`)
          }
        }
        // Gone (a Lecteur keeps theirs): their cards that engaged them alone close, once.
        if (now.kind === 'gone' && stop.cards !== undefined && !closed.has(subject)) {
          try {
            await stop.cards(subject)
            closed.add(subject)
          } catch (error) {
            options.warn(`mndt members: the cards of ${subject} could not be closed (${error instanceof Error ? error.message : 'error'}): tried again`)
          }
        }
      }
      state = { ...state, stopped: [...stopped], off: [...off], closed: [...closed] }
      if (unsure.size > 0) options.warn(`mndt members: the roles cannot be read: nobody is stopped (${unsure.size} person(s) left as they are)`)
      if (stop.computer !== undefined) {
        // Kept before the computers: a restart in between stops the work no more, only what is left.
        await write(state).catch(() => undefined)
        for (const subject of stopped) {
          if (off.has(subject)) continue
          // Read again just before: a person put back meanwhile keeps their computer.
          const now = await standing(subject)
          if (now.kind !== 'gone' && !(now.kind === 'holds' && now.role === 'viewer')) {
            if (now.kind === 'holds') stopped.delete(subject)
            continue
          }
          try {
            await stop.computer(subject)
            off.add(subject)
          } catch (error) {
            options.warn(`mndt members: the computer of ${subject} could not be stopped (${error instanceof Error ? error.message : 'error'}): tried again`)
          }
        }
        state = { ...state, stopped: [...stopped], off: [...off], closed: [...closed] }
      }
    }
    for (const change of ledger.changes) {
      if (change.state !== 'applied' || done.has(change.id)) continue
      try {
        await options.journal(change)
        if (change.after === null) {
          const check = await gone(change)
          if (check.verdict === 'unsure') {
            options.warn(`mndt members: the removal of ${change.subject} (${change.id}) waits: ${check.why}; nothing erased`)
            continue
          }
          if (check.verdict === 'gone') {
            await options.clearDomains?.(change.subject)
            const erased = await options.erase?.(change.subject, async () => (await gone(change)).verdict)
            // Unsure under the vault's lock: asked again at the next pass, never taken as done.
            if (erased === 'unsure') {
              options.warn(`mndt members: the removal of ${change.subject} (${change.id}) waits: unsure under the vault's lock; nothing erased`)
              continue
            }
          }
        } else if (change.before === null && !recovering) {
          await options.clearDomains?.(change.subject)
        }
        done.add(change.id)
        state = { ...state, done: [...done] }
        await write(state)
      } catch (error) {
        options.warn(`mndt members: the change of ${change.subject} (${change.id}) is not fully followed yet (${error instanceof Error ? error.name : 'error'}): tried again`)
      }
    }
    // Who lost their role without a removal: said once, nothing erased. Only on a sound
    // table: an empty one, or one without an owner, says nothing of anyone.
    const sound = standingInFile(await readFile(options.grantsFile, 'utf8').catch(() => undefined), '\u0000').kind !== 'unsure'
    if (table.ok && sound) {
      const now = new Set(table.grants.map(grant => grant.subject.trim().toLowerCase()))
      const missing = state.seen.filter(subject => !now.has(subject) && lastApplied(ledger.changes, subject)?.after !== null)
      const fresh = missing.filter(subject => !state.said.includes(subject))
      for (const subject of fresh) {
        options.warn(`mndt members: ${subject} holds no role any more, without a removal from the page (an invalid row? a table edited by hand?): no access, nothing of theirs erased`)
      }
      // Said until back, or until a removal of theirs is followed (then nothing of theirs is left).
      const followed = (subject: string): boolean => {
        const last = lastApplied(ledger.changes, subject)
        return last?.after === null && done.has(last.id)
      }
      state = { ...state, said: [...state.said.filter(subject => !now.has(subject) && !followed(subject)), ...fresh], seen: [...now] }
      await write(state).catch((error: unknown) => { options.warn(`mndt members: ${options.file} could not be written (${error instanceof Error ? error.name : 'error'})`) })
    }
    if (said === undefined) return 'none'
    const who = said.subject.trim().toLowerCase()
    const last = lastApplied(ledger.changes, who)
    if (last === undefined) return 'none'
    return done.has(last.id) ? 'done' : 'pending'
  }

  const unerased = async (): Promise<readonly string[]> => {
    const table = await options.grants.grants()
    if (!table.ok) return []
    const now = new Set(table.grants.map(grant => grant.subject.trim().toLowerCase()))
    const text = await readFile(options.file, 'utf8').catch(() => undefined)
    let progress: Progress | undefined
    try { progress = text === undefined ? undefined : progressOf(JSON.parse(text)) } catch { progress = undefined }
    const done = new Set(progress?.done ?? [])
    const ledger = await readLedger(options.ledgerFile)
    const changes = ledger.ok ? ledger.changes : []
    const known = new Set([...(progress?.said ?? []), ...(progress?.seen ?? []), ...changes.map(change => change.subject)])
    const found: string[] = []
    for (const subject of known) {
      if (now.has(subject)) continue
      const last = lastApplied(changes, subject)
      const notFollowed = last?.after === null && !done.has(last.id)
      const saidOnce = (progress?.said ?? []).includes(subject)
      if (notFollowed || saidOnce || (await options.holds?.(subject).catch(() => false)) === true) found.push(subject)
    }
    return found.sort()
  }

  return {
    follow(said) {
      return serial(() => pass(said))
    },
    unerased() {
      return serial(unerased)
    },
  }
}

/**
 * The workbench's erasing of a person who left: their domains and their connections.
 * @param options - the domains file and the vault, when the space has them.
 * @returns the clearing of domains and the erasing, for createMemberChanges.
 */
export function workbenchTidying(options: {
  readonly domainsFile?: string
  readonly vault?: {
    eraseMember(subject: string, check: StillGone): Promise<{ readonly outcome: 'erased'; readonly files: number } | { readonly outcome: 'back' | 'unsure' }>
    holdsAny(subject: string): Promise<boolean>
  }
  readonly connectionsRemoved?: (subject: string) => Promise<void>
}): Pick<MemberChangesOptions, 'clearDomains' | 'erase' | 'holds'> {
  const { domainsFile, vault } = options
  return {
    ...(domainsFile === undefined ? {} : { clearDomains: async (subject: string) => { await forgetMemberDomains(domainsFile, subject) } }),
    ...(vault === undefined
      ? {}
      : {
        erase: async (subject: string, stillGone: StillGone) => {
          const erased = await vault.eraseMember(subject, stillGone)
          if (erased.outcome !== 'erased') return erased.outcome
          if (erased.files > 0) await options.connectionsRemoved?.(subject)
          return 'erased' as const
        },
        holds: (subject: string) => vault.holdsAny(subject),
      }),
  }
}
