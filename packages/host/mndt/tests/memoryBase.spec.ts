/**
 * The memory base holds the scopes itself (memory phase 1): each scope and each
 * audience read, or refused, as the note of 27/11 says; the application's role
 * can neither switch row security off nor take another role; nothing reads
 * without settings; an owner erases any note, its whole chain, without reading
 * it; an erased note never comes back; a validity is set once; state.json's
 * notes are copied once, checked by count and content. Against the production
 * image (tests/support/memory-db.ts), migrated by deploy/memory/migrate.mjs as
 * the one-shot container runs it.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MemoryBase } from '../src/memory/base.ts'
import { TeamMemory } from '../src/memory/team-memory.ts'
import type {
  MemoryDraft,
  MemoryReader,
  MemoryRefusal,
  MemoryRole,
} from '../src/memory/base.ts'
import {
  importNotes,
  MemoryMigrationError,
} from '../src/memory/migrate-notes.ts'
import type { MemoryNote } from '../src/core/index.ts'
import { memoryBaseUnavailable, startMemoryBase } from './support/memory-db.ts'
import type { TestMemoryBase } from './support/memory-db.ts'

// A base starts and stops through Docker: under the full suite's load, its hooks and tests get their time.
vi.setConfig({ hookTimeout: 120_000, testTimeout: 120_000 })

const unavailable = memoryBaseUnavailable()
// Said in every run that skips them: a skipped isolation test is not a passed one.
if (unavailable !== undefined)
  console.warn(`memoryBase.spec.ts: ${unavailable}`)

const A = 'alice@datanalysis.re'
const B = 'bruno@datanalysis.re'
const COMPANY = { kind: 'company', id: 'datanalysis' } as const
const OWNER: MemoryReader = {
  actor: A,
  role: 'owner',
  domains: ['finance', 'rh'],
  groups: ['chn_a'],
  agent: 'agt_1',
}

/** A base migrated as the one-shot container does it, and the application's pool on it. */
async function migratedBase(): Promise<{
  db: TestMemoryBase
  base: MemoryBase
}> {
  const db = await startMemoryBase()
  const first = db.migrate()
  expect([first.status, first.out]).toEqual([
    0,
    expect.stringContaining('applied 1; the schema is at version 1'),
  ])
  return {
    db,
    base: new MemoryBase({ host: db.host, appPassword: db.appPassword }),
  }
}

const outcome = async (promise: Promise<unknown>) =>
  promise.then(
    () => 'accepted',
    (error: { code?: string }) => error.code ?? String(error),
  )

