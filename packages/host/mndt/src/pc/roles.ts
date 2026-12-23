/** What the space's role table says of one member, as the members' PCs read it. */
import type { GrantSource } from '../policy.ts'
import { memberOf } from './registry.ts'

/**
 * - `held`: the member has a role.
 * - `absent`: a whole table, without them.
 * - `doubtful`: a table without them that may not be whole (nobody in it, no
 *   owner, or a row set aside). Their PCs are suspended, and nothing more ever
 *   comes of it.
 * - `unreadable`: no table. Nothing is served, nothing is suspended.
 */
export type RoleReading = 'held' | 'absent' | 'doubtful' | 'unreadable'

/** @param table - the role table as read. @param member - who. @returns what it says of them. */
export function roleReading(table: Awaited<ReturnType<GrantSource['grants']>>, member: string): RoleReading {
  if (!table.ok) return 'unreadable'
  if (table.grants.some(grant => memberOf(grant.subject) === memberOf(member))) return 'held'
  const whole = table.grants.some(grant => grant.role === 'owner') && (table.skipped?.length ?? 0) === 0
  return whole ? 'absent' : 'doubtful'
}
