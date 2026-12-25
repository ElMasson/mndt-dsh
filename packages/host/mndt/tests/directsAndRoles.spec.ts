import type { Server } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { APPROVAL_ACTIONS, callableAgents, DIRECT_CARDS, MAX_DIRECT_MEMBERS, MemoryStore, turnPrompt, WorkbenchService } from '../src/core/index.ts'
import type { Channel, Message } from '../src/core/index.ts'
import { startMndtApi } from '../src/api.ts'
import type { MissionRunner } from '../src/api.ts'
import type { TurnScheduler } from '../src/turns.ts'

const owner = 'duke@datanalysis.re'
const admin = 'jadmin@datanalysis.re'
const operator = 'operateur@datanalysis.re'
const viewer = 'smarion@datanalysis.re'
const stranger = 'nobody@datanalysis.re'
const noMissions: MissionRunner = { run: async () => ({ title: 't', markdown: 'm', sources: [] }) }

/** The servers the tests started: closed after each. */
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise((resolve) => { server.close(resolve) })))
})

/** @returns the API over four people of the team (and one outside it), on a real port, driven by real HTTP requests. */
function bench() {
  const launched: Message[] = []
  const stopped: unknown[] = []
  let running: { turnId: string; channelId: string; messageId: string; agent: { id: string; handle: string } } | undefined
  const turns = {
    current: () => running,
    launch: (message: Message) => { launched.push(message) },
    stop: (filter: unknown) => { stopped.push(filter) },
  } as unknown as TurnScheduler
  const service = new WorkbenchService({ store: new MemoryStore() })
  const server = startMndtApi({
    port: 0,
    service,
    runner: noMissions,
    turns,
    identity: {
      tokens: {
        owner: { user: owner }, admin: { user: admin }, operator: { user: operator },
        viewer: { user: viewer }, stranger: { user: stranger },
      },
    },
    grants: {
      grants: async () => ({
        ok: true,
        grants: [{ subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: operator, role: 'operator' }, { subject: viewer, role: 'viewer' }],
      }),
    },
  })
  servers.push(server)
  const call = async (method: string, path: string, who: string, body?: unknown, headers: Record<string, string> = {}) => {
    if (!server.listening) await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${who}`, ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await answer.text()
    return { status: answer.status, body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> }
  }
  const agent = async (handle: string): Promise<string> => {
    const made = await call('POST', '/agents', 'owner', { handle, name: handle, provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    expect(made.status).toBe(201)
    return (made.body.agent as { id: string }).id
  }
  const teamChannel = async (name: string, members: readonly string[], agents: readonly string[]): Promise<string> => {
    const made = await call('POST', '/channels', 'owner', { name, members, agents })
    expect(made.status).toBe(201)
    return (made.body.channel as Channel).id
  }
  const channels = async (who: string): Promise<readonly Channel[]> => (await call('GET', '/channels', who)).body.channels as Channel[]
  /** @param message - a message of a turn now running: what the approvals connector would file its cards under. */
  const run = (message: Message | undefined, agentId = '', handle = '') => {
    running = message === undefined ? undefined
      : { turnId: 'run_1', channelId: message.channelId, messageId: message.id, agent: { id: agentId, handle } }
  }
  return { call, agent, teamChannel, channels, launched, service, run, stopped }
}

describe('messages directs (contract B5)', () => {
  it('serves the limit the screen probes, and opens a direct with the reader added, idempotent on the set', async () => {
    const { call, channels } = bench()
    expect(await call('GET', '/directs/limits', 'viewer')).toEqual({ status: 200, body: { maxMembers: MAX_DIRECT_MEMBERS } })
    const first = await call('POST', '/directs', 'operator', { members: ['SMarion@datanalysis.re', viewer] })
    expect(first.status).toBe(201)
    const direct = first.body.channel as Channel
    expect(direct).toMatchObject({ kind: 'direct', title: '', connectors: [], createdBy: operator })
    expect([...direct.members].sort()).toEqual([operator, viewer].sort())
    // The same set, the reader named too, in another order: the same direct (200).
    const again = await call('POST', '/directs', 'operator', { members: [viewer, operator] })
    expect(again.status).toBe(200)
    // A Lecteur opens none, not even one they already have: they read it (C, 25/12).
    expect(await call('POST', '/directs', 'viewer', { members: [operator, viewer] })).toMatchObject({ status: 403, body: { code: 'read-only' } })
    expect((again.body.channel as Channel).id).toBe(direct.id)
    expect((await channels('viewer')).some(channel => channel.id === direct.id)).toBe(true)
  })

  it('refuses with the closed codes: no one else, too many, not a member, no role', async () => {
    const { call } = bench()
    expect((await call('POST', '/directs', 'operator', { members: [operator] })).body.code).toBe('no-one-else')
    const many = Array.from({ length: MAX_DIRECT_MEMBERS }, (_, at) => `p${at}@datanalysis.re`)
    const tooMany = await call('POST', '/directs', 'operator', { members: many })
    expect([tooMany.status, tooMany.body.code]).toEqual([400, 'too-many-members'])
    const outsider = await call('POST', '/directs', 'operator', { members: [stranger] })
    expect([outsider.status, outsider.body.code]).toEqual([400, 'not-a-member'])
    expect((await call('POST', '/directs', 'operator', { members: 'x' })).body.code).toBe('invalid-members')
    const noRole = await call('POST', '/directs', 'stranger', { members: [operator] })
    expect(noRole.status).toBe(403)
  })

  it('is read by its people alone: an owner or an admin outside it sees neither it nor its messages', async () => {
    const { call, channels } = bench()
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    expect((await call('POST', `/channels/${direct.id}/messages`, 'operator', { text: 'entre nous' })).status).toBe(201)
    // Its Lecteur reads it, and writes nothing in it (C, 25/12).
    expect(await call('POST', `/channels/${direct.id}/messages`, 'viewer', { text: 'moi aussi' })).toMatchObject({ status: 403, body: { code: 'read-only' } })
    expect((await call('GET', `/channels/${direct.id}/messages`, 'viewer')).status).toBe(200)
    for (const who of ['owner', 'admin']) expect((await channels(who)).some(channel => channel.id === direct.id)).toBe(false)
    expect((await call('GET', `/channels/${direct.id}/messages`, 'owner')).status).toBe(404)
    expect((await call('GET', `/channels/${direct.id}/messages`, 'admin')).status).toBe(404)
    expect((await call('GET', `/channels/${direct.id}/messages`, 'operator')).status).toBe(200)
  })

  it('serves as callable the agents EVERY participant may use, recomputed when a right changes', async () => {
    const { call, agent, teamChannel } = bench()
    const shared = await agent('commun')
    const operatorOnly = await agent('compta')
    const general = await teamChannel('general', [operator, viewer], [shared])
    await teamChannel('finance', [operator], [operatorOnly])
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    expect(direct.agents).toEqual([shared])
    // A mention of an agent outside the intersection is refused (agent-not-callable), nothing kept.
    const before = ((await call('GET', `/channels/${direct.id}/messages`, 'operator')).body.messages as Message[]).length
    const outside = await call('POST', `/channels/${direct.id}/messages`, 'operator', { text: '@compta le solde ?' })
    expect([outside.status, outside.body.code]).toEqual([400, 'agent-not-callable'])
    expect(JSON.stringify(outside.body)).not.toContain('solde')
    expect(((await call('GET', `/channels/${direct.id}/messages`, 'operator')).body.messages as Message[]).length).toBe(before)
    const inside = await call('POST', `/channels/${direct.id}/messages`, 'operator', { text: '@commun bonjour' })
    expect(((inside.body.message as Message).turns ?? []).map(turn => turn.agentId)).toEqual([shared])
    // The viewer leaves #general: the shared agent is no longer callable in the direct.
    expect((await call('POST', `/channels/${general}/members`, 'owner', { remove: [viewer] })).status).toBe(200)
    expect(((await call('GET', `/channels/${direct.id}`, 'operator')).body.channel as Channel).agents).toEqual([])
    const after = await call('POST', `/channels/${direct.id}/messages`, 'operator', { text: '@commun encore ?' })
    expect([after.status, after.body.code]).toEqual([400, 'agent-not-callable'])
  })

  it('has no settings: context, coordination, members, agents and connectors are not-allowed', async () => {
    const { call } = bench()
    const direct = (await call('POST', '/directs', 'owner', { members: [admin] })).body.channel as Channel
    for (const [route, body] of [['context', { text: 'x', version: 0 }], ['coordination', { mode: 'solo' }], ['members', { add: [viewer] }], ['agents', { add: [] }], ['connectors', { add: [] }]] as const) {
      const refused = await call('POST', `/channels/${direct.id}/${route}`, 'owner', body)
      expect([route, refused.status, refused.body.code]).toEqual([route, 403, 'not-allowed'])
    }
  })

  it('is left with a system message; the one left alone reads but no longer writes', async () => {
    const { call, channels } = bench()
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    const left = await call('POST', `/channels/${direct.id}/leave`, 'viewer', {})
    expect(left.status).toBe(204)
    expect((await channels('viewer')).some(channel => channel.id === direct.id)).toBe(false)
    const messages = (await call('GET', `/channels/${direct.id}/messages`, 'operator')).body.messages as Message[]
    expect(messages.at(-1)).toMatchObject({ author: { kind: 'system' }, systemEvent: { kind: 'left', who: viewer } })
    const alone = await call('POST', `/channels/${direct.id}/messages`, 'operator', { text: 'il y a quelqu’un ?' })
    expect([alone.status, alone.body.code]).toEqual([403, 'not-allowed'])
    // Opened again with the same people: a NEW direct.
    const reopened = await call('POST', '/directs', 'operator', { members: [viewer] })
    expect(reopened.status).toBe(201)
    expect((reopened.body.channel as Channel).id).not.toBe(direct.id)
    // A team channel is never left by this route.
    const lane = (await channels('operator'))[0]
    expect((await call('POST', `/channels/${lane?.id ?? ''}/leave`, 'operator', {})).status).toBe(403)
  })

  it('intersects per person: an agent of nobody\'s channel is callable by no one', () => {
    const state = {
      agents: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3', retiredAt: '2026-12-01T00:00:00.000Z' }],
      channels: [
        { kind: 'team', members: ['x@d.re', 'y@d.re'], agents: ['a1', 'a3'] },
        { kind: 'team', members: ['x@d.re'], agents: ['a2'] },
        { kind: 'direct', members: ['x@d.re', 'y@d.re'], agents: ['a2'] },
      ],
    } as never
    expect(callableAgents(state, ['X@d.re', 'y@d.re'])).toEqual(['a1'])
    expect(callableAgents(state, ['x@d.re'])).toEqual(['a1', 'a2'])
    expect(callableAgents(state, [])).toEqual([])
  })

  it('no task is scheduled from a direct, and an old card naming one is never approved (C on #213, I-1)', async () => {
    const { call, agent, teamChannel, service, run } = bench()
    const shared = await agent('commun')
    await teamChannel('general', [operator, viewer], [shared])
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    const asked = await service.postMessage(direct.id, operator, '@commun chaque lundi, un point')
    run(asked, shared, 'commun')
    const schedule = { title: 'Point', instructions: 'Fais le point.', cadence: { kind: 'weekly', weekday: 1, time: '08:00' } }
    const refused = await call('POST', '/approvals', 'operator', { kind: 'propose_schedule', payload: {}, schedule }, { 'x-mndt-run': 'run_1' })
    expect([refused.status, refused.body.code]).toEqual([400, 'not-in-direct'])
    // A card filed another way (an older core) whose destination is the direct: its approval is refused.
    const card = await service.requestApproval({
      kind: 'propose_schedule', title: 'Point', payload: {}, requestedBy: operator, channelId: direct.id, requestedByAgent: { id: shared, handle: 'commun' },
      scheduleProposal: { ...schedule, agentId: shared, destination: { kind: 'channel', channelId: direct.id } },
    } as never)
    await expect(service.approveScheduleProposal(card.id, owner)).rejects.toThrow('not-in-direct')
  })

  it('a direct\'s card never rises to a decider outside it: channelsWithoutDecider leaves directs out (api.ts readerIn; C on #213, I-2)', async () => {
    const { call, agent, teamChannel, service, run } = bench()
    const shared = await agent('commun')
    await teamChannel('general', [operator, viewer], [shared])
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    run(await service.postMessage(direct.id, operator, '@commun relance le client'), shared, 'commun')
    const filed = await call('POST', '/approvals', 'operator', { kind: 'send-email', title: 'Relance', payload: { to: 'client@exemple.fr' } }, { 'x-mndt-run': 'run_1' })
    expect(filed.status).toBe(201)
    const id = (filed.body.approval as { id: string }).id
    const listed = async (who: string) => ((await call('GET', '/approvals', who)).body.approvals as { id: string }[]).map(one => one.id)
    // Nobody of the direct decides (an operator and a viewer): the owner outside it still never sees its card.
    expect(await listed('owner')).not.toContain(id)
    expect(await listed('admin')).not.toContain(id)
    expect(await listed('operator')).toContain(id)
  })

  it('the core reads a direct\'s agents as served: a help request and a coordination (C on #213, I-3)', async () => {
    const { call, agent, teamChannel, service } = bench()
    const a = await agent('alpha')
    const b = await agent('beta')
    const c = await agent('gamma')
    await teamChannel('general', [operator, viewer], [a, b])
    await teamChannel('compta', [operator], [c])
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    const asked = await service.postMessage(direct.id, operator, '@alpha aide-moi')
    const turnId = asked.turns?.[0]?.id ?? ''
    await service.updateTurn(asked.id, turnId, { status: 'running' })
    const help = { task: 't', tried: 'x', blocker: 'y', options: ['a'], need: 'opinion' }
    // gamma is not of the intersection: no peer; beta is.
    await expect(service.askPeers(asked.id, turnId, a, help as never, [c])).rejects.toThrow('not an active agent of this channel')
    await expect(service.askPeers(asked.id, turnId, a, help as never, [b])).resolves.toBeDefined()
    await expect(service.setCoordination(direct.id, { mode: 'author-verifier', authorId: a, verifierId: b }, operator)).rejects.toThrow('direct refused: not-allowed')
  })

  it('a turn in a direct is told its notes are this direct conversation\'s (C on #213, I-4)', async () => {
    const { call, agent, teamChannel, service } = bench()
    const shared = await agent('commun')
    await teamChannel('general', [operator, viewer], [shared])
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    const asked = await service.postMessage(direct.id, operator, '@commun retiens ça')
    const state = await service.snapshot()
    const prompt = turnPrompt(state.agents?.[0] as never, direct, [], asked, state.agents ?? [], 'mark', [], [], { notes: [] })
    expect(prompt).toContain('note de cette conversation directe')
    expect(prompt).not.toContain('Dans ce canal d’équipe')
    // A note served in a direct is said as its conversation's, never « du canal ».
    const served = turnPrompt(state.agents?.[0] as never, direct, [], asked, state.agents ?? [], 'mark', [], [],
      { notes: [{ kind: 'fact', scope: 'group', text: 'Relances le lundi.' }] })
    expect(served).toContain('- (fait, de cette conversation directe) Relances le lundi.')
    expect(served).not.toContain('du canal) Relances')
  })

  it('leaving stops what the leaver set going there: their queued turns and pending cards (C on #213, S-6)', async () => {
    const { call, agent, teamChannel, service, run, stopped } = bench()
    const shared = await agent('commun')
    await teamChannel('general', [operator, viewer, admin], [shared])
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer, admin] })).body.channel as Channel
    const mine = await service.postMessage(direct.id, operator, '@commun prépare la relance')
    run(mine, shared, 'commun')
    const filed = await call('POST', '/approvals', 'operator', { kind: 'send-email', title: 'Relance', payload: { to: 'a@b.fr' } }, { 'x-mndt-run': 'run_1' })
    expect(filed.status).toBe(201)
    const card = filed.body.approval as { id: string }
    run(undefined)
    const theirs = await service.postMessage(direct.id, viewer, '@commun et toi ?')
    expect((await call('POST', `/channels/${direct.id}/leave`, 'operator', {})).status).toBe(204)
    const after = (await service.snapshot()).messages ?? []
    expect(after.find(one => one.id === mine.id)?.turns?.[0]).toMatchObject({ status: 'cancelled' })
    expect(after.find(one => one.id === theirs.id)?.turns?.[0]?.status).toBe('queued')
    expect(stopped).toContainEqual({ messageId: mine.id })
    expect((await service.snapshot()).approvals.find(one => one.id === card.id)).toMatchObject({ state: 'rejected', decidedBy: operator })
  })

  it('every card kind is allowed or refused in a direct, one line each, at its creation and at its approval (C on #213)', async () => {
    // A new kind of card fails here until DIRECT_CARDS says what a direct does with it.
    expect(Object.keys(DIRECT_CARDS).sort()).toEqual([...APPROVAL_ACTIONS].sort())
    expect(Object.entries(DIRECT_CARDS).filter(([, rule]) => rule === 'refused').map(([kind]) => kind).sort())
      .toEqual(['propose_agent', 'propose_context', 'propose_schedule'])
    const { call, agent, teamChannel, service, run } = bench()
    const shared = await agent('commun')
    await teamChannel('general', [operator, viewer], [shared])
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    run(await service.postMessage(direct.id, operator, '@commun une carte'), shared, 'commun')
    const bodies: Record<string, Record<string, unknown>> = {
      'send-email': { title: 'Relance', payload: { to: 'a@b.fr' } },
      publish: { title: 'Publier', payload: {} },
      spend: { title: 'Dépense', payload: { amount: 10 } },
      delete: { title: 'Supprimer', payload: {} },
      propose_agent: { payload: {}, proposal: { name: 'Relances', handle: 'relances', provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
      propose_context: { payload: {}, contextProposal: { text: 'Client : Orange.', baseVersion: 0 } },
      propose_schedule: { payload: {}, schedule: { title: 'Point', instructions: 'Fais le point.', cadence: { kind: 'weekly', weekday: 1, time: '08:00' } } },
      propose_memory: { payload: {}, memory: { kind: 'fact', text: 'Une note.', scope: 'group' } },
      propose_memory_scope: { payload: {}, memory: { noteId: 'mem_1', scope: 'group' } },
      propose_connection: { payload: {}, connectionProposal: { connector: 'qonto', action: 'connect' } },
    }
    for (const kind of APPROVAL_ACTIONS) {
      const answer = await call('POST', '/approvals', 'operator', { kind, ...bodies[kind] }, { 'x-mndt-run': 'run_1' })
      if (DIRECT_CARDS[kind] === 'refused') expect([kind, answer.status, answer.body.code]).toEqual([kind, 400, 'not-in-direct'])
      else expect([kind, answer.body.code]).not.toEqual([kind, 'not-in-direct'])
    }
    // Memory cards of a direct: their people's notes and this direct's only, never the company's nor an agent's (C on #213).
    const memory = async (kind: string, scope: string, extra: Record<string, unknown> = {}) => (await call('POST', '/approvals', 'operator',
      { kind, payload: {}, memory: kind === 'propose_memory' ? { kind: 'fact', text: 'Privé.', scope, ...extra } : { noteId: 'mem_1', scope, ...extra } },
      { 'x-mndt-run': 'run_1' })).body.code
    for (const kind of ['propose_memory', 'propose_memory_scope']) {
      expect([kind, await memory(kind, 'company', { minRole: 'viewer' })]).toEqual([kind, 'not-in-direct'])
      expect([kind, await memory(kind, 'agent')]).toEqual([kind, 'not-in-direct'])
      expect([kind, await memory(kind, 'group')]).not.toEqual([kind, 'not-in-direct'])
    }
    expect(await memory('propose_memory', 'person')).not.toBe('not-in-direct')
    const companyCard = await service.requestApproval({
      kind: 'propose_memory', title: 'Mémoire', payload: {}, requestedBy: operator, channelId: direct.id, requestedByAgent: { id: shared, handle: 'commun' },
      memoryProposal: { kind: 'fact', text: 'Privé.', scope: { kind: 'company', id: 'datanalysis' }, audience: { minRole: 'viewer', domains: [] } },
    } as never)
    await expect(service.decideApproval(companyCard.id, owner, 'writing')).rejects.toThrow('not-in-direct')
    // At approval too: a context card filed in a direct another way (an older core) is never applied.
    const card = await service.requestApproval({
      kind: 'propose_context', title: 'Contexte', payload: {}, requestedBy: operator, channelId: direct.id,
      requestedByAgent: { id: shared, handle: 'commun' }, contextProposal: { text: 'Client : Orange.', baseVersion: 0 },
    } as never)
    await expect(service.approveContextProposal(card.id, operator)).rejects.toThrow('not-in-direct')
    await expect(service.decideApproval(card.id, operator, 'approved')).rejects.toThrow('not-in-direct')
  })

  it('a card that moves a note is its author\'s alone: never a channel\'s nor a decider\'s (C on #213)', async () => {
    const { call, agent, teamChannel, service } = bench()
    const shared = await agent('commun')
    const general = await teamChannel('general', [operator, viewer], [shared])
    const card = await service.requestApproval({
      kind: 'propose_memory_scope', title: 'Déplacer une note', payload: {}, requestedBy: operator, channelId: general,
      requestedByAgent: { id: shared, handle: 'commun' }, memoryScopeProposal: { noteId: 'mem_perso', scope: { kind: 'group', id: general } },
    } as never)
    const listed = async (who: string) => ((await call('GET', '/approvals', who)).body.approvals as { id: string }[]).map(one => one.id)
    expect(await listed('operator')).toContain(card.id)
    expect(await listed('viewer')).not.toContain(card.id)
    expect(await listed('owner')).not.toContain(card.id)
  })

  it('a direct serves no gesture on its context nor its coordination, whoever reads it (C on the integration)', async () => {
    const { call, channels } = bench()
    const direct = (await call('POST', '/directs', 'owner', { members: [viewer] })).body.channel as Channel
    const served = (await channels('owner')).find(one => one.id === direct.id) as Channel & { can?: unknown }
    expect(served.can).toEqual({ context: false, coordination: false, post: true })
    expect(((await call('GET', `/channels/${direct.id}`, 'owner')).body.channel as { can?: unknown }).can).toEqual({ context: false, coordination: false, post: true })
    // A team channel keeps the owner's gestures.
    const team = (await call('POST', '/channels', 'owner', { name: 'equipe', members: [viewer] })).body.channel as Channel
    expect(((await call('GET', `/channels/${team.id}`, 'owner')).body.channel as { can?: unknown }).can).toEqual({ context: true, coordination: true, post: true })
  })

  it('a malformed members field says invalid-members (C on #213, S-7)', async () => {
    const { call } = bench()
    expect((await call('POST', '/directs', 'operator', { members: 'smarion@datanalysis.re' })).body).toMatchObject({ code: 'invalid-members' })
    expect((await call('POST', '/directs', 'operator', { members: [42] })).body).toMatchObject({ code: 'invalid-members' })
  })
})

describe('the agents\' roles (contract B6), served empty until a role is applied by the core', () => {
  it('serves an empty catalogue and no template to every member; proposing is refused', async () => {
    const { call } = bench()
    expect(await call('GET', '/roles', 'viewer')).toEqual({ status: 200, body: { roles: [] } })
    expect(await call('GET', '/roles/templates', 'operator')).toEqual({ status: 200, body: { templates: [] } })
    const notAdmin = await call('POST', '/roles/templates/tpl_cso/propose', 'operator', {})
    expect([notAdmin.status, notAdmin.body.code]).toEqual([403, 'not-allowed'])
    const unknown = await call('POST', '/roles/templates/tpl_cso/propose', 'admin', {})
    expect([unknown.status, unknown.body.code]).toEqual([404, 'not-in-catalog'])
  })
})