describe.skipIf(unavailable !== undefined)(
  'the memory base holds the scopes',
  { timeout: 120_000 },
  () => {
    let db: TestMemoryBase
    let base: MemoryBase
    beforeAll(async () => {
      ({ db, base } = await migratedBase())
      // Seeded as their authors, within their rights.
      const note = (
        id: string,
        scope: MemoryDraft['scope'],
        text: string,
      ): MemoryDraft => ({ id, scope, kind: 'fact', text, createdBy: A })
      await base.write(
        OWNER,
        note('p_a', { kind: 'person', id: A }, 'privé d’Alice'),
      )
      await base.write(
        { actor: B, role: 'viewer' },
        {
          ...note('p_b', { kind: 'person', id: B }, 'privé de Bruno'),
          createdBy: B,
        },
      )
      await base.write(
        OWNER,
        note('g_a', { kind: 'group', id: 'chn_a' }, 'décision du canal A'),
      )
      await base.write(
        OWNER,
        note('ag_1', { kind: 'agent', id: 'agt_1' }, 'préférence de l’agent 1'),
      )
      const company = (id: string, minRole: MemoryRole, domains: string[]) =>
        base.write(OWNER, {
          ...note(id, COMPANY, `entreprise ${id}`),
          audience: { minRole, domains },
        })
      await company('c_all', 'viewer', [])
      await company('c_admin', 'admin', [])
      await company('c_fin', 'viewer', ['finance'])
      await company('c_fin_rh', 'operator', ['finance', 'rh'])
    }, 120_000)
    afterAll(async () => {
      await base?.close()
      db?.stop()
    })
    const ids = async (reader: MemoryReader) =>
      (await base.notes(reader)).map(note => note.id).sort()

    it('person: its own alone; group: its channels alone; agent: its own alone', async () => {
      expect(await ids({ actor: A })).toEqual(['p_a'])
      expect(await ids({ actor: B })).toEqual(['p_b'])
      expect(await ids({ actor: B, groups: ['chn_a'] })).toEqual([
        'g_a',
        'p_b',
      ])
      expect(await ids({ actor: B, groups: ['chn_b'] })).toEqual(['p_b'])
      expect(await ids({ actor: B, agent: 'agt_1' })).toEqual(['ag_1', 'p_b'])
      expect(await ids({ actor: B, agent: 'agt_2' })).toEqual(['p_b'])
    })

    it('company: each role against each minimal role, and the domains (none, one, several)', async () => {
      const company = async (role: MemoryRole | undefined, domains: string[]) =>
        (
          await ids({
            actor: 'x@datanalysis.re',
            ...(role === undefined ? {} : { role }),
            domains,
          })
        ).filter(id => id.startsWith('c_'))
      expect(await company(undefined, [])).toEqual([])
      expect(await company('viewer', [])).toEqual(['c_all'])
      expect(await company('admin', [])).toEqual(['c_admin', 'c_all'])
      expect(await company('viewer', ['finance'])).toEqual(['c_all', 'c_fin'])
      expect(await company('viewer', ['rh'])).toEqual(['c_all'])
      expect(await company('operator', ['rh'])).toEqual(['c_all', 'c_fin_rh'])
      expect(await company('owner', ['finance'])).toEqual([
        'c_admin',
        'c_all',
        'c_fin',
        'c_fin_rh',
      ])
    })

    it('nothing reads without settings, nor with empty ones', async () => {
      expect(await ids({ actor: '' })).toEqual([])
      expect(await ids({ actor: ' ', groups: [], domains: [] })).toEqual([])
    })

    it("a write beyond its author's rights is refused: another's scope, a channel not theirs, an audience above them, a domain they lack, another's name", async () => {
      const viewer: MemoryReader = {
        actor: B,
        role: 'viewer',
        domains: ['rh'],
        groups: ['chn_b'],
      }
      const write = async (draft: MemoryDraft) =>
        base.write(viewer, draft).then(
          () => 'written',
          (error: unknown) => (error as MemoryRefusal).code,
        )
      const draft = (
        id: string,
        scope: MemoryDraft['scope'],
        extra: Partial<MemoryDraft> = {},
      ): MemoryDraft => ({
        id,
        scope,
        kind: 'fact',
        text: 'x',
        createdBy: B,
        ...extra,
      })
      expect(await write(draft('w1', { kind: 'person', id: A }))).toBe(
        'not-allowed',
      )
      expect(await write(draft('w2', { kind: 'group', id: 'chn_a' }))).toBe(
        'not-allowed',
      )
      expect(
        await write(
          draft('w3', COMPANY, { audience: { minRole: 'admin', domains: [] } }),
        ),
      ).toBe('not-allowed')
      expect(
        await write(
          draft('w4', COMPANY, {
            audience: { minRole: 'viewer', domains: ['finance'] },
          }),
        ),
      ).toBe('not-allowed')
      expect(
        await write(draft('w5', { kind: 'person', id: B }, { createdBy: A })),
      ).toBe('not-allowed')
      // One domain they have, one they lack: readable to them, still beyond their rights.
      expect(
        await write(
          draft('w8', COMPANY, {
            audience: { minRole: 'viewer', domains: ['rh', 'finance'] },
          }),
        ),
      ).toBe('not-allowed')
      // An audience on a scope that has none: invalid.
      expect(
        await write(
          draft(
            'w6',
            { kind: 'person', id: B },
            { audience: { minRole: 'admin', domains: [] } },
          ),
        ),
      ).toBe('invalid')
      expect(await write(draft('w7', { kind: 'group', id: 'chn_b' }))).toBe(
        'written',
      )
    })

    it("the application's role: NOBYPASSRLS, row security cannot be switched off, no other role taken, no table owned, no temporary table", async () => {
      const app = await db.connect('mndt_app')
      try {
        const role = (
          await app.query(
            "SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = 'mndt_app'",
          )
        ).rows[0]
        expect(role).toEqual({
          rolsuper: false,
          rolbypassrls: false,
          rolcreaterole: false,
        })
        // Off, a read that a policy would filter fails instead of reading everything.
        await app.query('SET row_security = off')
        expect(await outcome(app.query('SELECT * FROM note'))).toBe('42501')
        await app.query('RESET row_security')
        const tries = [
          'SET ROLE mndt_owner',
          'SET ROLE mndt_eraser',
          'SET ROLE postgres',
          'ALTER TABLE note DISABLE ROW LEVEL SECURITY',
          'DROP POLICY note_read ON note',
          "UPDATE note SET text = 'x'",
          'DELETE FROM note',
          "INSERT INTO erasure (note_id, note_created_at, erased_by) VALUES ('x', now(), 'x')",
          'CREATE TEMP TABLE t (a int)',
          'CREATE TABLE memory.t (a int)',
        ]
        for (const sql of tries)
          expect([sql, await outcome(app.query(sql))]).toEqual([sql, '42501'])
        expect(
          (
            await app.query(
              "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'memory' AND tableowner = 'mndt_app'",
            )
          ).rows[0],
        ).toEqual({ n: 0 })
      } finally {
        await app.end()
      }
    })

    it('the eraser role has no login; the owner applying the migrations is held by the rules too: it reads nothing', async () => {
      const admin = await db.connect('postgres')
      try {
        const eraser = (
          await admin.query(
            "SELECT rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname = 'mndt_eraser'",
          )
        ).rows[0]
        expect(eraser).toEqual({ rolcanlogin: false, rolbypassrls: true })
      } finally {
        await admin.end()
      }
      const owner = await db.connect('mndt_owner')
      try {
        expect(
          (await owner.query('SELECT count(*)::int AS n FROM note')).rows[0],
        ).toEqual({ n: 0 })
      } finally {
        await owner.end()
      }
    })

    it('migrations: applied once; a second run applies none', async () => {
      expect(db.migrate()).toEqual({
        status: 0,
        out: expect.stringContaining(
          'nothing to apply; the schema is at version 1',
        ),
      })
      expect(await base.version()).toBe(1)
    })

    it('a validity is set once: valid_to and superseded_by cannot be rewritten', async () => {
      await base.write(OWNER, {
        id: 'v_old',
        scope: { kind: 'person', id: A },
        kind: 'fact',
        text: 'ancienne',
        createdBy: A,
      })
      await base.write(OWNER, {
        id: 'v_new',
        scope: { kind: 'person', id: A },
        kind: 'fact',
        text: 'nouvelle',
        createdBy: A,
      })
      const invalidate = (sql: string) =>
        outcome(base.as(OWNER, client => client.query(sql)))
      expect(
        await invalidate(
          "UPDATE note SET valid_to = now(), superseded_by = 'v_new' WHERE id = 'v_old'",
        ),
      ).toBe('accepted')
      expect(
        await invalidate(
          "UPDATE note SET valid_to = now() + interval '1 day' WHERE id = 'v_old'",
        ),
      ).toBe('MN002')
      expect(
        await invalidate(
          "UPDATE note SET superseded_by = NULL WHERE id = 'v_old'",
        ),
      ).toBe('MN002')
    })

    it("an erasure: an owner's alone, of ANY note (another's personal one, a domain they lack), its whole chain; ids and dates kept, never the content; never written back", async () => {
      // A viewer, an admin: refused, whatever they read.
      expect(
        await outcome(base.erase({ actor: B, role: 'viewer' }, 'p_b')),
      ).toBe('not-allowed')
      expect(
        await outcome(
          base.erase(
            { actor: B, role: 'admin', domains: ['finance'] },
            'c_fin',
          ),
        ),
      ).toBe('not-allowed')
      // An owner who reads neither: Bruno's personal note, and a note of a domain the owner does not hold.
      const owner: MemoryReader = {
        actor: 'owner2@datanalysis.re',
        role: 'owner',
        domains: [],
      }
      expect(await base.erase(owner, 'p_b')).toBe(1)
      expect(await base.erase(owner, 'c_fin_rh')).toBe(1)
      expect(await ids({ actor: B })).toEqual([])
      // A chain (v_old replaced by v_new): erasing either erases both, with no foreign key in the way.
      expect(await base.erase(owner, 'v_new')).toBe(2)
      expect(await ids({ actor: A })).not.toContain('v_old')
      expect(await base.erase(owner, 'nothing-here')).toBe(0)
      // Kept: ids and dates, read by an owner alone, never a text.
      const kept = await base.as(
        owner,
        async client =>
          (await client.query('SELECT * FROM erasure ORDER BY note_id')).rows,
      )
      expect(kept.map(row => Object.keys(row).sort())).toEqual(
        Array(4).fill(['erased_at', 'erased_by', 'note_created_at', 'note_id']),
      )
      expect(kept.map(row => row.note_id)).toEqual([
        'c_fin_rh',
        'p_b',
        'v_new',
        'v_old',
      ])
      expect(
        await base.as(
          { actor: B, role: 'admin' },
          async client => (await client.query('SELECT * FROM erasure')).rows,
        ),
      ).toEqual([])
      // Never written back, by anyone.
      expect(
        await outcome(
          base.write(
            { actor: B, role: 'viewer' },
            {
              id: 'p_b',
              scope: { kind: 'person', id: B },
              kind: 'fact',
              text: 'revenu',
              createdBy: B,
            },
          ),
        ),
      ).toBe('invalid')
    })
  },
)

