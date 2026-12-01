/**
 * The memory base holds the scopes itself (memory phase 1): each scope and each
 * audience read, or refused, as the note of 27/11 says; the application's role
 * can neither switch row security off nor take another role; nothing reads
 * without settings. Against the production image (tests/support/memory-db.ts).
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryBase } from '../src/memory/base.ts'
import { migrateNotes } from '../src/memory/migrate-notes.ts'
import type { MemoryNote } from '../src/core/index.ts'
import type { MemoryDraft, MemoryReader, MemoryRefusal, MemoryRole } from '../src/memory/base.ts'
import { memoryBaseUnavailable, startMemoryBase } from './support/memory-db.ts'
import type { TestMemoryBase } from './support/memory-db.ts'

const unavailable = memoryBaseUnavailable()
// Said in every run that skips them: a skipped isolation test is not a passed one.
if (unavailable !== undefined) console.warn(`memoryBase.spec.ts: ${unavailable}`)

const A = 'alice@datanalysis.re'
const B = 'bruno@datanalysis.re'
const COMPANY = { kind: 'company', id: 'datanalysis' } as const

describe.skipIf(unavailable !== undefined)('the memory base holds the scopes', { timeout: 120_000 }, () => {
  let db: TestMemoryBase
  let base: MemoryBase
  beforeAll(async () => {
    db = await startMemoryBase()
    base = new MemoryBase({ host: db.host, ownerPassword: db.ownerPassword, appPassword: db.appPassword })
    expect(await base.migrate()).toEqual([1])
    // Seeded as their authors, within their rights.
    const owner: MemoryReader = { actor: A, role: 'owner', domains: ['finance', 'rh'], groups: ['chn_a'], agent: 'agt_1' }
    const note = (id: string, scope: MemoryDraft['scope'], text: string): MemoryDraft => ({ id, scope, kind: 'fact', text, createdBy: A })
    await base.write(owner, note('p_a', { kind: 'person', id: A }, 'privé d’Alice'))
    await base.write({ actor: B, role: 'viewer' }, { ...note('p_b', { kind: 'person', id: B }, 'privé de Bruno'), createdBy: B })
    await base.write(owner, note('g_a', { kind: 'group', id: 'chn_a' }, 'décision du canal A'))
    await base.write(owner, note('ag_1', { kind: 'agent', id: 'agt_1' }, 'préférence de l’agent 1'))
    const company = (id: string, minRole: MemoryRole, domains: string[]) =>
      base.write(owner, { ...note(id, COMPANY, `entreprise ${id}`), audience: { minRole, domains } })
    await company('c_all', 'viewer', [])
    await company('c_admin', 'admin', [])
    await company('c_fin', 'viewer', ['finance'])
    await company('c_fin_rh', 'operator', ['finance', 'rh'])
  }, 120_000)
  afterAll(async () => {
    await base?.close()
    db?.stop()
  })
  const ids = async (reader: MemoryReader) => (await base.notes(reader)).map(note => note.id).sort()

  it('person: its own alone; group: its channels alone; agent: its own alone', async () => {
    expect(await ids({ actor: A })).toEqual(['p_a'])
    expect(await ids({ actor: B })).toEqual(['p_b'])
    expect(await ids({ actor: B, groups: ['chn_a'] })).toEqual(['g_a', 'p_b'])
    expect(await ids({ actor: B, groups: ['chn_b'] })).toEqual(['p_b'])
    expect(await ids({ actor: B, agent: 'agt_1' })).toEqual(['ag_1', 'p_b'])
    expect(await ids({ actor: B, agent: 'agt_2' })).toEqual(['p_b'])
  })

  it('company: each role against each minimal role, and the domains (none, one, several)', async () => {
    const company = async (role: MemoryRole | undefined, domains: string[]) =>
      (await ids({ actor: 'x@datanalysis.re', ...(role === undefined ? {} : { role }), domains })).filter(id => id.startsWith('c_'))
    expect(await company(undefined, [])).toEqual([])
    expect(await company('viewer', [])).toEqual(['c_all'])
    expect(await company('admin', [])).toEqual(['c_admin', 'c_all'])
    expect(await company('viewer', ['finance'])).toEqual(['c_all', 'c_fin'])
    expect(await company('viewer', ['rh'])).toEqual(['c_all'])
    expect(await company('operator', ['rh'])).toEqual(['c_all', 'c_fin_rh'])
    expect(await company('owner', ['finance'])).toEqual(['c_admin', 'c_all', 'c_fin', 'c_fin_rh'])
  })

  it('nothing reads without settings, nor with empty ones', async () => {
    expect(await ids({ actor: '' })).toEqual([])
    expect(await ids({ actor: ' ', groups: [], domains: [] })).toEqual([])
  })

  it('a write beyond its author\'s rights is refused: another\'s scope, a channel not theirs, an audience above them, a domain they lack, another\'s name', async () => {
    const viewer: MemoryReader = { actor: B, role: 'viewer', domains: ['rh'], groups: ['chn_b'] }
    const outcome = async (draft: MemoryDraft) => base.write(viewer, draft).then(() => 'written', (error: unknown) => (error as MemoryRefusal).code)
    const draft = (id: string, scope: MemoryDraft['scope'], extra: Partial<MemoryDraft> = {}): MemoryDraft =>
      ({ id, scope, kind: 'fact', text: 'x', createdBy: B, ...extra })
    expect(await outcome(draft('w1', { kind: 'person', id: A }))).toBe('not-allowed')
    expect(await outcome(draft('w2', { kind: 'group', id: 'chn_a' }))).toBe('not-allowed')
    expect(await outcome(draft('w3', COMPANY, { audience: { minRole: 'admin', domains: [] } }))).toBe('not-allowed')
    expect(await outcome(draft('w4', COMPANY, { audience: { minRole: 'viewer', domains: ['finance'] } }))).toBe('not-allowed')
    expect(await outcome(draft('w5', { kind: 'person', id: B }, { createdBy: A }))).toBe('not-allowed')
    // One domain they have, one they lack: readable to them, still beyond their rights.
    expect(await outcome(draft('w8', COMPANY, { audience: { minRole: 'viewer', domains: ['rh', 'finance'] } }))).toBe('not-allowed')
    // An audience on a scope that has none: invalid.
    expect(await outcome(draft('w6', { kind: 'person', id: B }, { audience: { minRole: 'admin', domains: [] } }))).toBe('invalid')
    expect(await outcome(draft('w7', { kind: 'group', id: 'chn_b' }))).toBe('written')
  })

  it('the application\'s role: NOBYPASSRLS, row security cannot be switched off, no other role taken, no table owned', async () => {
    const app = await db.connect('mndt_app')
    try {
      const role = (await app.query("SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = 'mndt_app'")).rows[0]
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false })
      const outcome = async (sql: string) => app.query(sql).then(() => 'accepted', (error: { code?: string }) => error.code)
      // Off, a read that a policy would filter fails instead of reading everything.
      await app.query('SET row_security = off')
      expect(await outcome('SELECT * FROM note')).toBe('42501')
      await app.query('RESET row_security')
      const tries = ['SET ROLE mndt_owner', 'SET ROLE postgres', 'ALTER TABLE note DISABLE ROW LEVEL SECURITY',
        'DROP POLICY note_read ON note', 'UPDATE note SET text = \'x\'']
      for (const sql of tries) expect([sql, await outcome(sql)]).toEqual([sql, '42501'])
      expect((await app.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'memory' AND tableowner = 'mndt_app'")).rows[0]).toEqual({ n: 0 })
    } finally {
      await app.end()
    }
  })

  it('the owner applying the migrations is held by the rules too: it reads nothing', async () => {
    const owner = await db.connect('mndt_owner')
    try {
      expect((await owner.query('SELECT count(*)::int AS n FROM note')).rows[0]).toEqual({ n: 0 })
    } finally {
      await owner.end()
    }
  })

  it('migrations: applied once; a second start applies none', async () => {
    expect(await base.migrate()).toEqual([])
  })

  it('an erasure: an owner\'s alone, of a note they read; its id and date kept, never its content', async () => {
    const owner: MemoryReader = { actor: A, role: 'owner', domains: ['finance', 'rh'] }
    expect(await base.erase({ actor: B, role: 'admin', domains: ['finance'] }, 'c_fin')).toBe(false)
    expect(await base.erase(owner, 'p_b')).toBe(false)
    expect(await base.erase(owner, 'c_fin')).toBe(true)
    expect(await ids({ actor: A, role: 'owner', domains: ['finance'] })).not.toContain('c_fin')
    const kept = await base.as(owner, async client => (await client.query('SELECT * FROM erasure')).rows)
    expect(kept).toEqual([{ note_id: 'c_fin', erased_by: A, erased_at: expect.any(Date) }])
  })
})

describe.skipIf(unavailable !== undefined)('the notes of state.json, copied once', { timeout: 120_000 }, () => {
  let db: TestMemoryBase
  let base: MemoryBase
  beforeAll(async () => {
    db = await startMemoryBase()
    base = new MemoryBase({ host: db.host, ownerPassword: db.ownerPassword, appPassword: db.appPassword })
    await base.migrate()
  }, 120_000)
  afterAll(async () => {
    await base?.close()
    db?.stop()
  })
  const at = '2026-11-20T08:00:00.000Z'
  const NOTES: MemoryNote[] = [
    { id: 'mem_team', scope: 'team', kind: 'decision', text: 'On facture au mois.', createdBy: 'Alice@datanalysis.re', createdAt: at },
    { id: 'mem_user', scope: 'user', kind: 'preference', text: 'Je préfère le matin.', createdBy: B, createdAt: at },
    { id: 'mem_mission', scope: 'mission', kind: 'fact', text: 'Le client a payé.', createdBy: A, createdAt: at },
  ]

  it('team to company (read by every member), user and mission to their author\'s person; the same ids, the same dates; a rerun doubles nothing', async () => {
    expect(await migrateNotes(base, NOTES, 'datanalysis')).toEqual({ copied: 3, kept: 0 })
    expect(await migrateNotes(base, NOTES, 'datanalysis')).toEqual({ copied: 0, kept: 3 })
    const read = async (reader: MemoryReader) => (await base.notes(reader)).map(note => [note.id, note.scope.kind, note.createdAt])
    expect(await read({ actor: 'x@datanalysis.re', role: 'viewer' })).toEqual([['mem_team', 'company', at]])
    expect(await read({ actor: B })).toEqual([['mem_user', 'person', at]])
    expect(await read({ actor: A })).toEqual([['mem_mission', 'person', at]])
  })

  it('a note the base does not account for stops the memory, said with its count', async () => {
    const broken: MemoryNote = { id: 'mem broken', scope: 'user', kind: 'fact', text: 'x', createdBy: A, createdAt: at }
    await expect(migrateNotes(base, [...NOTES, broken], 'datanalysis')).rejects.toThrow()
  })
})

describe.skipIf(unavailable !== undefined)('the rehearsal\'s memory-isolation check, against a base', { timeout: 120_000 }, () => {
  let db: TestMemoryBase
  let base: MemoryBase
  beforeAll(async () => {
    db = await startMemoryBase()
    base = new MemoryBase({ host: db.host, ownerPassword: db.ownerPassword, appPassword: db.appPassword })
    await base.migrate()
  }, 120_000)
  afterAll(async () => {
    await base?.close()
    db?.stop()
  })
  const run = (appPassword: string) => {
    const secrets = mkdtempSync(join(tmpdir(), 'mndt-memiso-'))
    writeFileSync(join(secrets, 'app'), appPassword)
    const script = join(import.meta.dirname, '..', 'deploy', 'rehearsal', 'memory-isolation.mjs')
    return spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, MNDT_MEMORY_HOST: db.host, MNDT_MEMORY_APP_FILE: join(secrets, 'app'), MNDT_PG_FROM: join(import.meta.dirname, '..', 'package.json') },
    })
  }

  it('passes on the schema as it is: 15 proofs, none KO, its probe notes erased', async () => {
    const out = run(db.appPassword)
    const lines = out.stdout.trim().split('\n')
    expect([out.status, lines.filter(line => line.startsWith('ok ')).length, lines.filter(line => line.startsWith('KO '))]).toEqual([0, 15, []])
    // Nothing of the probe stays, read as its own author would.
    expect((await base.notes({ actor: 'rehearsal-a@datanalysis.re', role: 'owner', groups: ['chn_rehearsal_mem'], agent: 'agt_rehearsal_mem', domains: ['finance'] }))).toEqual([])
  })

  it('fails, said, when the base leaks: an application role allowed to bypass row security', async () => {
    const admin = await db.connect('postgres')
    try {
      await admin.query('ALTER ROLE mndt_app BYPASSRLS')
      const out = run(db.appPassword)
      expect(out.status).toBe(1)
      expect(out.stdout).toMatch(/^KO nobypassrls/m)
      expect(out.stdout).toMatch(/^KO scope another person, viewer/m)
    } finally {
      await admin.query('ALTER ROLE mndt_app NOBYPASSRLS')
      await admin.end()
    }
  })
})
