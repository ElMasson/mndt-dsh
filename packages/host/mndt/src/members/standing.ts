/**
 * Whether a person still holds a role in the space, as the departure lot reads it:
 * one answer with three outcomes, everywhere a role decides to stop or to start.
 * - holds: everything goes on;
 * - gone: a sound table that does not name them: what they started stops, their tasks pause;
 * - unsure: the table cannot be read, is empty, has no owner, or names them on an
 *   invalid row: nothing is stopped and nothing is paused, but nothing new starts
 *   (a departure refused does no harm; a broken file is no departure).
 * Read on the raw table when the space keeps it in a file (members/ledger.ts presenceIn),
 * as the erasing does; otherwise on the grant source, without the rows it set aside.
 */
import { readFile } from 'node:fs/promises'
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import type { GrantSource, GrantTable } from '../policy.ts'
import { presenceIn } from './ledger.ts'

/** A person's standing in the space now. */
export type Standing =
  | { readonly kind: 'holds'; readonly role: Role }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unsure'; readonly reason: string }

/** What is said when nothing starts because the roles cannot be read. */
export const ROLES_UNREADABLE = 'Les rôles de cet espace ne peuvent pas être lus : rien ne démarre.'

/**
 * @param text - grants.json as read now (undefined: not readable). @param subject - the person.
 * @returns their standing, read on the raw rows.
 */
export function standingInFile(text: string | undefined, subject: string): Standing {
  const presence = presenceIn(text, subject.trim().toLowerCase())
  if (presence.kind === 'unsure') return { kind: 'unsure', reason: presence.reason }
  if (presence.kind === 'absent') return { kind: 'gone' }
  return presence.role === undefined ? { kind: 'unsure', reason: 'their row names no valid role' } : { kind: 'holds', role: presence.role }
}

/**
 * @param table - the grant source's table. @param subject - the person.
 * @returns their standing; a row set aside may be theirs: absent then is unsure.
 */
export function standingInTable(table: GrantTable, subject: string): Standing {
  if (!table.ok) return { kind: 'unsure', reason: table.reason }
  if (table.grants.length === 0) return { kind: 'unsure', reason: 'the role table is empty' }
  if (!table.grants.some(grant => grant.role === 'owner')) return { kind: 'unsure', reason: 'the role table has no owner' }
  const who = subject.trim().toLowerCase()
  const held = table.grants.filter(grant => grant.subject.trim().toLowerCase() === who)
  if (held.length > 0) {
    const order: readonly Role[] = ['viewer', 'operator', 'admin', 'owner']
    const role = held.reduce<Role>((best, grant) => (order.indexOf(grant.role) > order.indexOf(best) ? grant.role : best), 'viewer')
    return { kind: 'holds', role }
  }
  if ((table.skipped?.length ?? 0) > 0) return { kind: 'unsure', reason: 'a row of the role table is set aside: it may be theirs' }
  return { kind: 'gone' }
}

/**
 * @param source - the grant source. @param grantsFile - the raw table, when the space keeps one.
 * @returns a reader of a person's standing, read again at each call.
 */
export function standingReader(source: GrantSource, grantsFile?: string): (subject: string) => Promise<Standing> {
  if (grantsFile !== undefined && grantsFile !== '') {
    return async subject => standingInFile(await readFile(grantsFile, 'utf8').catch(() => undefined), subject)
  }
  return async subject => standingInTable(await source.grants(), subject)
}

/**
 * Whether a turn's author may have it start or go on (turns.ts authorHolds): their role holds
 * and writes (a Lecteur writes no more, members/rights.ts); undefined when the roles cannot say.
 * @param standing - the author's standing now.
 */
export function authorWrites(standing: Standing): boolean | undefined {
  return standing.kind === 'unsure' ? undefined : standing.kind === 'holds' && standing.role !== 'viewer'
}