describe.skipIf(unavailable !== undefined)(
  'the notes of state.json, copied ONCE, checked by count and content',
  { timeout: 120_000 },
  () => {
    let db: TestMemoryBase
    let base: MemoryBase
    beforeAll(async () => {
      ({ db, base } = await migratedBase())
    }, 120_000)
    afterAll(async () => {
      await base?.close()
      db?.stop()
    })
    const at = '2026-11-20T08:00:00.000Z'
    const NOTES: MemoryNote[] = [
      {
        id: 'mem_team',
        scope: 'team',
        kind: 'decision',
        text: 'On facture au mois.',
        createdBy: 'Alice@datanalysis.re',
        createdAt: at,
      },
      {
        id: 'mem_user',
        scope: 'user',
        kind: 'preference',
        text: 'Je préfère le matin.',
        createdBy: B,
        createdAt: at,
      },
      {
        id: 'mem_mission',
        scope: 'mission',
        kind: 'fact',
        text: 'Le client a payé.',
        createdBy: A,
        createdAt: at,
      },
    ]

    it("team to company (read by every member), user and mission to their author's person; the same ids and dates; once, never again, so an erasure stays", async () => {
      expect(await importNotes(base, NOTES, 'datanalysis')).toEqual({
        state: 'copied',
        notes: 3,
        erased: 0,
      })
      const read = async (reader: MemoryReader) =>
        (await base.notes(reader)).map(note => [
          note.id,
          note.scope.kind,
          note.createdAt,
        ])
      expect(await read({ actor: 'x@datanalysis.re', role: 'viewer' })).toEqual(
        [['mem_team', 'company', at]],
      )
      expect(await read({ actor: B })).toEqual([['mem_user', 'person', at]])
      expect(await read({ actor: A })).toEqual([['mem_mission', 'person', at]])
      // An owner erases one; the next start finds the marker and copies nothing: it stays erased.
      expect(await base.erase({ actor: A, role: 'owner' }, 'mem_user')).toBe(1)
      expect(await importNotes(base, NOTES, 'datanalysis')).toEqual({
        state: 'done-before',
        notes: 3,
        at: expect.any(String),
      })
      expect(await read({ actor: B })).toEqual([])
    })
  },
)

