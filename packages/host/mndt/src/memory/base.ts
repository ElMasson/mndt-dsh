/**
 * The memory base (ninth jump, memory phase 1): PostgreSQL, the scopes held by
 * the base itself (schema.ts). Two connections: the owner's, to apply the
 * migrations at the API's start and nothing else; the application's, for every
 * read and write, each in a transaction whose settings name its reader.
 */
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { MEMORY_MIGRATIONS } from './schema.ts'
import type { MemoryMigration } from './schema.ts'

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
  readonly ownerPassword: string
  readonly appPassword: string
}

/** A value of a list setting (a channel's id, a domain): never the list's separator. */
const ITEM = /^[A-Za-z0-9_.@-]{1,128}$/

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
  readonly #owner: pg.Pool
  readonly #app: pg.Pool

  /** @param options - where the base is, and the two passwords. */
  constructor(options: MemoryBaseOptions) {
    const common = { host: options.host, port: options.port ?? 5432, database: options.database ?? 'mndt', max: 4, connectionTimeoutMillis: 5000 }
    this.#owner = new pg.Pool({ ...common, user: 'mndt_owner', password: options.ownerPassword, max: 1 })
    this.#app = new pg.Pool({ ...common, user: 'mndt_app', password: options.appPassword })
    // An idle connection that dies is the pool's to replace: never an unhandled error.
    for (const pool of [this.#owner, this.#app]) pool.on('error', () => undefined)
  }

  /**
   * Apply the migrations not yet applied, in order, as the owner, one at a time
   * across processes (an advisory lock).
   * @param migrations - the schema's (tests may pass their own).
   * @returns the versions applied now.
   */
  async migrate(migrations: readonly MemoryMigration[] = MEMORY_MIGRATIONS): Promise<number[]> {
    const client = await this.#owner.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(4242)')
      await client.query('CREATE TABLE IF NOT EXISTS migration (version int PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())')
      const done = new Set((await client.query<{ version: number }>('SELECT version FROM migration')).rows.map(row => row.version))
      const applied: number[] = []
      for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
        if (done.has(migration.version)) continue
        await client.query(migration.sql)
        await client.query('INSERT INTO migration (version) VALUES ($1)', [migration.version])
        applied.push(migration.version)
      }
      await client.query('COMMIT')
      return applied
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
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
    const client = await this.#app.connect()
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
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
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
   * Erase a note for good (an owner's, of a note they can read): its id and date
   * are kept, never its content.
   * @param reader - the owner. @param id - the note. @returns whether it was erased.
   */
  async erase(reader: MemoryReader, id: string): Promise<boolean> {
    try {
      return await this.as(reader, async (client) => {
        const gone = await client.query('DELETE FROM note WHERE id = $1', [id])
        if (gone.rowCount !== 1) return false
        await client.query(
          'INSERT INTO erasure (note_id, erased_by) VALUES ($1, $2) ON CONFLICT (note_id) DO NOTHING',
          [id, reader.actor.trim().toLowerCase()],
        )
        return true
      })
    } catch (error) {
      throw refusalOf(error)
    }
  }

  /**
   * Move a note to another scope: never rewritten, the note is replaced. A new
   * note carries its text under the new scope, and the old one is invalidated
   * (valid_to, superseded_by), both in one transaction and both under the
   * base's rules: only who may write the old note moves it, and only where they
   * may write.
   * @param reader - who moves it. @param id - the note. @param target - the new note (its id, scope, audience).
   * @returns the new note, or undefined when the reader reads no valid note of that id.
   */
  async move(reader: MemoryReader, id: string, target: Pick<MemoryDraft, 'id' | 'scope' | 'audience'>): Promise<MemoryRow | undefined> {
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

  /** Close both pools. */
  async close(): Promise<void> {
    await Promise.all([this.#owner.end(), this.#app.end()])
  }
}

/** @param error - what the base answered. @returns the host's refusal for a rule broken, else the error itself. */
function refusalOf(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code
  // 42501: a row security policy refused; 23514: a check; 23505: an id taken.
  if (code === '42501') return new MemoryRefusal('not-allowed', 'cette note sort de vos droits')
  if (code === '23514' || code === '23505' || code === '22P02') return new MemoryRefusal('invalid', 'cette note n’est pas valide')
  return error
}
