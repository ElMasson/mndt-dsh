/**
 * The memory's cards (memory PR 3, B's names): an agent proposes a note from its
 * turn; the host resolves its scope from that turn; a person approves it, and the
 * note is written in their name within what the base lets them write. canApprove
 * and refusedBecause come from the base's own rule. A note moves by a card its
 * author approves. Against the production image; skipped, and said, without Docker.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Channel } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { TeamMemory } from '../src/memory/team-memory.ts'
import type { TurnScheduler } from '../src/turns.ts'
import { memoryBaseUnavailable, startMemoryBase } from './support/memory-db.ts'
import type { TestMemoryBase } from './support/memory-db.ts'

const unavailable = memoryBaseUnavailable()
if (unavailable !== undefined) console.warn(`memoryCards.spec.ts: ${unavailable}`)

const owner = 'duke@datanalysis.re'
const operator = 'op@datanalysis.re'
const viewer = 'lea@datanalysis.re'
const admin = 'adm@datanalysis.re'
const SHOWS = { 'x-mndt-shows-proposal': '1' }
interface Card {
  id: string
  kind: string
  canApprove?: boolean
  canDecide?: boolean
  refusedBecause?: string
  memoryProposal?: { scope: { kind: string; id: string } }
}

describe.skipIf(unavailable !== undefined)('the memory\'s cards', { timeout: 120_000 }, () => {
  let db: TestMemoryBase
  let memory: TeamMemory
  let service: WorkbenchService
  type Answer = Promise<{ status: number; body: Record<string, unknown> }>
  type Call = (method: string, path: string, who: string, body?: unknown, headers?: Record<string, string>) => Answer
  let call: Call
  let rawApi: ReturnType<typeof createMndtApi>
  let build: () => Call
  let channel: Channel
  let agentId: string
  let run: (messageId: string, channelId?: string) => void
  let askedId: string
  beforeAll(async () => {
    db = await startMemoryBase()
    expect(db.migrate().status).toBe(0)
    const dir = mkdtempSync(join(tmpdir(), 'mndt-memcards-'))
    writeFileSync(join(dir, 'app'), db.appPassword)
    memory = TeamMemory.fromEnv({ MNDT_MEMORY_HOST: db.host, DSH_MNDT_ORG_SLUG: 'datanalysis', MNDT_MEMORY_APP_FILE: join(dir, 'app') }, () => undefined) as TeamMemory
    expect(await memory.start(async () => [], () => undefined, { firstMs: 10, maxMs: 50 })).toEqual({ ok: true })
    service = new WorkbenchService({ store: new MemoryStore() })
    let running: { turnId: string; channelId: string; messageId: string; agent: { id: string; handle: string } } | undefined
    const turns = { current: () => running, launch: () => undefined, stop: () => undefined } as unknown as TurnScheduler
    // A host over the space's state: building another one is a restart (nothing kept in memory).
    build = () => {
      const api = rawApi = createMndtApi({
        service, memory, turns, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
        identity: { tokens: { owner: { user: owner }, operator: { user: operator }, viewer: { user: viewer }, admin: { user: admin } } },
        grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }, { subject: viewer, role: 'viewer' }, { subject: admin, role: 'admin' }] }) },
      })
      return async (method, path, who, body, headers) => {
        const answer = await api({ method, path, authorization: `Bearer ${who}`, ...(headers === undefined ? {} : { headers }), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
        return { status: answer.status, body: answer.body as Record<string, unknown> }
      }
    }
    call = build()
    agentId = ((await call('POST', '/agents', 'owner', { handle: 'compta', name: 'Compta', provider: 'scaleway-genapi', model: 'deepseek-v4.1-flash', eurPerMonth: 5 })).body.agent as { id: string }).id
    channel = (await call('POST', '/channels', 'owner', { name: 'finances', members: [operator, viewer, admin] })).body.channel as Channel
    run = (messageId, channelId = channel.id) => { running = { turnId: 'run_1', channelId, messageId, agent: { id: agentId, handle: 'compta' } } }
    const asked = await service.postMessage(channel.id, operator, '@compta retiens ça')
    askedId = asked.id
    run(asked.id)
  }, 120_000)
  afterAll(async () => {
    memory?.stop()
    await memory?.ready()?.close()
    db?.stop()
  })
  const propose = (memoryAsked: unknown, kind = 'propose_memory') => call('POST', '/approvals', 'operator', { kind, payload: {}, memory: memoryAsked }, { 'x-mndt-run': 'run_1' })
  const cardOf = async (who: string, id: string) => ((await call('GET', '/approvals', who)).body.approvals as Card[]).find(card => card.id === id)
  const texts = async (who: string) => (((await call('GET', '/memory', who)).body.notes ?? []) as { text: string; createdBy: string; scope: { kind: string } }[])

  it('asked from a channel turn only; the host gives the scope: the asker, the channel, the agent, the company (who reads it said)', async () => {
    expect((await call('POST', '/approvals', 'operator', { kind: 'propose_memory', payload: {}, memory: { kind: 'fact', text: 'x', scope: 'group' } })).status).toBe(400)
    const scope = async (asked: Record<string, unknown>) => ((await propose({ kind: 'fact', text: 'une note', ...asked })).body.approval as Card).memoryProposal?.scope
    expect(await scope({ scope: 'person' })).toEqual({ kind: 'person', id: operator })
    expect(await scope({ scope: 'group' })).toEqual({ kind: 'group', id: channel.id })
    expect(await scope({ scope: 'agent' })).toEqual({ kind: 'agent', id: agentId })
    expect(await scope({ scope: 'company', minRole: 'admin' })).toEqual({ kind: 'company', id: 'datanalysis' })
    expect((await propose({ kind: 'fact', text: 'x', scope: 'company' })).body).toMatchObject({ code: 'memory-card-invalid' })
    expect((await propose({ kind: 'rumeur', text: 'x', scope: 'group' })).status).toBe(400)
    expect((await propose({ kind: 'fact', text: '', scope: 'group' })).status).toBe(400)
  })

  it('a personal note: its card goes to the person\'s lane alone (never the channel, never a decider from outside); they approve it, in their name', async () => {
    const asked = await propose({ kind: 'preference', text: 'Je préfère les relances le lundi.', scope: 'person' })
    const card = asked.body.approval as Card & { channelId?: string; messageId?: string }
    // Said to the agent: it waits in the person's lane, not in the channel (14th D).
    expect(asked.body.filed).toBe('person-lane')
    expect((await propose({ kind: 'fact', text: 'Le point du lundi est à 9 h.', scope: 'group' })).body.filed).toBe('this-channel')
    const lane = await service.laneOf(operator)
    expect([card.channelId, card.messageId]).toEqual([lane.id, undefined])
    // Where it was asked: from the running turn, to its person alone; never the kept field itself.
    expect(card).not.toHaveProperty('askedFrom')
    expect(card).not.toHaveProperty('askedIn')
    expect(await cardOf('operator', card.id)).toMatchObject({ askedIn: { channelId: channel.id, messageId: askedId } })
    expect(await cardOf('operator', card.id)).not.toHaveProperty('askedFrom')
    // The channel's other member and the owner do not read it: its text is personal.
    expect(await cardOf('viewer', card.id)).toBeUndefined()
    expect(await cardOf('owner', card.id)).toBeUndefined()
    expect(await cardOf('operator', card.id)).toMatchObject({ canApprove: true, canDecide: true })
    // A Lecteur approves nothing: refused before the card is even looked up (#235).
    expect((await call('POST', `/approvals/${card.id}/decide`, 'viewer', { decision: 'approved' }, SHOWS)).body).toMatchObject({ code: 'read-only' })
    expect((await call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'approved' })).body).toMatchObject({ code: 'shows-proposal-required' })
    expect((await call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'approved' }, SHOWS)).status).toBe(200)
    expect((await texts('operator')).find(note => note.text === 'Je préfère les relances le lundi.')).toMatchObject({ createdBy: operator, scope: { kind: 'person' } })
    expect((await texts('viewer')).map(note => note.text)).not.toContain('Je préfère les relances le lundi.')
    expect((await call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'approved' }, SHOWS)).body).toMatchObject({ code: 'decided' })
  })

  it('a company note above someone\'s role: they are told why; an owner approves it; the agent\'s memory is an owner\'s or an admin\'s', async () => {
    const company = (await propose({ kind: 'decision', text: 'Les marges restent entre admins.', scope: 'company', minRole: 'admin' })).body.approval as Card
    // A company note: an owner or an admin alone approves it (never a viewer writing what everyone reads).
    expect(await cardOf('operator', company.id)).toMatchObject({ canApprove: false, refusedBecause: 'role-too-low' })
    expect(await cardOf('viewer', company.id)).toMatchObject({ canApprove: false, refusedBecause: 'role-too-low' })
    expect((await call('POST', `/approvals/${company.id}/decide`, 'owner', { decision: 'approved' }, SHOWS)).status).toBe(200)
    expect((await texts('owner')).map(note => note.text)).toContain('Les marges restent entre admins.')
    expect((await texts('operator')).map(note => note.text)).not.toContain('Les marges restent entre admins.')
    const agentCard = (await propose({ kind: 'preference', text: 'Compta répond en euros.', scope: 'agent' })).body.approval as Card
    expect(await cardOf('operator', agentCard.id)).toMatchObject({ canApprove: false, refusedBecause: 'owner-or-admin' })
    expect((await call('POST', `/approvals/${agentCard.id}/decide`, 'owner', { decision: 'approved' }, SHOWS)).status).toBe(200)
    expect((await memory.ready()?.notes({ actor: '', agent: agentId }))?.map(note => note.text)).toEqual(['Compta répond en euros.'])
  })

  it('a decider still meets the base\'s rule (writable()): an audience above them, a domain they lack', async () => {
    const owners = (await propose({ kind: 'fact', text: 'Entre owners seulement.', scope: 'company', minRole: 'owner' })).body.approval as Card
    const finance = (await propose({ kind: 'fact', text: 'La trésorerie du mois.', scope: 'company', minRole: 'admin', domains: ['finance'] })).body.approval as Card
    // An admin is a decider, yet the base says no: the card says why, and the decision is refused, the card still pending.
    expect(await cardOf('admin', owners.id)).toMatchObject({ canApprove: false, refusedBecause: 'role-too-low' })
    expect(await cardOf('admin', finance.id)).toMatchObject({ canApprove: false, refusedBecause: 'domain-missing' })
    const refused = await call('POST', `/approvals/${finance.id}/decide`, 'admin', { decision: 'approved' }, SHOWS)
    expect([refused.status, refused.body.refusedBecause]).toEqual([403, 'domain-missing'])
    expect(await cardOf('owner', finance.id)).toMatchObject({ canApprove: false, refusedBecause: 'domain-missing' })
    expect(await cardOf('owner', owners.id)).toMatchObject({ canApprove: true })
  })

  it('a personal note moves by a card its author approves, from their lane: the old one no longer read, the new one where it goes', async () => {
    const lane = await service.laneOf(owner)
    run((await service.postMessage(lane.id, owner, '@compta retiens ma préférence')).id, lane.id)
    try {
      const kept = (await call('POST', '/approvals', 'owner', { kind: 'propose_memory', payload: {}, memory: { kind: 'decision', text: 'On facture le 5.', scope: 'person' } },
        { 'x-mndt-run': 'run_1' })).body.approval as Card
      expect((await call('POST', `/approvals/${kept.id}/decide`, 'owner', { decision: 'approved' }, SHOWS)).status).toBe(200)
      const note = (await texts('owner')).find(one => one.text === 'On facture le 5.') as unknown as { id: string }
      const move = (await call('POST', '/approvals', 'owner', { kind: 'propose_memory_scope', payload: {}, memory: { noteId: note.id, scope: 'company', minRole: 'viewer' } },
        { 'x-mndt-run': 'run_1' })).body.approval as Card
      expect((await call('POST', `/approvals/${move.id}/decide`, 'owner', { decision: 'approved' }, SHOWS)).status).toBe(200)
      expect((await texts('viewer')).find(one => one.text === 'On facture le 5.')).toMatchObject({ scope: { kind: 'company' }, createdBy: owner })
      expect((await texts('owner')).filter(one => one.text === 'On facture le 5.')).toHaveLength(1)
    } finally {
      run((await service.postMessage(channel.id, operator, '@compta retiens ça')).id)
    }
  })

  it('a scope card names a note this turn reads, somewhere else, never a lane (recette of the eleventh, 22/12)', async () => {
    const field = async (asked: Record<string, unknown>) => {
      const answer = await propose(asked, 'propose_memory_scope')
      return [answer.status, answer.body.code, answer.body.field]
    }
    // An id the turn was never served (invented), and a personal note a team channel's turn does not read.
    expect(await field({ noteId: 'mem_invente', scope: 'group' })).toEqual([400, 'memory-card-invalid', 'note-unreadable'])
    const mine = (await texts('operator')).find(note => note.text === 'Je préfère les relances le lundi.') as unknown as { id: string }
    expect(await field({ noteId: mine.id, scope: 'group' })).toEqual([400, 'memory-card-invalid', 'note-unreadable'])
    // A channel's note « moved » to that very channel: nothing to move.
    const group = (await propose({ kind: 'fact', text: 'Déjà dans le canal.', scope: 'group' })).body.approval as Card
    expect((await call('POST', `/approvals/${group.id}/decide`, 'admin', { decision: 'approved' }, SHOWS)).status).toBe(200)
    const there = (await texts('operator')).find(note => note.text === 'Déjà dans le canal.') as unknown as { id: string }
    // A channel's note never moves (its audience is the channel's): not-personal (C on #215).
    expect(await field({ noteId: there.id, scope: 'group' })).toEqual([400, 'memory-card-invalid', 'not-personal'])
    expect(await field({ noteId: there.id, scope: 'company', minRole: 'viewer' })).toEqual([400, 'memory-card-invalid', 'not-personal'])
    // From a lane, « group » is the lane itself: refused, the way to a channel said.
    const lane = await service.laneOf(operator)
    run((await service.postMessage(lane.id, operator, '@compta partage ma note avec #test')).id, lane.id)
    try {
      const refused = await propose({ noteId: mine.id, scope: 'group' }, 'propose_memory_scope')
      expect([refused.status, refused.body.field]).toEqual([400, 'lane-target'])
      expect(String(refused.body.error)).toContain('Mémoire')
      // A personal note « moved » to the person it is already for: nothing to move.
      const same = await propose({ noteId: mine.id, scope: 'person' }, 'propose_memory_scope')
      expect([same.status, same.body.field]).toEqual([400, 'same-scope'])
    } finally {
      run((await service.postMessage(channel.id, operator, '@compta retiens ça')).id)
    }
  })

  it('its author shares a personal note with a channel (« Partager avec un canal », ticket 8)', async () => {
    const mine = (await texts('operator')).find(note => note.text === 'Je préfère les relances le lundi.') as unknown as { id: string }
    const share = (who: string, id: string, scope: unknown) => call('POST', `/memory/${id}/scope`, who, { scope })
    const lane = await service.laneOf(operator)
    const outside = (await call('POST', '/channels', 'owner', { name: 'direction', members: [admin] })).body.channel as Channel
    expect((await share('operator', mine.id, { kind: 'person', id: operator })).body).toMatchObject({ code: 'invalid' })
    expect((await share('viewer', mine.id, { kind: 'group', id: channel.id })).body).toMatchObject({ code: 'read-only' })
    expect((await share('operator', mine.id, { kind: 'group', id: 'chn_absent' })).body).toMatchObject({ code: 'unknown-channel' })
    expect((await share('operator', mine.id, { kind: 'group', id: lane.id })).body).toMatchObject({ code: 'unknown-channel' })
    expect((await share('operator', mine.id, { kind: 'group', id: outside.id })).body).toMatchObject({ code: 'not-a-member' })
    expect((await texts('viewer')).find(note => note.text === 'Je préfère les relances le lundi.')).toBeUndefined()
    const shared = await share('operator', mine.id, { kind: 'group', id: channel.id })
    expect(shared.status).toBe(200)
    expect(shared.body.note).toMatchObject({ scope: { kind: 'group', id: channel.id }, createdBy: operator })
    expect((await texts('viewer')).find(note => note.text === 'Je préfère les relances le lundi.')).toMatchObject({ scope: { kind: 'group' } })
    const now = (await texts('operator')).find(note => note.text === 'Je préfère les relances le lundi.') as unknown as { id: string }
    // Not its author: a member who reads it now does not move it (a Lecteur is refused before, #235).
    expect((await share('viewer', now.id, { kind: 'group', id: channel.id })).body).toMatchObject({ code: 'read-only' })
    expect((await share('admin', now.id, { kind: 'group', id: channel.id })).body).toMatchObject({ code: 'not-author' })
    // A note that is not personal never moves this way, even by its author (C on #215): a channel's note
    // to another channel, a company note of a narrow audience to a channel, the target's reader sees nothing.
    const other = (await call('POST', '/channels', 'owner', { name: 'general', members: [operator, viewer, admin] })).body.channel as Channel
    expect((await share('operator', now.id, { kind: 'group', id: other.id })).body).toMatchObject({ code: 'not-personal' })
    const base = memory.ready()
    if (base === undefined) throw new Error('no base')
    await base.write({ actor: admin, role: 'admin' }, { id: 'mem_company_admins', scope: { kind: 'company', id: 'datanalysis' }, audience: { minRole: 'admin', domains: [] },
      kind: 'fact', text: 'Marge cible 42 %.', createdBy: admin })
    expect((await share('admin', 'mem_company_admins', { kind: 'group', id: other.id })).body).toMatchObject({ code: 'not-personal' })
    expect((await texts('viewer')).map(note => note.text)).not.toContain('Marge cible 42 %.')
    // A body that is not JSON: 400, never 500.
    expect((await rawApi({ method: 'POST', path: `/memory/${now.id}/scope`, authorization: 'Bearer operator', body: '{cassé' })).status).toBe(400)
  })

  it('two approvals at once: one decision, one note (the card\'s transition first, the note\'s id the card\'s)', async () => {
    const card = (await propose({ kind: 'fact', text: 'Une seule fois.', scope: 'person' })).body.approval as Card
    const both = await Promise.all([1, 2].map(() => call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'approved' }, SHOWS)))
    expect(both.map(answer => answer.status).sort()).toEqual([200, 409])
    expect((await texts('operator')).filter(note => note.text === 'Une seule fois.')).toHaveLength(1)
    expect((await memory.ready()?.note({ actor: operator }, `mem_${card.id}`))?.text).toBe('Une seule fois.')
  })

  it('a note the base refuses: the card goes back to pending, never approved without its note', async () => {
    // Its id taken already (by the previous test's card, under the derived id): the base refuses a second note.
    const card = (await propose({ kind: 'fact', text: 'Refusée par la base.', scope: 'person' })).body.approval as Card
    await memory.ready()?.write({ actor: operator }, { id: `mem_${card.id}`, scope: { kind: 'person', id: operator }, kind: 'fact', text: 'déjà là', createdBy: operator })
    expect((await call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'approved' }, SHOWS)).status).toBe(400)
    expect(((await call('GET', '/approvals', 'operator')).body.approvals as Card[]).find(one => one.id === card.id)).toMatchObject({ canApprove: true })
  })

  const stateOf = async (id: string) => (await service.snapshot()).approvals.find(card => card.id === id)

  it('the note and the card back to pending both failing: the card waits in writing, and a restart replays it (never an orphan)', async () => {
    const card = (await propose({ kind: 'fact', text: 'Rejouée au redémarrage.', scope: 'person' })).body.approval as Card
    const base = memory.ready()
    if (base === undefined) throw new Error('no base')
    const write = vi.spyOn(base, 'write').mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }))
    const reopen = vi.spyOn(service, 'reopenApproval').mockRejectedValueOnce(new Error('disk full'))
    expect((await call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'approved' }, SHOWS)).status).toBe(503)
    write.mockRestore()
    reopen.mockRestore()
    expect(await stateOf(card.id)).toMatchObject({ state: 'writing', decidedBy: operator })
    // A restart: a new host over the same state; the first read of the cards replays it.
    call = build()
    await call('GET', '/approvals', 'operator')
    expect(await stateOf(card.id)).toMatchObject({ state: 'approved', noteId: `mem_${card.id}` })
    expect((await base.note({ actor: operator }, `mem_${card.id}`))?.text).toBe('Rejouée au redémarrage.')
  })

  it('the note written, the card unable to follow: replayed, it finds its own note: one note, the card approved', async () => {
    const card = (await propose({ kind: 'fact', text: 'Écrite, carte en retard.', scope: 'person' })).body.approval as Card
    const noted = vi.spyOn(service, 'noteApproval').mockRejectedValueOnce(new Error('disk full'))
    expect((await call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'approved' }, SHOWS)).status).toBe(503)
    noted.mockRestore()
    expect(await stateOf(card.id)).toMatchObject({ state: 'writing' })
    call = build()
    await call('GET', '/approvals', 'operator')
    expect(await stateOf(card.id)).toMatchObject({ state: 'approved', noteId: `mem_${card.id}` })
    expect((await texts('operator')).filter(note => note.text === 'Écrite, carte en retard.')).toHaveLength(1)
  })

  it('replayed and refused by the base: back to pending, the refusal said', async () => {
    const card = (await propose({ kind: 'fact', text: 'Rejouée puis refusée.', scope: 'person' })).body.approval as Card
    const base = memory.ready()
    if (base === undefined) throw new Error('no base')
    const write = vi.spyOn(base, 'write').mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }))
    const reopen = vi.spyOn(service, 'reopenApproval').mockRejectedValueOnce(new Error('disk full'))
    expect((await call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'approved' }, SHOWS)).status).toBe(503)
    write.mockRestore()
    reopen.mockRestore()
    // Meanwhile another note took its id: not this card's note, so the base refuses the replayed write.
    await base.write({ actor: operator }, { id: `mem_${card.id}`, scope: { kind: 'person', id: operator }, kind: 'fact', text: 'autre', createdBy: operator })
    call = build()
    const cards = (await call('GET', '/approvals', 'operator')).body.approvals as (Card & { state: string; noteRefused?: string })[]
    expect(cards.find(one => one.id === card.id)).toMatchObject({ state: 'pending', noteRefused: 'invalid', canApprove: true })
  })

  it('a personal card rejected by its person alone (nobody else reads it); a channel\'s card by a decider too', async () => {
    const one = (await propose({ kind: 'fact', text: 'À oublier.', scope: 'person' })).body.approval as Card
    expect((await call('POST', `/approvals/${one.id}/decide`, 'viewer', { decision: 'rejected', reason: 'pas utile' })).status).toBe(404)
    expect((await call('POST', `/approvals/${one.id}/decide`, 'owner', { decision: 'rejected', reason: 'pas utile' })).status).toBe(404)
    expect((await call('POST', `/approvals/${one.id}/decide`, 'operator', { decision: 'rejected', reason: 'pas utile' })).body).toMatchObject({ approval: { state: 'rejected' } })
    expect((await texts('operator')).map(note => note.text)).not.toContain('À oublier.')
    const group = (await propose({ kind: 'fact', text: 'Du canal, à oublier.', scope: 'group' })).body.approval as Card
    expect((await call('POST', `/approvals/${group.id}/decide`, 'owner', { decision: 'rejected', reason: 'pas utile' })).body).toMatchObject({ approval: { state: 'rejected' } })
  })


  // A channel's card rejected by a decider: propose_memory of a group note, in the test above. A card that
  // MOVES a channel's note no longer exists (#215: only a personal note moves, not-personal otherwise), so the
  // decider's rejection of a moving card is that of an abandoned personal one, below.
  it('a card that moves a note, left pending, is rejected by a decider who never reads it (C on #213)', async () => {
    const lane = await service.laneOf(operator)
    run((await service.postMessage(lane.id, operator, '@compta retiens et déplace')).id, lane.id)
    try {
      const kept = (await propose({ kind: 'preference', text: 'Une note à déplacer, oubliée.', scope: 'person' })).body.approval as Card
      expect((await call('POST', `/approvals/${kept.id}/decide`, 'operator', { decision: 'approved' }, SHOWS)).status).toBe(200)
      const note = (await texts('operator')).find(one => one.text === 'Une note à déplacer, oubliée.') as unknown as { id: string }
      // To the company: its author may not approve it (owner or admin), so it waits.
      const move = (await propose({ noteId: note.id, scope: 'company', minRole: 'viewer' }, 'propose_memory_scope')).body.approval as Card
      expect(await cardOf('admin', move.id)).toBeUndefined()
      // A viewer (no rights.write) gets nothing; the admin rejects it, and is never served the note's text.
      expect((await call('POST', `/approvals/${move.id}/decide`, 'viewer', { decision: 'rejected', reason: 'abandonnée' })).status).toBe(404)
      expect((await call('POST', `/approvals/${move.id}/decide`, 'admin', { decision: 'approved' }, SHOWS)).status).toBe(404)
      const rejected = await call('POST', `/approvals/${move.id}/decide`, 'admin', { decision: 'rejected', reason: 'abandonnée' })
      expect(rejected).toEqual({ status: 200, body: { approval: { id: move.id, kind: 'propose_memory_scope', state: 'rejected' } } })
      expect(JSON.stringify(rejected.body)).not.toContain(operator)
    } finally {
      run((await service.postMessage(channel.id, operator, '@compta retiens ça')).id)
    }
  })

  it('a note-moving card is asked by the note\'s author alone: author-only otherwise, whatever the turn reads (C on #213)', async () => {
    const base = memory.ready()
    if (base === undefined) throw new Error('no base')
    const lane = await service.laneOf(operator)
    run((await service.postMessage(lane.id, operator, '@compta déplace cette note')).id, lane.id)
    // A personal note the turn would read, but written by someone else: never carded.
    const note = vi.spyOn(base, 'note').mockResolvedValueOnce({
      id: 'mem_other', scope: { kind: 'person', id: operator }, kind: 'fact', text: 'x', createdBy: viewer, createdAt: '2026-12-22T00:00:00.000Z',
    } as never)
    try {
      const refused = await propose({ noteId: 'mem_other', scope: 'company', minRole: 'viewer' }, 'propose_memory_scope')
      expect([refused.status, refused.body.field]).toEqual([400, 'author-only'])
    } finally {
      note.mockRestore()
      run((await service.postMessage(channel.id, operator, '@compta retiens ça')).id)
    }
  })
})
