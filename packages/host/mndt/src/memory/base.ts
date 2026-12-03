/**
 * The memory base (memory phase 1): PostgreSQL, the scopes held by the base
 * itself (deploy/memory/migrations). The workbench connects as mndt_app alone:
 * every read and write a transaction whose settings name its reader. The
 * migrations are mndt_owner's, in a one-shot container (deploy/memory/migrate.mjs);
 * the owner's password is never the workbench's (C on #189).
 */
import { readFileSync } from 'node:fs'
import pg from 'pg'

/** A rank of the role table, as the base compares them. */
export type MemoryRole = 'viewer' | 'operator' | 'admin' | 'owner'
/** The scopes a row can have. */
export type MemoryScopeKind = 'person' | 'group' | 'company' | 'agent'

/**
 * Who reads or writes, as one transaction's settings: the person it is for, the
 * channels they are a member of, the agent of the turn, their role and their
 * domains. Whatever is absent reads nothing.
 */
export interface MemoryReader {
  readonly actor: string
  readonly groups?: readonly string[]
  readonly agent?: string
  readonly role?: MemoryRole
  readonly domains?: readonly string[]
}

/** A note, as the base keeps it. */
export interface MemoryRow {
  readonly id: string
  readonly scope: { readonly kind: MemoryScopeKind; readonly id: string }
  readonly audience?: { readonly minRole: MemoryRole; readonly domains: readonly string[] }
  readonly kind: 'fact' | 'decision' | 'preference'
  readonly text: string
  readonly source?: unknown
  readonly createdBy: string
  readonly createdAt: string
  readonly validTo?: string
  readonly supersededBy?: string
}

/** What a note is written with: its id is the caller's (an existing note keeps its own). */
export type MemoryDraft = Omit<MemoryRow, 'createdAt' | 'validTo' | 'supersededBy'> & { readonly createdAt?: string }

/** Where the base is, and the two passwords. */
export interface MemoryBaseOptions {
  readonly host: string
  readonly port?: number
  readonly database?: string
  readonly appPassword: string
  /** The operator's log: a connection of the pool lost, said (never an unhandled error). */
  readonly warn?: (line: string) => void
  /** How many connections at most (4; a test takes 1, to be served the same one again). */
  readonly max?: number
}

/** A value of a list setting (a channel's id, a domain): never the list's separator. */
export const ITEM = /^[A-Za-z0-9_.@-]{1,128}$/

/** A refusal of the base's rules, by code: its words are the host's, the base's go to the log. */
export class MemoryRefusal extends Error {
  readonly code: 'not-allowed' | 'not-found' | 'invalid'
  /** @param code - its code. @param message - the host's words. */
  constructor(code: MemoryRefusal['code'], message: string) {
    super(message)
    this.name = 'MemoryRefusal'
    this.code = code
  }
}

/** @param row - a row of the base. @returns the note. */
function noteOf(row: Record<string, unknown>): MemoryRow {
  const kind = row.scope_kind as MemoryScopeKind
  const date = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString()
  return {
    id: String(row.id),
    scope: { kind, id: String(row.scope_id) },
    ...(kind === 'company' ? { audience: { minRole: row.min_role as MemoryRole, domains: row.domains as string[] } } : {}),
    kind: row.kind as MemoryRow['kind'],
    text: String(row.text),
    ...(row.source === null || row.source === undefined ? {} : { source: row.source }),
    createdBy: String(row.created_by),
    createdAt: date(row.created_at),
    ...(row.valid_to === null || row.valid_to === undefined ? {} : { validTo: date(row.valid_to) }),
    ...(row.superseded_by === null || row.superseded_by === undefined ? {} : { supersededBy: String(row.superseded_by) }),
  }
}

/** @param path - a password's file. @returns its first line. */
export function passwordFrom(path: string): string {
  const value = readFileSync(path, 'utf8').split('\n')[0]?.trim() ?? ''
  if (value === '') throw new Error(`the memory base's password file ${path} is empty`)
  return value
}

export class MemoryBase {
  readonly #app: pg.Pool

