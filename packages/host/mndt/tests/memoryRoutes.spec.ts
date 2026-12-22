/**
 * The memory routes on a space with a base (memory phase 1): unavailable is
 * said, never empty, and never a fallback to state.json; state.json's notes are
 * copied once at the start; each person reads what the base's rules give them;
 * a note moves by a card, or by its author to a channel (POST /memory/:id/scope); an owner erases any note, out of the
 * base and out of state.json, and it never comes back. Against the production
 * image (tests/support/memory-db.ts); skipped, and said, without Docker.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { memoryBackupDays, TeamMemory } from '../src/memory/team-memory.ts'
import { memoryBaseUnavailable, startMemoryBase } from './support/memory-db.ts'
import type { TestMemoryBase } from './support/memory-db.ts'

// A base starts and stops through Docker: under the full suite's load, its hooks and tests get their time.
vi.setConfig({ hookTimeout: 120_000, testTimeout: 120_000 })

const unavailable = memoryBaseUnavailable()
if (unavailable !== undefined) console.warn(`memoryRoutes.spec.ts: ${unavailable}`)

const owner = 'duke@datanalysis.re'
const viewer = 'lea@datanalysis.re'
const as = (who: 'owner' | 'viewer' | 'admin') => ({ authorization: `Bearer tok-${who}` })
type Note = { id: string; scope: { kind: string; id: string }; text: string; audience?: unknown }
const quick = { firstMs: 10, maxMs: 50 }

/** An API on a service and a space's memory. */
function apiOn(service: WorkbenchService, memory: TeamMemory) {
  return createMndtApi({
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    memory,
    identity: { tokens: { 'tok-owner': { user: owner }, 'tok-viewer': { user: viewer } } },
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }] }) },
  })
}

describe('the backups\' days (MNDT_MEMORY_BACKUP_DAYS): how long an erased note may live on in a backup', () => {
  it('1 to 30; empty: 7; anything else: 7, said', () => {
    const said: string[] = []
    const days = (value: string | undefined) => memoryBackupDays(value, (line) => { said.push(line) })
    expect([days(undefined), days(''), days('1'), days('30'), days('14')]).toEqual([7, 7, 1, 30, 14])
    expect(said).toEqual([])
    expect([days('0'), days('31'), days('7.5'), days('sept')]).toEqual([7, 7, 7, 7])
    expect(said).toHaveLength(4)
  })
})

describe('a base configured but not usable is unavailable, said, never a fallback to state.json', () => {
  it('a password file that cannot be read', async () => {
    const said: string[] = []
    const memory = TeamMemory.fromEnv({ MNDT_MEMORY_HOST: 'memory-db', DSH_MNDT_ORG_SLUG: 'datanalysis', MNDT_MEMORY_APP_FILE: '/nonexistent/app' }, (line) => { said.push(line) })
    expect(memory?.status()).toEqual({ ok: false, reason: 'la mémoire est indisponible' })
    expect(said.join('\n')).toContain('the memory is unavailable')
    const service = new WorkbenchService({ store: new MemoryStore() })
    await service.remember({ scope: 'team', kind: 'fact', text: 'dans state.json', createdBy: owner })
    const api = apiOn(service, memory as TeamMemory)
    expect(await api({ method: 'GET', path: '/memory', ...as('owner') })).toEqual({ status: 503, body: { error: 'la mémoire est indisponible', code: 'memory-unavailable' } })
    const { page } = (await api({ method: 'GET', path: '/state', ...as('owner') })).body as { page: { memories: unknown[]; memoryUnavailable?: true } }
    expect([page.memories, page.memoryUnavailable]).toEqual([[], true])
  })

  it('no base named: state.json, as before', () => {
    expect(TeamMemory.fromEnv({}, () => undefined)).toBeUndefined()
  })
})

