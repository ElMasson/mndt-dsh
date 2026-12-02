/**
 * The notes of state.json, copied into the memory base ONCE (memory phase 1,
 * note of 27/11 §5; C on #189): a marker in the base (note_import) says it was
 * done, and no later start copies anything again, so that an erasure is never
 * undone. The same ids; an erased one is never written back (the base refuses it).
 * Checked by count and by content (a fingerprint of every note, as each author
 * reads it back): a copy that does not account for every note leaves the memory
 * unavailable, said, and writes no marker. state.json keeps its notes for the
 * previous version (a rollback), except those an owner erased (WorkbenchService.forgetMemories).
 */
import { createHash } from 'node:crypto'
import type { MemoryNote } from '../core/index.ts'
import type { MemoryBase, MemoryDraft, MemoryReader, MemoryRow } from './base.ts'

/** Why the copy did not account for every note. */
export class MemoryMigrationError extends Error {
  /** @param found - the notes found as they were written. @param total - those to copy. @param why - count or content. */
  constructor(readonly found: number, readonly total: number, readonly why: 'count' | 'content') {
    super(`the memory base holds ${found} of the ${total} notes of state.json${why === 'content' ? ', not as they were written' : ''}: the memory is unavailable`)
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

/** @param row - a row of the base. @returns what the fingerprint reads of it. */
function readBack(row: Record<string, unknown>): MemoryRow {
  return {
    id: String(row.id), scope: { kind: row.scope_kind as MemoryRow['scope']['kind'], id: String(row.scope_id) },
    kind: row.kind as MemoryRow['kind'], text: String(row.text), createdBy: String(row.created_by), createdAt: '',
  }
}

/** @param rows - notes, as drafts or as read back. @returns their fingerprint, whatever their order. */
export function fingerprint(rows: readonly Pick<MemoryRow, 'id' | 'scope' | 'kind' | 'text' | 'createdBy'>[]): string {
  const lines = rows.map(row => [row.id, row.scope.kind, row.scope.id, row.kind, row.text, row.createdBy].join('\t')).sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

/** What the copy did. */
export type NotesImport =
  | { readonly state: 'done-before'; readonly notes: number; readonly at: string }
  | { readonly state: 'copied'; readonly notes: number; readonly erased: number }

/**
 * Copy the notes once, then check them by count and content, each read back as its author would.
 * @param base - the memory base. @param notes - state.json's. @param company - the space's slug.
 * @returns what was done.
 * @throws MemoryMigrationError when a note is missing or differs after the copy (no marker written).
 */
export async function importNotes(base: MemoryBase, notes: readonly MemoryNote[], company: string): Promise<NotesImport> {
  // The marker has no personal content and no row security: any reader sees it.
  const marker = await base.as({ actor: 'mndt-import' }, async client =>
    (await client.query<{ notes: number; at: Date }>('SELECT notes, at FROM note_import')).rows[0])
  if (marker !== undefined) return { state: 'done-before', notes: marker.notes, at: marker.at.toISOString() }
  const drafts = notes.map(note => draftOf(note, company))
  const erased = new Set<string>()
  const found: MemoryRow[] = []
  for (const { draft, writer } of drafts) {
    const row = await base.as(writer, async (client) => {
      if ((await client.query<{ erased: boolean }>('SELECT erased_id($1) AS erased', [draft.id])).rows[0]?.erased === true) return 'erased' as const
      await client.query(
        `INSERT INTO note (id, scope_kind, scope_id, min_role, domains, kind, text, source, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (id) DO NOTHING`,
        [draft.id, draft.scope.kind, draft.scope.id, draft.audience?.minRole ?? 'viewer', draft.audience?.domains ?? [],
          draft.kind, draft.text, draft.source === undefined ? null : JSON.stringify(draft.source), draft.createdBy, draft.createdAt],
      )
      return (await client.query('SELECT * FROM note WHERE id = $1', [draft.id])).rows[0] as Record<string, unknown> | undefined
    })
    if (row === 'erased') erased.add(draft.id)
    else if (row !== undefined) found.push(readBack(row))
  }
  // Every note not erased, found as its author reads it, with the very content it had.
  const wanted = drafts.map(({ draft }) => draft).filter(draft => !erased.has(draft.id))
  if (found.length !== wanted.length) throw new MemoryMigrationError(found.length, wanted.length, 'count')
  const digest = fingerprint(found)
  if (fingerprint(wanted) !== digest) throw new MemoryMigrationError(found.length, wanted.length, 'content')
  await base.as({ actor: 'mndt-import' }, client => client.query('INSERT INTO note_import (notes, digest) VALUES ($1, $2) ON CONFLICT (once) DO NOTHING', [found.length, digest]))
  return { state: 'copied', notes: found.length, erased: erased.size }
}
