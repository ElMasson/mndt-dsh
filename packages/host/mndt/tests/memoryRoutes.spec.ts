/**
 * The memory routes on a space with a base (memory phase 1): unavailable is
 * said, never empty; state.json's notes are copied at the start; each person
 * reads what the base's rules give them; a note is moved, never rewritten.
 * Against the production image (tests/support/memory-db.ts); skipped, and said,
 * without Docker.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { MemoryBase } from '../src/memory/base.ts'
import { TeamMemory } from '../src/memory/team-memory.ts'
import { memoryBaseUnavailable, startMemoryBase } from './support/memory-db.ts'
import type { TestMemoryBase } from './support/memory-db.ts'

const unavailable = memoryBaseUnavailable()
if (unavailable !== undefined) console.warn(`memoryRoutes.spec.ts: ${unavailable}`)

const owner = 'duke@datanalysis.re'
const viewer = 'lea@datanalysis.re'
const as = (who: 'owner' | 'viewer') => ({ authorization: `Bearer tok-${who}` })
type Note = { id: string; scope: { kind: string; id: string }; text: string; audience?: unknown }

describe.skipIf(unavailable !== undefined)('the memory routes on a base', { timeout: 120_000 }, () => {
  let db: TestMemoryBase
  let memory: TeamMemory
  let api: ReturnType<typeof createMndtApi>
  let service: WorkbenchService
  beforeAll(async () => {
    db = await startMemoryBase()
    memory = new TeamMemory(new MemoryBase({ host: db.host, ownerPassword: db.ownerPassword, appPassword: db.appPassword }), 'datanalysis')
    service = new WorkbenchService({ store: new MemoryStore() })
    await service.remember({ scope: 'team', kind: 'decision', text: 'On facture au mois.', createdBy: owner })
    await service.remember({ scope: 'user', kind: 'preference', text: 'Le propriétaire préfère le matin.', createdBy: owner })
    api = createMndtApi({
      service,
      runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      memory,
      identity: { tokens: { 'tok-owner': { user: owner }, 'tok-viewer': { user: viewer } } },
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }] }) },
    })
  }, 120_000)
  afterAll(async () => {
    await memory?.base.close()
    db?.stop()
  })
  const get = async (who: 'owner' | 'viewer', query: Record<string, string> = {}) => api({ method: 'GET', path: '/memory', query, ...as(who) })
  const notes = async (who: 'owner' | 'viewer', query: Record<string, string> = {}) => ((await get(who, query)).body as { notes: Note[] }).notes
  const post = async (who: 'owner' | 'viewer', body: unknown) => api({ method: 'POST', path: '/memory', body: JSON.stringify(body), ...as(who) })

  it('before the base is ready, the memory says it is unavailable: 503 on its routes, and the page says it (never an empty memory)', async () => {
    expect(await get('owner')).toEqual({ status: 503, body: { error: 'la mémoire démarre', code: 'memory-unavailable' } })
    expect((await post('owner', { scope: 'team', kind: 'fact', text: 'x' })).status).toBe(503)
    const { page } = (await api({ method: 'GET', path: '/state', ...as('owner') })).body as { page: { memories: unknown[]; memoryUnavailable?: true } }
    expect([page.memories, page.memoryUnavailable]).toEqual([[], true])
  })

  it('at the start, state.json\'s notes are copied: the team\'s to the company, read by all; a personal one to its author alone', async () => {
    expect(await memory.start((await service.snapshot()).memories, () => undefined, 1, 0)).toEqual({ ok: true })
    expect((await notes('viewer')).map(note => [note.scope.kind, note.text])).toEqual([['company', 'On facture au mois.']])
    expect((await notes('owner')).map(note => note.text).sort()).toEqual(['Le propriétaire préfère le matin.', 'On facture au mois.'])
    // The previous shape still served, for the screen that reads it.
    expect(((await get('viewer')).body as { memories: { scope: string }[] }).memories.map(note => note.scope)).toEqual(['team'])
  })

  it('B\'s names: a scope by kind, the previous names still read, an unknown one refused', async () => {
    expect((await notes('owner', { scope: 'person' })).map(note => note.scope)).toEqual([{ kind: 'person', id: owner }])
    expect((await notes('owner', { scope: 'user' })).map(note => note.scope.kind)).toEqual(['person'])
    expect((await notes('owner', { scope: 'team' })).map(note => note.scope)).toEqual([{ kind: 'company', id: 'datanalysis' }])
    expect((await get('owner', { scope: 'everyone' })).status).toBe(400)
  })

  it('a channel\'s note: read by its members alone, and refused to who is not one', async () => {
    const channel = await service.createChannel({ title: 'Direction', members: [owner] }, owner)
    const written = await post('owner', { scope: 'group', channelId: channel.id, kind: 'decision', text: 'Budget validé.' })
    expect(written.status).toBe(201)
    expect((written.body as { note: Note }).note.scope).toEqual({ kind: 'group', id: channel.id })
    expect((await notes('owner', { scope: 'group', channelId: channel.id })).map(note => note.text)).toEqual(['Budget validé.'])
    expect(await notes('viewer', { scope: 'group' })).toEqual([])
    // Writing in a channel one is not a member of: refused by the base.
    const outside = await service.createChannel({ title: 'Ailleurs', members: [viewer] }, viewer)
    expect(outside.members).not.toContain(owner)
    expect((await post('owner', { scope: 'group', channelId: outside.id, kind: 'fact', text: 'x' })).body).toEqual({ error: 'cette note sort de vos droits', code: 'not-allowed' })
    expect((await post('owner', { scope: 'group', kind: 'fact', text: 'x' })).status).toBe(400)
  })

  it('a note is moved, never rewritten: the new one replaces it, the old one is no longer read; only its author moves it', async () => {
    const personal = (await notes('owner', { scope: 'person' }))[0]
    const moved = await api({ method: 'POST', path: `/memory/${personal?.id}/scope`, body: JSON.stringify({ scope: 'team' }), ...as('owner') })
    expect(moved.status).toBe(200)
    const body = moved.body as { note: Note; supersedes: string }
    expect([body.note.scope.kind, body.supersedes, body.note.id === personal?.id]).toEqual(['company', personal?.id, false])
    expect((await notes('viewer')).map(note => note.text)).toContain('Le propriétaire préfère le matin.')
    expect((await notes('owner')).some(note => note.id === personal?.id)).toBe(false)
    // The viewer reads the company's notes but wrote none of them: refused, never moved.
    const company = (await notes('viewer', { scope: 'company' }))[0]
    const refused = await api({ method: 'POST', path: `/memory/${company?.id}/scope`, body: JSON.stringify({ scope: 'user' }), ...as('viewer') })
    expect(refused.status).toBe(403)
  })

  it('the search finds the notes in the base, those its reader may read alone', async () => {
    await post('owner', { scope: 'user', kind: 'fact', text: 'Le renouvellement Orange est en janvier.' })
    const hits = async (who: 'owner' | 'viewer') => ((await api({ method: 'GET', path: '/search', query: { q: 'renouvellement' }, ...as(who) })).body as { hits: { kind: string }[] }).hits
    expect((await hits('owner')).filter(hit => hit.kind === 'memory')).toHaveLength(1)
    expect((await hits('viewer')).filter(hit => hit.kind === 'memory')).toHaveLength(0)
  })
})
