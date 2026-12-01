/**
 * The notes of state.json, copied into the memory base once (memory phase 1,
 * note of 27/11 §5): the same id, so that a rerun doubles nothing; state.json
 * keeps them, never written again, so that the previous version reads them on
 * a rollback. Counted before and after: a copy that does not account for every
 * note stops the memory, said, never a silent gap.
 */
import type { MemoryNote } from '../core/index.ts'
import type { MemoryBase, MemoryDraft, MemoryReader } from './base.ts'

/** Why the copy did not account for every note. */
export class MemoryMigrationError extends Error {
  /** @param copied - the notes found in the base. @param total - the notes of state.json. */
  constructor(readonly copied: number, readonly total: number) {
    super(`the memory base holds ${copied} of the ${total} notes of state.json: the memory is stopped`)
    this.name = 'MemoryMigrationError'
  }
}

/**
 * @param note - a note of state.json. @param company - the space's company scope (its slug).
 * @returns it as a row, and who writes it: its author, in their own name.
 * team → company (audience viewer, no domain: read by every member, as today);
 * user → person, its author's; mission → person, its author's (a mission is private to whoever asked it).
 */
export function draftOf(note: MemoryNote, company: string): { readonly draft: MemoryDraft; readonly writer: MemoryReader } {
  const author = note.createdBy.trim().toLowerCase()
  const shared = note.scope === 'team'
  return {
    draft: {
      id: note.id,
      scope: shared ? { kind: 'company', id: company } : { kind: 'person', id: author },
      ...(shared ? { audience: { minRole: 'viewer' as const, domains: [] } } : {}),
      kind: note.kind,
      text: note.text,
      ...(note.source === undefined ? {} : { source: note.source }),
      createdBy: author,
      createdAt: note.createdAt,
    },
    writer: { actor: author, role: 'viewer' },
  }
}

/**
 * Copy the notes, then count them in the base, each read as its author would.
 * @param base - the memory base. @param notes - state.json's. @param company - the space's slug.
 * @returns how many were copied now, and how many were there already.
 * @throws MemoryMigrationError when a note is missing from the base after the copy.
 */
export async function migrateNotes(
  base: MemoryBase, notes: readonly MemoryNote[], company: string,
): Promise<{ readonly copied: number; readonly kept: number }> {
  let copied = 0
  let found = 0
  for (const note of notes) {
    const { draft, writer } = draftOf(note, company)
    const outcome = await base.as(writer, async (client) => {
      const inserted = await client.query(
        `INSERT INTO note (id, scope_kind, scope_id, min_role, domains, kind, text, source, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (id) DO NOTHING`,
        [draft.id, draft.scope.kind, draft.scope.id, draft.audience?.minRole ?? 'viewer', draft.audience?.domains ?? [],
          draft.kind, draft.text, draft.source === undefined ? null : JSON.stringify(draft.source), draft.createdBy, draft.createdAt],
      )
      const there = await client.query('SELECT 1 FROM note WHERE id = $1', [draft.id])
      return { inserted: inserted.rowCount === 1, there: there.rowCount === 1 }
    })
    if (outcome.inserted) copied += 1
    if (outcome.there) found += 1
  }
  if (found !== notes.length) throw new MemoryMigrationError(found, notes.length)
  return { copied, kept: found - copied }
}
