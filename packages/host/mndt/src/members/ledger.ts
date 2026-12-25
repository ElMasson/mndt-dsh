/**
 * The members' changes ledger (members/changes.jsonl): written by the members service
 * alone, read by the workbench, which mounts the members' folder read-only.
 *
 * Each accepted change is two lines. First « intended » (its id, the person, the author,
 * the time, the role before and after), synced before the role table is written. Then
 * « applied » once the table holds it, or « abandoned » when it could not be written.
 * An « intended » line left alone by a stop is settled from the table at the service's
 * next start (settleIntended): never a removal the table does not hold, never a removal
 * the table holds that the ledger forgets.
 *
 * A last line cut by a stop is ignored when read, and taken off before the next line is
 * written: it never swallows it, nor becomes a damaged line in the middle. A damaged line
 * in the middle is counted: the workbench then erases nothing, and says so.
 */
import { randomBytes } from 'node:crypto'
import { open, readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { asRole } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'

/** One accepted change, as the ledger says it. */
export interface LedgerChange {
  readonly id: string
  readonly subject: string
  readonly actor: string
  readonly at: string
  readonly before: Role | null
  readonly after: Role | null
  /** « intended » until the table is known to hold it (« applied ») or not (« abandoned »). */
  readonly state: 'intended' | 'applied' | 'abandoned'
}

/** The ledger as read. */
export type LedgerRead =
  | { readonly ok: true; readonly changes: readonly LedgerChange[]; readonly damaged: number }
  | { readonly ok: false; readonly reason: string }

/** @returns a new change id. */
export const newChangeId = (now: number): string => `chg_${now.toString(36)}_${randomBytes(6).toString('hex')}`

const ID = /^chg_[0-9a-z]+_[0-9a-f]{12}$/

/** @param value - a role or null. @returns it, or undefined when it is neither. */
const roleOrNull = (value: unknown): Role | null | undefined => (value === null ? null : asRole(value))

/**
 * @param file - changes.jsonl.
 * @returns every change in the order written, and how many lines in the middle could not be read.
 */
export async function readLedger(file: string): Promise<LedgerRead> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, changes: [], damaged: 0 }
    return { ok: false, reason: (error as NodeJS.ErrnoException).code ?? 'unreadable' }
  }
  const lines = text.split('\n')
  // The part after the last newline is a line a stop cut short (or nothing): never read.
  lines.pop()
  const byId = new Map<string, LedgerChange>()
  const order: string[] = []
  let damaged = 0
  for (const line of lines) {
    if (line.trim() === '') continue
    let entry: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
      entry = parsed as Record<string, unknown>
    } catch {
      damaged += 1
      continue
    }
    const id = entry.id
    if (typeof id !== 'string' || !ID.test(id)) { damaged += 1; continue }
    if (entry.state === 'intended') {
      const { subject, actor, at } = entry
      const before = roleOrNull(entry.before)
      const after = roleOrNull(entry.after)
      if (typeof subject !== 'string' || typeof actor !== 'string' || typeof at !== 'string' || before === undefined || after === undefined || byId.has(id)) {
        damaged += 1
        continue
      }
      byId.set(id, { id, subject: subject.trim().toLowerCase(), actor, at, before, after, state: 'intended' })
      order.push(id)
    } else if (entry.state === 'applied' || entry.state === 'abandoned') {
      const known = byId.get(id)
      if (known === undefined || known.state !== 'intended') { damaged += 1; continue }
      byId.set(id, { ...known, state: entry.state })
    } else {
      damaged += 1
    }
  }
  return { ok: true, changes: order.map(id => byId.get(id) as LedgerChange), damaged }
}

/**
 * Append one line and sync it. A line a previous stop cut short is closed first, so it
 * never swallows this one.
 * @param file - changes.jsonl. @param entry - the line.
 */
export async function appendLedger(file: string, entry: Readonly<Record<string, unknown>>): Promise<void> {
  const existed = await stat(file).then(() => true, () => false)
  const handle = await open(file, 'a+', 0o600)
  try {
    const { size } = await handle.stat()
    if (size > 0) {
      const last = Buffer.alloc(1)
      await handle.read(last, 0, 1, size - 1)
      if (last.toString('utf8') !== '\n') {
        // A line a stop cut short was never synced whole: its change never went further
        // (an « intended » cut short: the table was not written; an « applied » cut short:
        // its « intended » is settled from the table). It is taken off, so it never
        // becomes a damaged line in the middle.
        const whole = await handle.readFile()
        await handle.truncate(whole.lastIndexOf(0x0a) + 1)
      }
    }
    await handle.appendFile(`${JSON.stringify(entry)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  if (!existed) {
    const folder = await open(dirname(file), 'r')
    try { await folder.sync() } finally { await folder.close() }
  }
}

/** What the raw role table says of one person, before any check of its rows. */
export type Presence =
  | { readonly kind: 'present'; readonly role: Role | undefined }
  | { readonly kind: 'absent' }
  /** Nothing may be concluded: the table cannot be read, is empty, has no owner, or a row names nobody readable. */
  | { readonly kind: 'unsure'; readonly reason: string }

/**
 * Whether the raw table names a person: every row as written, before any filter of
 * validity, its subject compared whole once trimmed and in lower case.
 * @param text - grants.json as read, or undefined when it could not be.
 * @param subject - lower case.
 * @returns present (with the row's role when it is one), absent, or unsure.
 */
export function presenceIn(text: string | undefined, subject: string): Presence {
  if (text === undefined) return { kind: 'unsure', reason: 'the role table cannot be read' }
  let rows: unknown
  try {
    rows = (JSON.parse(text) as { grants?: unknown } | null)?.grants
  } catch {
    return { kind: 'unsure', reason: 'the role table is not JSON' }
  }
  if (!Array.isArray(rows)) return { kind: 'unsure', reason: 'the role table has no list of rows' }
  if (rows.length === 0) return { kind: 'unsure', reason: 'the role table is empty' }
  let owner = false
  let found: { readonly role: Role | undefined } | undefined
  for (const [index, row] of rows.entries()) {
    const named = typeof row === 'object' && row !== null ? (row as { subject?: unknown }).subject : undefined
    if (typeof named !== 'string' || named.trim() === '') return { kind: 'unsure', reason: `row ${index + 1} names nobody readable` }
    const role = asRole((row as { role?: unknown }).role)
    if (role === 'owner') owner = true
    if (named.trim().toLowerCase() === subject && found === undefined) found = { role }
  }
  if (!owner) return { kind: 'unsure', reason: 'the role table has no owner' }
  return found === undefined ? { kind: 'absent' } : { kind: 'present', role: found.role }
}

/**
 * How a change the ledger left « intended » ended, read from the table.
 * @param change - the change. @param text - grants.json as read now.
 * @returns applied, abandoned, or undefined when the table cannot say (it stays pending).
 */
export function settledFrom(change: LedgerChange, text: string | undefined): 'applied' | 'abandoned' | undefined {
  const presence = presenceIn(text, change.subject)
  if (presence.kind === 'unsure') return undefined
  if (change.after === null) return presence.kind === 'absent' ? 'applied' : 'abandoned'
  return presence.kind === 'present' && presence.role === change.after ? 'applied' : 'abandoned'
}