describe.skipIf(unavailable !== undefined)(
  'a copy that does not account for every note writes no marker',
  { timeout: 120_000 },
  () => {
    let db: TestMemoryBase
    let base: MemoryBase
    beforeAll(async () => {
      ({ db, base } = await migratedBase())
    }, 120_000)
    afterAll(async () => {
      await base?.close()
      db?.stop()
    })

    it('the same id with another text already there: refused by content, no marker, said', async () => {
      await base.write(
        { actor: A },
        {
          id: 'mem_x',
          scope: { kind: 'person', id: A },
          kind: 'fact',
          text: 'autre chose',
          createdBy: A,
        },
      )
      const note: MemoryNote = {
        id: 'mem_x',
        scope: 'user',
        kind: 'fact',
        text: 'le texte de state.json',
        createdBy: A,
        createdAt: '2026-11-20T08:00:00.000Z',
      }
      const refused = await importNotes(base, [note], 'datanalysis').catch(
        (error: unknown) => error,
      )
      expect(refused).toBeInstanceOf(MemoryMigrationError)
      expect((refused as MemoryMigrationError).why).toBe('content')
      expect(
        await base.as(
          { actor: A },
          async client =>
            (await client.query('SELECT count(*)::int AS n FROM note_import'))
              .rows[0],
        ),
      ).toEqual({ n: 0 })
    })

    it('a note of state.json erased before its copy is left out, counted, never written back', async () => {
      await base.erase({ actor: A, role: 'owner' }, 'mem_x')
      const note: MemoryNote = {
        id: 'mem_x',
        scope: 'user',
        kind: 'fact',
        text: 'le texte de state.json',
        createdBy: A,
        createdAt: '2026-11-20T08:00:00.000Z',
      }
      expect(await importNotes(base, [note], 'datanalysis')).toEqual({
        state: 'copied',
        notes: 0,
        erased: 1,
      })
    })
  },
)