describe.skipIf(unavailable !== undefined)('the memory routes on a base', { timeout: 120_000 }, () => {
  let db: TestMemoryBase
  let memory: TeamMemory
  let api: ReturnType<typeof createMndtApi>
  let service: WorkbenchService
  let appFile: string
  beforeAll(async () => {
    db = await startMemoryBase()
    expect(db.migrate().status).toBe(0)
    appFile = join(mkdtempSync(join(tmpdir(), 'mndt-memroutes-')), 'app')
    writeFileSync(appFile, db.appPassword)
    memory = TeamMemory.fromEnv({ MNDT_MEMORY_HOST: db.host, DSH_MNDT_ORG_SLUG: 'datanalysis', MNDT_MEMORY_APP_FILE: appFile }, () => undefined) as TeamMemory
    service = new WorkbenchService({ store: new MemoryStore() })
    await service.remember({ scope: 'team', kind: 'decision', text: 'On facture au mois.', createdBy: owner })
    await service.remember({ scope: 'user', kind: 'preference', text: 'Léa préfère le matin.', createdBy: viewer })
    api = apiOn(service, memory)
  }, 120_000)
  afterAll(async () => {
    memory?.stop()
    await memory?.ready()?.close()
    db?.stop()
  })
  const get = async (who: 'owner' | 'viewer', query: Record<string, string> = {}) => api({ method: 'GET', path: '/memory', query, ...as(who) })
  const notes = async (who: 'owner' | 'viewer', query: Record<string, string> = {}) => ((await get(who, query)).body as { notes: Note[] }).notes
  const post = async (who: 'owner' | 'viewer', body: unknown) => api({ method: 'POST', path: '/memory', body: JSON.stringify(body), ...as(who) })

  it('before the base is ready, the memory says it is starting: 503 on its routes, on the page, in the search (never an empty memory)', async () => {
    expect(await get('owner')).toEqual({ status: 503, body: { error: 'la mémoire démarre', code: 'memory-unavailable' } })
    expect((await post('owner', { scope: 'team', kind: 'fact', text: 'x' })).status).toBe(503)
    const { page } = (await api({ method: 'GET', path: '/state', ...as('owner') })).body as { page: { memories: unknown[]; memoryUnavailable?: true } }
    expect([page.memories, page.memoryUnavailable]).toEqual([[], true])
    expect((await api({ method: 'GET', path: '/search', query: { q: 'facture' }, ...as('owner') })).body).toMatchObject({ memoryUnavailable: true })
  })

  it('at the start, state.json\'s notes are copied, once: the team\'s to the company, read by all; a personal one to its author alone', async () => {
    expect(await memory.start(async () => (await service.snapshot()).memories, () => undefined, quick)).toEqual({ ok: true })
    expect((await notes('owner')).map(note => [note.scope.kind, note.text])).toEqual([['company', 'On facture au mois.']])
    expect((await notes('viewer')).map(note => note.text).sort()).toEqual(['Léa préfère le matin.', 'On facture au mois.'])
    expect(((await get('owner')).body as { memories: { scope: string }[] }).memories.map(note => note.scope)).toEqual(['team'])
  })

  it('B\'s names: a scope by kind, the previous names still read, an unknown one refused', async () => {
    expect((await notes('viewer', { scope: 'person' })).map(note => note.scope)).toEqual([{ kind: 'person', id: viewer }])
    expect((await notes('viewer', { scope: 'user' })).map(note => note.scope.kind)).toEqual(['person'])
    expect((await notes('owner', { scope: 'team' })).map(note => note.scope)).toEqual([{ kind: 'company', id: 'datanalysis' }])
    expect((await get('owner', { scope: 'everyone' })).status).toBe(400)
  })

  it('a channel\'s note: read by its members alone, refused to who is not one, and never shown in the previous shape as anyone\'s', async () => {
    const channel = await service.createChannel({ title: 'Direction', members: [owner] }, owner)
    const written = await post('owner', { scope: 'group', channelId: channel.id, kind: 'decision', text: 'Budget validé.' })
    expect([written.status, (written.body as { note: Note; memory?: unknown }).note.scope, 'memory' in (written.body as object)]).toEqual([201, { kind: 'group', id: channel.id }, false])
    expect((await notes('owner', { scope: 'group', channelId: channel.id })).map(note => note.text)).toEqual(['Budget validé.'])
    expect(await notes('viewer', { scope: 'group' })).toEqual([])
    const legacyShapes = ((await get('owner')).body as { memories: { text: string }[] }).memories.map(note => note.text)
    expect(legacyShapes).not.toContain('Budget validé.')
    const { page } = (await api({ method: 'GET', path: '/state', ...as('owner') })).body as { page: { memories: { text: string }[] } }
    expect(page.memories.map(note => note.text)).not.toContain('Budget validé.')
    const outside = await service.createChannel({ title: 'Ailleurs', members: [viewer] }, viewer)
    expect(outside.members).not.toContain(owner)
    expect((await post('owner', { scope: 'group', channelId: outside.id, kind: 'fact', text: 'x' })).body).toEqual({ error: 'cette note sort de vos droits', code: 'not-allowed' })
    expect((await post('owner', { scope: 'group', kind: 'fact', text: 'x' })).status).toBe(400)
  })

  it('the client chooses neither a note\'s id nor its date: both are the host\'s', async () => {
    const written = await post('owner', { scope: 'team', kind: 'fact', text: 'daté par l’hôte', id: 'mem_mine', createdAt: '2001-01-01T00:00:00.000Z' })
    const note = (written.body as { note: Note & { createdAt: string } }).note
    expect([written.status, note.id === 'mem_mine', note.createdAt.startsWith('2001')]).toEqual([201, false, false])
  })

  // B's names on each note: canErase, an owner's alone (the DELETE's guard); eraseRetentionDays, the backups' days.
  it('serves canErase and eraseRetentionDays', async () => {
    const owners = (await get('owner')).body as { notes: (Note & { canErase: boolean })[]; eraseRetentionDays: number }
    const viewers = (await get('viewer')).body as { notes: (Note & { canErase: boolean })[]; eraseRetentionDays: number }
    expect(owners.notes.length).toBeGreaterThan(0)
    expect([owners.notes.every(note => note.canErase), viewers.notes.some(note => note.canErase)]).toEqual([true, false])
    expect([owners.eraseRetentionDays, viewers.eraseRetentionDays]).toEqual([7, 7])
  })

  it('with a base, the old route\'s shapes are gone: a note goes to a channel only, by its author (memoryCards.spec.ts)', async () => {
    const company = (await notes('owner', { scope: 'company' }))[0]
    const old = await api({ method: 'POST', path: `/memory/${company?.id}/scope`, body: JSON.stringify({ scope: 'user' }), ...as('owner') })
    expect([old.status, (old.body as { code?: string }).code]).toEqual([400, 'invalid'])
  })

  it('an erasure: an owner\'s alone, of any note (another\'s personal one), out of the base and out of state.json, and never back after a restart', async () => {
    const personal = (await notes('viewer', { scope: 'person' }))[0]
    expect(personal?.text).toBe('Léa préfère le matin.')
    expect((await api({ method: 'DELETE', path: `/memory/${personal?.id}`, ...as('viewer') })).status).toBe(403)
    expect(await api({ method: 'DELETE', path: `/memory/${personal?.id}`, ...as('owner') })).toEqual({ status: 200, body: { erased: 1 } })
    expect(await api({ method: 'DELETE', path: `/memory/${personal?.id}`, ...as('owner') })).toEqual({ status: 404, body: { error: 'note introuvable', code: 'not-found' } })
    expect(await notes('viewer', { scope: 'person' })).toEqual([])
    // state.json no longer holds its text.
    expect(JSON.stringify((await service.snapshot()).memories)).not.toContain('Léa préfère le matin.')
    // A restart: a new process copies nothing again, the note stays erased.
    const again = TeamMemory.fromEnv({ MNDT_MEMORY_HOST: db.host, DSH_MNDT_ORG_SLUG: 'datanalysis', MNDT_MEMORY_APP_FILE: appFile }, () => undefined) as TeamMemory
    expect(await again.start(async () => (await service.snapshot()).memories, () => undefined, quick)).toEqual({ ok: true })
    expect(await again.ready()?.notes({ actor: viewer })).toEqual([])
    await again.ready()?.close()
  })

  it('the search finds the notes in the base, those its reader may read alone', async () => {
    await post('owner', { scope: 'user', kind: 'fact', text: 'Le renouvellement Orange est en janvier.' })
    const hits = async (who: 'owner' | 'viewer') => ((await api({ method: 'GET', path: '/search', query: { q: 'renouvellement' }, ...as(who) })).body as { hits: { kind: string }[] }).hits
    expect((await hits('owner')).filter(hit => hit.kind === 'memory')).toHaveLength(1)
    expect((await hits('viewer')).filter(hit => hit.kind === 'memory')).toHaveLength(0)
  })

  it('the base gone: the reads say the memory is unavailable, in the host\'s words', async () => {
    db.stop()
    expect(await get('owner')).toEqual({ status: 503, body: { error: 'la mémoire est indisponible', code: 'memory-unavailable' } })
    expect((await post('owner', { scope: 'team', kind: 'fact', text: 'x' })).body).toEqual({ error: 'la mémoire est indisponible', code: 'memory-unavailable' })
    const { page } = (await api({ method: 'GET', path: '/state', ...as('owner') })).body as { page: { memoryUnavailable?: true } }
    expect(page.memoryUnavailable).toBe(true)
  })
})

