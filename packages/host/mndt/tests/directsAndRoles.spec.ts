import type { Server } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { callableAgents, MAX_DIRECT_MEMBERS, MemoryStore, WorkbenchService } from '../src/core/index.ts'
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
  const turns = {
    current: () => undefined,
    launch: (message: Message) => { launched.push(message) },
    stop: () => undefined,
  } as unknown as TurnScheduler
  const server = startMndtApi({
    port: 0,
    service: new WorkbenchService({ store: new MemoryStore() }),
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
  const call = async (method: string, path: string, who: string, body?: unknown) => {
    if (!server.listening) await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${who}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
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
  return { call, agent, teamChannel, channels, launched }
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
    const again = await call('POST', '/directs', 'viewer', { members: [operator, viewer] })
    expect(again.status).toBe(200)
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
    expect((await call('POST', '/directs', 'operator', { members: 'x' })).body.code).toBe('not-a-member')
    const noRole = await call('POST', '/directs', 'stranger', { members: [operator] })
    expect(noRole.status).toBe(403)
  })

  it('is read by its people alone: an owner or an admin outside it sees neither it nor its messages', async () => {
    const { call, channels } = bench()
    const direct = (await call('POST', '/directs', 'operator', { members: [viewer] })).body.channel as Channel
    expect((await call('POST', `/channels/${direct.id}/messages`, 'viewer', { text: 'entre nous' })).status).toBe(201)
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