describe.skipIf(unavailable !== undefined)(
  "C's tests on #189: separators, pools, oracles, erase_note",
  { timeout: 120_000 },
  () => {
    let db: TestMemoryBase
    let base: MemoryBase
    beforeAll(async () => {
      ({ db, base } = await migratedBase())
      await base.write(OWNER, {
        id: 'p_a',
        scope: { kind: 'person', id: A },
        kind: 'fact',
        text: 'privé d’Alice',
        createdBy: A,
      })
      await base.write(OWNER, {
        id: 'g_a',
        scope: { kind: 'group', id: 'chn_a' },
        kind: 'fact',
        text: 'canal A',
        createdBy: A,
      })
      await base.write(
        { actor: B, role: 'viewer' },
        {
          id: 'p_b',
          scope: { kind: 'person', id: B },
          kind: 'fact',
          text: 'privé de Bruno',
          createdBy: B,
        },
      )
    }, 120_000)
    afterAll(async () => {
      await base?.close()
      // The base goes with its container: the namesakes planted below included.
      db?.stop()
    })

    it("a comma in a channel's id: refused by the base itself (SQL), not only by the host's check", async () => {
      // A scope the row security lets through (the company's): the constraint itself refuses the comma.
      const raw = await outcome(
        base.as(OWNER, client =>
          client.query(
            "INSERT INTO note (id, scope_kind, scope_id, kind, text, created_by) VALUES ('comma', 'company', 'data,nalysis', 'fact', 'x', $1)",
            [A],
          ),
        ),
      )
      expect(raw).toBe('23514')
      // A channel's: refused too, whatever refuses it first.
      expect(
        await outcome(
          base.as(OWNER, client =>
            client.query(
              "INSERT INTO note (id, scope_kind, scope_id, kind, text, created_by) VALUES ('comma2', 'group', 'chn_a,chn_b', 'fact', 'x', $1)",
              [A],
            ),
          ),
        ),
      ).not.toBe('accepted')
      expect(
        await outcome(
          base.as({ actor: B, groups: ['chn_a,chn_b'] }, async () => undefined),
        ),
      ).toBe('invalid')
    })

    it("a channel whose id the settings cannot carry never stops its members' reads", async () => {
      const memory = new TeamMemory(base, 'datanalysis')
      const channel = (id: string, members: string[]) =>
        ({
          id,
          name: id,
          title: id,
          kind: 'team',
          members,
          agents: [],
          connectors: [],
          createdBy: A,
          createdAt: '',
        }) as never
      const reader = memory.readerFor(A, 'owner', [
        channel('chn,bad', [A]),
        channel('chn_a', [A]),
        channel('chn_c', [B]),
      ])
      expect(reader.groups).toEqual(['chn_a'])
      expect((await base.notes(reader)).map(note => note.id).sort()).toEqual([
        'g_a',
        'p_a',
      ])
    })

    it("a connection handed back to the pool reads nothing at the next request: the settings are its transaction's", async () => {
      const single = new MemoryBase({
        host: db.host,
        appPassword: db.appPassword,
        max: 1,
      })
      try {
        const first = await single.as(
          OWNER,
          async client =>
            (
              await client.query(
                'SELECT pg_backend_pid() AS pid, (SELECT count(*)::int FROM note) AS notes',
              )
            ).rows[0],
        )
        expect(first?.notes).toBeGreaterThan(0)
        // The very same connection (a pool of one), in a transaction that names no one.
        const next = await single.as(
          { actor: '' },
          async client =>
            (
              await client.query(
                `SELECT current_setting('mndt.actor', true) AS actor, current_setting('mndt.groups', true) AS groups, current_setting('mndt.agent', true) AS agent,
                current_setting('mndt.role', true) AS role, current_setting('mndt.domains', true) AS domains, pg_backend_pid() AS pid,
                (SELECT count(*)::int FROM note) AS notes`,
              )
            ).rows[0],
        )
        expect(next).toEqual({
          actor: '',
          groups: '',
          agent: '',
          role: '',
          domains: '',
          pid: first?.pid,
          notes: 0,
        })
      } finally {
        await single.close()
      }
    })

    it('an erased note does not come back: a migration replayed, a write of its id', async () => {
      expect(await base.erase({ actor: A, role: 'owner' }, 'p_b')).toBe(1)
      expect(db.migrate()).toEqual({
        status: 0,
        out: expect.stringContaining('nothing to apply'),
      })
      expect(await base.notes({ actor: B })).toEqual([])
      expect(
        await outcome(
          base.write(
            { actor: B, role: 'viewer' },
            {
              id: 'p_b',
              scope: { kind: 'person', id: B },
              kind: 'fact',
              text: 'de retour',
              createdBy: B,
            },
          ),
        ),
      ).toBe('invalid')
    })

    it('no oracle: neither an insert nor an update tells by its error whether a note it cannot read exists', async () => {
      const bruno: MemoryReader = { actor: B, role: 'viewer' }
      await base.write(bruno, {
        id: 'b_own',
        scope: { kind: 'person', id: B },
        kind: 'fact',
        text: 'à moi',
        createdBy: B,
      })
      const supersede = (target: string) =>
        outcome(
          base.as(bruno, client =>
            client.query(
              "UPDATE note SET valid_to = now(), superseded_by = $1 WHERE id = 'b_own'",
              [target],
            ),
          ),
        )
      // p_a exists (Alice's), « nowhere » does not: the same answer.
      expect([await supersede('p_a'), await supersede('nowhere')]).toEqual([
        'MN003',
        'MN003',
      ])
      // An insert cannot name a replacement at all.
      expect(
        await outcome(
          base.as(bruno, client =>
            client.query(
              "INSERT INTO note (id, scope_kind, scope_id, kind, text, created_by, superseded_by) VALUES ('b2', 'person', $1, 'fact', 'x', $1, 'p_a')",
              [B],
            ),
          ),
        ),
      ).toBe('42501')
    })

    it('no oracle on the graph either: an edge naming an entity or an episode its writer cannot read gets the answer an absent one gets', async () => {
      const insert = (reader: MemoryReader, sql: string, values: unknown[]) => outcome(base.as(reader, client => client.query(sql, values)))
      const entity = "INSERT INTO entity (id, scope_kind, scope_id, type, name, created_by) VALUES ($1, 'person', $2, 'client', 'x', $2)"
      const episode = "INSERT INTO episode (id, scope_kind, scope_id, kind, ref, at, created_by) VALUES ($1, 'person', $2, 'message', 'r', now(), $2)"
      const edge = 'INSERT INTO edge (id, scope_kind, scope_id, from_entity, to_entity, relation, episode_id, created_by) '
        + "VALUES ($1, 'person', $2, $3, $4, 'knows', $5, $2)"
      expect(await insert({ actor: A }, entity, ['ent_a', A])).toBe('accepted')
      expect(await insert({ actor: B }, entity, ['ent_b', B])).toBe('accepted')
      expect(await insert({ actor: B }, episode, ['epi_b', B])).toBe('accepted')
      // Alice's entity exists, « ent_none » does not: Bruno gets the same answer for both.
      expect([
        await insert({ actor: B }, edge, ['edge_1', B, 'ent_b', 'ent_a', 'epi_b']),
        await insert({ actor: B }, edge, ['edge_2', B, 'ent_b', 'ent_none', 'epi_b']),
      ]).toEqual(['MN003', 'MN003'])
      expect(await insert({ actor: B }, edge, ['edge_3', B, 'ent_b', 'ent_b', 'epi_b'])).toBe('accepted')
    })

    it('a note never replaces itself', async () => {
      await base.write(OWNER, { id: 'self', scope: { kind: 'person', id: A }, kind: 'fact', text: 'moi', createdBy: A })
      expect(await outcome(base.as(OWNER, client => client.query("UPDATE note SET valid_to = now(), superseded_by = 'self' WHERE id = 'self'")))).toBe('23514')
    })

    it('mndt_backup: every row read (BYPASSRLS), nothing written, NOINHERIT; never the superuser', async () => {
      const backup = await db.connect('mndt_backup')
      try {
        const role = (await backup.query("SELECT rolsuper, rolbypassrls, rolinherit, rolcreaterole FROM pg_roles WHERE rolname = 'mndt_backup'")).rows[0]
        expect(role).toEqual({ rolsuper: false, rolbypassrls: true, rolinherit: false, rolcreaterole: false })
        // Every note, whoever's: Alice's personal one included.
        expect((await backup.query("SELECT id FROM memory.note WHERE id = 'p_a'")).rows).toEqual([{ id: 'p_a' }])
        for (const sql of ["INSERT INTO memory.note (id, scope_kind, scope_id, kind, text, created_by) VALUES ('b', 'person', 'x', 'fact', 'x', 'x')",
          "UPDATE memory.note SET text = 'x'", 'DELETE FROM memory.note', 'SET ROLE mndt_owner']) {
          expect([sql, await outcome(backup.query(sql))]).toEqual([sql, '42501'])
        }
      } finally {
        await backup.end()
      }
    })

    it("erase_note: SECURITY DEFINER, its search_path pinned, EXECUTE mndt_app's alone, refused to a viewer and an admin, never fooled by a namesake", async () => {
      const admin = await db.connect('postgres')
      try {
        const fn = (
          await admin.query(`SELECT p.prosecdef, p.proconfig, r.rolname AS owner FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
        WHERE p.proname = 'erase_note'`)
        ).rows[0]
        expect(fn).toEqual({
          prosecdef: true,
          proconfig: ['search_path=memory, pg_temp'],
          owner: 'mndt_eraser',
        })
        const grantees = (
          await admin.query(`SELECT grantee FROM information_schema.routine_privileges
        WHERE routine_name = 'erase_note' AND privilege_type = 'EXECUTE' ORDER BY grantee`)
        ).rows.map(row => row.grantee)
        expect(grantees).toEqual(['mndt_app', 'mndt_eraser'])
        expect(
          (
            await admin.query(
              "SELECT has_function_privilege('mndt_owner', 'memory.erase_note(text)', 'EXECUTE') AS owner",
            )
          ).rows[0],
        ).toEqual({ owner: false })
        // Namesakes in public: a note table, and an erased_id that would say yes to every id.
        await admin.query(
          'CREATE TABLE public.note (id text, superseded_by text, created_at timestamptz)',
        )
        await admin.query(
          "INSERT INTO public.note VALUES ('decoy', NULL, now())",
        )
        await admin.query(
          'CREATE FUNCTION public.erased_id(text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$',
        )
        await admin.query(
          'GRANT ALL ON public.note TO PUBLIC; GRANT EXECUTE ON FUNCTION public.erased_id(text) TO PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC',
        )
        expect(await base.erase({ actor: A, role: 'owner' }, 'decoy')).toBe(0)
        expect(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM public.note WHERE id = 'decoy'",
            )
          ).rows[0],
        ).toEqual({ n: 1 })
        // The insert trigger reads memory.erased_id, never the namesake that would refuse every note.
        await base.write(OWNER, {
          id: 'after_decoy',
          scope: { kind: 'person', id: A },
          kind: 'fact',
          text: 'écrite',
          createdBy: A,
        })
      } finally {
        await admin.end()
      }
      for (const role of ['viewer', 'admin'] as const)
        expect(await outcome(base.erase({ actor: B, role }, 'p_a'))).toBe(
          'not-allowed',
        )
      expect(await base.notes({ actor: A })).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'p_a' })]),
      )
    })
  },
)
describe.skipIf(unavailable !== undefined)(
  "the rehearsal's memory-isolation check, against a base",
  { timeout: 120_000 },
  () => {
    let db: TestMemoryBase
    let base: MemoryBase
    beforeAll(async () => {
      ({ db, base } = await migratedBase())
    }, 120_000)
    afterAll(async () => {
      await base?.close()
      db?.stop()
    })
    const run = (appPassword: string) => {
      const secrets = mkdtempSync(join(tmpdir(), 'mndt-memiso-'))
      writeFileSync(join(secrets, 'app'), appPassword)
      const script = join(
        import.meta.dirname,
        '..',
        'deploy',
        'rehearsal',
        'memory-isolation.mjs',
      )
      return spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          MNDT_MEMORY_HOST: db.host,
          MNDT_MEMORY_APP_FILE: join(secrets, 'app'),
          MNDT_PG_FROM: join(import.meta.dirname, '..', 'package.json'),
        },
      })
    }

    it('passes on the schema as it is, none KO, its probe notes erased', async () => {
      const out = run(db.appPassword)
      const lines = out.stdout.trim().split('\n')
      expect([
        out.status,
        lines.filter(line => line.startsWith('KO ')),
      ]).toEqual([0, []])
      expect(
        lines.filter(line => line.startsWith('ok ')).length,
      ).toBeGreaterThanOrEqual(15)
      expect(
        await base.notes({
          actor: 'rehearsal-a@datanalysis.re',
          role: 'owner',
          groups: ['chn_rehearsal_mem'],
          agent: 'agt_rehearsal_mem',
          domains: ['finance'],
        }),
      ).toEqual([])
    })

    it('fails, said, when a policy is made to let everything through (the reading policy replaced by « true »)', async () => {
      const owner = await db.connect('mndt_owner')
      try {
        await owner.query('ALTER POLICY note_read ON note USING (true)')
        const out = run(db.appPassword)
        expect(out.status).toBe(1)
        expect(out.stdout).toMatch(/^KO scope nothing without settings/m)
      } finally {
        await owner.query(
          'ALTER POLICY note_read ON note USING (readable(scope_kind, scope_id, min_role, domains))',
        )
        await owner.end()
      }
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
  },
)