describe.skipIf(unavailable !== undefined)('the domains (memory PR 3): the catalog, each member\'s, and what they open', { timeout: 120_000 }, () => {
  let db: TestMemoryBase
  let memory: TeamMemory
  let api: ReturnType<typeof createMndtApi>
  let files: { catalog: string; grants: string }
  beforeAll(async () => {
    db = await startMemoryBase()
    expect(db.migrate().status).toBe(0)
    const dir = mkdtempSync(join(tmpdir(), 'mndt-memdomains-'))
    writeFileSync(join(dir, 'app'), db.appPassword)
    files = { catalog: join(dir, 'domains.json'), grants: join(dir, 'grants.json') }
    writeFileSync(files.grants, JSON.stringify({ grants: [
      { subject: owner, role: 'owner', domains: [], domainsVersion: 0 }, { subject: viewer, role: 'viewer' }, { subject: 'adm@datanalysis.re', role: 'admin' },
    ] }))
    memory = TeamMemory.fromEnv({ MNDT_MEMORY_HOST: db.host, DSH_MNDT_ORG_SLUG: 'datanalysis', MNDT_MEMORY_APP_FILE: join(dir, 'app') }, () => undefined) as TeamMemory
    const service = new WorkbenchService({ store: new MemoryStore() })
    expect(await memory.start(async () => [], () => undefined, quick)).toEqual({ ok: true })
    api = createMndtApi({
      service, memory, domainsFiles: files,
      runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: { tokens: { 'tok-owner': { user: owner }, 'tok-viewer': { user: viewer }, 'tok-admin': { user: 'adm@datanalysis.re' } } },
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }, { subject: 'adm@datanalysis.re', role: 'admin' }] }) },
    })
  }, 120_000)
  afterAll(async () => {
    memory?.stop()
    await memory?.ready()?.close()
    db?.stop()
  })
  const call = async (who: 'owner' | 'viewer' | 'admin', method: string, path: string, body?: unknown) =>
    api({ method, path, ...as(who), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const texts = async (who: 'owner' | 'viewer') => (((await call(who, 'GET', '/memory')).body as { notes: Note[] }).notes ?? []).map(note => note.text)

  it('a company note of a domain: read by its holders alone; given to a member on the version read; taken back with the domain', async () => {
    expect((await call('owner', 'POST', '/domains', { id: 'finance', label: 'Finance' })).status).toBe(201)
    expect((await call('viewer', 'POST', '/domains', { id: 'rh' })).status).toBe(403)
    // The owner first gives themself the domain, then writes a note for it.
    expect((await call('owner', 'POST', `/members/${owner}/domains`, { domains: ['finance'], version: 0 })).body).toEqual({ domains: ['finance'], domainsVersion: 1 })
    const board = memory.ready()
    await board?.write({ actor: owner, role: 'owner', domains: ['finance'] }, {
      id: 'mem_fin', scope: { kind: 'company', id: 'datanalysis' }, audience: { minRole: 'viewer', domains: ['finance'] }, kind: 'fact', text: 'La trésorerie tient trois mois.', createdBy: owner,
    })
    expect(await texts('viewer')).not.toContain('La trésorerie tient trois mois.')
    const members = ((await call('owner', 'GET', '/members')).body as { members: { subject: string; domains: string[]; domainsVersion: number }[] }).members
    expect(members.map(line => [line.subject, line.domains, line.domainsVersion])).toEqual([[owner, ['finance'], 1], [viewer, [], 0], ['adm@datanalysis.re', [], 0]])
    expect((await call('owner', 'POST', `/members/${viewer}/domains`, { domains: ['finance'], version: 0 })).body).toEqual({ domains: ['finance'], domainsVersion: 1 })
    expect(await texts('viewer')).toContain('La trésorerie tient trois mois.')
    // A change on the version read before: refused, said.
    expect(await call('owner', 'POST', `/members/${viewer}/domains`, { domains: [], version: 0 }))
      .toEqual({ status: 409, body: { error: 'ses domaines ont changé depuis votre lecture : relisez-les', code: 'domains-changed' } })
    const catalog = (await call('viewer', 'GET', '/domains')).body as { domains: { id: string; members: string[] }[]; suggestions: { id: string }[] }
    expect(catalog.domains).toEqual([{ id: 'finance', label: 'Finance', members: [owner, viewer] }])
    expect(catalog.suggestions.map(domain => domain.id)).not.toContain('finance')
    expect((await call('owner', 'GET', '/domains/finance/impact')).body).toEqual({ notes: 1 })
    // At the reader's own level: a note kept for the owners counts for an owner, never for an admin.
    await board?.write({ actor: owner, role: 'owner', domains: ['finance'] }, {
      id: 'mem_fin_owners', scope: { kind: 'company', id: 'datanalysis' }, audience: { minRole: 'owner', domains: ['finance'] }, kind: 'fact', text: 'Entre owners.', createdBy: owner,
    })
    expect([(await call('owner', 'GET', '/domains/finance/impact')).body, (await call('admin', 'GET', '/domains/finance/impact')).body]).toEqual([{ notes: 2 }, { notes: 1 }])
    // A malformed member: 400, never 503.
    expect((await call('owner', 'POST', '/members/%E0%A4%A/domains', { domains: [], version: 0 })).status).toBe(400)
    expect((await call('owner', 'DELETE', '/domains/finance')).body).toEqual({ removed: 'finance' })
    expect(await texts('viewer')).not.toContain('La trésorerie tient trois mois.')
  })

  it('no role file: the domains are not this space\'s, said', async () => {
    const service = new WorkbenchService({ store: new MemoryStore() })
    const without = createMndtApi({
      service, memory, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: { tokens: { 'tok-owner': { user: owner } } },
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
    })
    expect((await without({ method: 'GET', path: '/domains', ...as('owner') })).body).toMatchObject({ code: 'no-domains' })
  })
})