  /** @param options - where the base is, the application's password, the operator's log. */
  constructor(options: MemoryBaseOptions) {
    this.#app = new pg.Pool({
      host: options.host, port: options.port ?? 5432, database: options.database ?? 'mndt',
      user: 'mndt_app', password: options.appPassword, max: options.max ?? 4, connectionTimeoutMillis: 5000,
    })
    // An idle connection that dies is the pool's to replace, said in the operator's log.
    this.#app.on('error', (error: Error & { code?: string }) => { options.warn?.(`mndt memory: a connection to the base was lost (${error.code ?? error.name})`) })
  }

  /**
   * @returns a connection of the pool, listened to while it is out: a connection
   * the base drops while in use emits its error here, never as an unhandled one
   * (the pool listens to idle ones only); its query rejects, and the caller says it.
   */
  async #checkout(): Promise<pg.PoolClient & { done: (broken?: boolean) => void }> {
    const client = await this.#app.connect()
    const ignore = (): void => undefined
    client.on('error', ignore)
    return Object.assign(client, {
      // A connection whose transaction could not be closed is destroyed, never handed to the next reader.
      done: (broken = false) => { client.off('error', ignore); client.release(broken ? true : undefined) },
    })
  }

  /** @returns the schema's version, as the migrations left it (0 before any). */
  async version(): Promise<number> {
    const client = await this.#checkout()
    try {
      const row = await client.query<{ v: number | null }>('SELECT max(version) AS v FROM migration').catch((error: { code?: string }) => {
        if (error.code === '42P01') return { rows: [{ v: null }] }
        throw error
      })
      return row.rows[0]?.v ?? 0
    } finally {
      client.done()
    }
  }

  /**
   * One transaction as the application, its settings naming its reader.
   * @param reader - who reads or writes. @param work - what it does.
   * @returns its result.
   */
  async as<T>(reader: MemoryReader, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    for (const item of [...(reader.groups ?? []), ...(reader.domains ?? [])]) {
      if (!ITEM.test(item)) throw new MemoryRefusal('invalid', `not a channel nor a domain: ${item}`)
    }
    const client = await this.#checkout()
    let broken = false
    try {
      await client.query('BEGIN')
      await client.query(
        `SELECT set_config('mndt.actor', $1, true), set_config('mndt.groups', $2, true), set_config('mndt.agent', $3, true),
                set_config('mndt.role', $4, true), set_config('mndt.domains', $5, true)`,
        [reader.actor.trim().toLowerCase(), (reader.groups ?? []).join(','), reader.agent ?? '', reader.role ?? '', (reader.domains ?? []).join(',')],
      )
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { broken = true })
      throw error
    } finally {
      client.done(broken)
    }
  }

  /**
   * @param reader - who reads. @param filter - a scope, words (French full text), a bound.
   * @returns the valid notes the reader may read, the most relevant first, then the latest.
   */
  notes(
    reader: MemoryReader, filter: { readonly scope?: MemoryScopeKind; readonly q?: string; readonly limit?: number } = {},
  ): Promise<MemoryRow[]> {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500))
    return this.as(reader, async (client) => {
      const q = filter.q?.trim() ?? ''
      const rows = await client.query(
        `SELECT * FROM note
          WHERE valid_to IS NULL AND ($1::text IS NULL OR scope_kind = $1)
            AND ($2 = '' OR search @@ websearch_to_tsquery('french', $2))
          ORDER BY CASE WHEN $2 = '' THEN 0 ELSE ts_rank(search, websearch_to_tsquery('french', $2)) END DESC, created_at DESC, id
          LIMIT $3`,
        [filter.scope ?? null, q, limit],
      )
      return rows.rows.map(noteOf)
    })
  }

  /**
   * Write a note in the reader's name: the base refuses it beyond their rights
   * (another person's scope, a channel they are not in, an audience above them).
   * @param reader - who writes. @param draft - the note. @returns it, as kept.
   */
  async write(reader: MemoryReader, draft: MemoryDraft): Promise<MemoryRow> {
    try {
      return await this.as(reader, async (client) => {
        const row = await client.query(
          `INSERT INTO note (id, scope_kind, scope_id, min_role, domains, kind, text, source, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now())) RETURNING *`,
          [
            draft.id, draft.scope.kind, draft.scope.id, draft.audience?.minRole ?? 'viewer', draft.audience?.domains ?? [],
            draft.kind, draft.text, draft.source === undefined ? null : JSON.stringify(draft.source),
            draft.createdBy.trim().toLowerCase(), draft.createdAt ?? null,
          ],
        )
        return noteOf(row.rows[0] as Record<string, unknown>)
      })
    } catch (error) {
      throw refusalOf(error)
    }
  }

  /**
   * Erase a note for good, an owner's (RGPD): any note, read by them or not, and
   * the whole chain of notes that replaced one another (erase_note, owned by
   * mndt_eraser, which never sees a note's content). Their ids and dates are
   * kept, never their content.
   * @param reader - the owner. @param id - the note. @returns how many notes went (0: no such note).
   */
  async erase(reader: MemoryReader, id: string): Promise<number> {
    try {
      return await this.as(reader, async client => Number((await client.query<{ n: number }>('SELECT erase_note($1) AS n', [id])).rows[0]?.n ?? 0))
    } catch (error) {
      throw refusalOf(error)
    }
  }

  /** @param reader - who reads. @param id - a note. @returns it, when valid and theirs to read; else undefined. */
  async note(reader: MemoryReader, id: string): Promise<MemoryRow | undefined> {
    const row = await this.as(reader, async client => (await client.query('SELECT * FROM note WHERE id = $1 AND valid_to IS NULL', [id])).rows[0])
    return row === undefined ? undefined : noteOf(row as Record<string, unknown>)
  }

  /**
   * Whether the reader could write this note, as the base's own rule says
   * (writable(): readable to them, in their name, never a domain they lack), without
   * writing it: who may approve a memory card (B's canApprove).
   * @param reader - who would write it. @param draft - the note.
   */
  canWrite(reader: MemoryReader, draft: Pick<MemoryDraft, 'scope' | 'audience' | 'createdBy'>): Promise<boolean> {
    return this.as(reader, async client => (await client.query<{ ok: boolean }>('SELECT writable($1, $2, $3, $4, $5) AS ok', [
      draft.scope.kind, draft.scope.id, draft.audience?.minRole ?? 'viewer', draft.audience?.domains ?? [], draft.createdBy.trim().toLowerCase(),
    ])).rows[0]?.ok === true)
  }

  /**
   * Move a note: a new note under the new scope, the old one invalidated
   * (superseded_by), in one transaction, under the base's rules: the old one is
   * invalidated by its author alone, and the new one written where they may write.
   * @param reader - its author. @param id - the note. @param target - the new note's id, scope, audience.
   * @returns the new note, or undefined when the reader reads no valid note of that id.
   */
  async replace(reader: MemoryReader, id: string, target: Pick<MemoryDraft, 'id' | 'scope' | 'audience'>): Promise<MemoryRow | undefined> {
    try {
      return await this.as(reader, async (client) => {
        const old = (await client.query('SELECT * FROM note WHERE id = $1 AND valid_to IS NULL', [id])).rows[0] as Record<string, unknown> | undefined
        if (old === undefined) return undefined
        const row = await client.query(
          `INSERT INTO note (id, scope_kind, scope_id, min_role, domains, kind, text, source, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
          [target.id, target.scope.kind, target.scope.id, target.audience?.minRole ?? 'viewer', target.audience?.domains ?? [],
            old.kind, old.text, old.source === null ? null : JSON.stringify(old.source), reader.actor.trim().toLowerCase()],
        )
        const moved = await client.query('UPDATE note SET valid_to = now(), superseded_by = $2 WHERE id = $1', [id, target.id])
        if (moved.rowCount !== 1) throw new MemoryRefusal('not-allowed', 'cette note sort de vos droits')
        return noteOf(row.rows[0] as Record<string, unknown>)
      })
    } catch (error) {
      throw refusalOf(error)
    }
  }

  /** @param reader - an owner. @returns the ids erased so far (never their content). */
  erasedIds(reader: MemoryReader): Promise<string[]> {
    return this.as(reader, async client => (await client.query<{ note_id: string }>('SELECT note_id FROM erasure ORDER BY note_id')).rows.map(row => row.note_id))
  }

  /** Close the pool. */
  async close(): Promise<void> {
    await this.#app.end()
  }
}

/** @param error - what the base answered. @returns the host's refusal for a rule broken, else the error itself. */
function refusalOf(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code
  // 42501: a row security policy or the erasure refused; 23514: a check; 23505: an id
  // taken; 23503: a note another one points to; MN001: an erased note; MN002: a validity already set;
  // MN003: a row named that the writer does not read (absent or not, the same answer).
  if (code === '42501') return new MemoryRefusal('not-allowed', 'cette note sort de vos droits')
  if (code === '23514' || code === '23505' || code === '22P02' || code === '23503' || code === 'MN001' || code === 'MN002' || code === 'MN003') {
    return new MemoryRefusal('invalid', 'cette note n’est pas valide')
  }
  return error
}
