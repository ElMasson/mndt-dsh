/**
 * The safety tickets after the eleventh (tickets-apres-saut.md): a computer starts for a
 * person of the space only; each channel says what its reader may write of it (no probe by
 * an empty POST); the memory's refusals and a memory card's refused decisions are said to
 * the operator, by code, never with a note's text.
 */
import { describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Channel } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import type { MissionRunner } from '../src/api.ts'
import { MemoryRefusal } from '../src/memory/base.ts'
import { ConnectionVault } from '../src/connections/index.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const owner = 'duke@datanalysis.re'
const admin = 'jadmin@datanalysis.re'
const operator = 'operateur@datanalysis.re'
const viewer = 'smarion@datanalysis.re'
const stranger = 'inconnu@datanalysis.re'
const noMissions: MissionRunner = { run: async () => ({ title: 't', markdown: 'm', sources: [] }) }
const people = { owner, admin, operator, viewer, stranger }

/** @param extra - more options of the API. @returns the API over five people (the stranger without a role), and the warnings said. */
function bench(extra: Record<string, unknown> = {}, readable = true) {
  const warned: string[] = []
  const service = new WorkbenchService({ store: new MemoryStore() })
  const api = createMndtApi({
    service,
    runner: noMissions,
    identity: { tokens: Object.fromEntries(Object.entries(people).map(([token, user]) => [token, { user }])) },
    grants: {
      grants: async () => readable
        ? { ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: operator, role: 'operator' }, { subject: viewer, role: 'viewer' }] }
        : { ok: false, reason: 'grants.json unreadable' },
    },
    warn: (line: string) => { warned.push(line) },
    ...extra,
  } as never)
  const call = async (method: string, path: string, who: string, body?: unknown, headers?: Record<string, string>) => {
    const answer = await api({
      method, path, authorization: `Bearer ${who}`,
      ...(headers === undefined ? {} : { headers }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: answer.status, body: answer.body as Record<string, unknown> }
  }
  return { call, warned, service }
}

describe('POST /me/machine/start: a person of the space, with a role', () => {
  // A sidecar nowhere: a call that gets past the right ends unreachable (502), never 403.
  const machines = { machines: { baseUrl: 'http://127.0.0.1:9', token: 'tok', timeoutMs: 300 } }

  it('refuses an identity without a role in grants.json: 403 not-allowed, the sidecar never asked', async () => {
    const { call } = bench(machines)
    const refused = await call('POST', '/me/machine/start', 'stranger', {})
    expect(refused.status).toBe(403)
    expect(refused.body.code).toBe('not-allowed')
  })

  it('lets an Opérateur and up through; a Lecteur starts nothing (contrat-roles §1)', async () => {
    const { call } = bench(machines)
    for (const who of ['operator', 'owner']) expect((await call('POST', '/me/machine/start', who, {})).status).toBe(502)
    expect((await call('POST', '/me/machine/start', 'viewer', {})).body.code).toBe('read-only')
  })

  it('an unreadable role table is said as such, never a 403 nor a start', async () => {
    const { call } = bench(machines, false)
    const answer = await call('POST', '/me/machine/start', 'viewer', {})
    expect(answer.status).not.toBe(403)
    expect(answer.status).not.toBe(502)
    expect(answer.status).toBeGreaterThanOrEqual(500)
  })
})

describe('GET /channels serves what the reader may write of each channel (contrat-contexte-get.md)', () => {
  it('owners and admins may write the context and the coordination; an operator and a viewer read them, without gestures', async () => {
    const { call } = bench()
    const made = await call('POST', '/channels', 'owner', { name: 'compta', members: [admin, operator, viewer] })
    const id = (made.body.channel as Channel).id
    expect((await call('POST', `/channels/${id}/context`, 'owner', { text: 'Client : Orange.', version: 0 })).status).toBe(200)
    for (const [who, may] of [['owner', true], ['admin', true], ['operator', false], ['viewer', false]] as const) {
      const listed = await call('GET', '/channels', who)
      const row = (listed.body.channels as (Channel & { can?: unknown })[]).find(channel => channel.id === id)
      expect(row?.can).toEqual({ context: may, coordination: may, post: who !== 'viewer' })
      expect(row?.context?.text).toBe('Client : Orange.')
      const one = await call('GET', `/channels/${id}`, who)
      expect((one.body.channel as { can?: unknown }).can).toEqual({ context: may, coordination: may, post: who !== 'viewer' })
    }
    // Each one's own lane too: the same gestures, by role.
    const lanes = (await call('GET', '/channels', 'viewer')).body.channels as (Channel & { can?: unknown })[]
    // A Lecteur reads their lane and writes nothing in it (contrat-roles §1).
    const none = JSON.stringify({ context: false, coordination: false, post: false })
    expect(lanes.every(channel => JSON.stringify(channel.can) === none)).toBe(true)
  })

  it('an unreadable role table offers no gesture, and the channels are still served', async () => {
    const { call, service } = bench({}, false)
    await service.laneOf(owner)
    const listed = await call('GET', '/channels', 'owner')
    expect(listed.status).toBe(200)
    expect((listed.body.channels as { can?: unknown }[])[0]?.can).toEqual({ context: false, coordination: false, post: true })
  })
})

describe('the memory\'s refusals, said to the operator by code', () => {
  /** @param write - what the base's write does. @returns a memory that is ready, its base's write replaced. */
  const memoryWith = (write: () => Promise<never>) => ({
    company: 'datanalysis',
    ready: () => ({ write }),
    status: () => ({ ok: true }),
    scopeOf: (_asked: string, who: string) => ({ scope: { kind: 'person', id: who } }),
    readerFor: () => ({}),
  })

  it('a MemoryRefusal on POST /memory: 403 served, one line with its code, never the note\'s text', async () => {
    const { call, warned } = bench({ memory: memoryWith(() => Promise.reject(new MemoryRefusal('not-allowed', 'secret words'))) })
    const answer = await call('POST', '/memory', 'owner', { kind: 'fact', text: 'Le salaire de Paul est confidentiel', scope: 'person' })
    expect(answer.status).toBe(403)
    expect(warned).toContain('mndt memory: POST /memory refused by the base (not-allowed)')
    expect(warned.join('\n')).not.toMatch(/salaire|secret words/)
  })

  it('a memory card\'s decision refused 503 (no memory, memory not ready) and 409 (decided): each said once, by status and code', async () => {
    const noMemory = bench()
    const card = await noMemory.service.requestApproval({
      kind: 'propose_memory', title: 'Mémoire : une note', payload: {}, requestedBy: owner,
      memoryProposal: { kind: 'fact', text: 'Le salaire de Paul est confidentiel', scope: { kind: 'company', id: 'datanalysis' } },
    } as never)
    const none = await noMemory.call('POST', `/approvals/${card.id}/decide`, 'owner', { decision: 'approved' })
    expect(none.status).toBe(503)
    expect(noMemory.warned).toContain(`mndt memory: a memory card's decision refused 503 (no-memory; card ${card.id})`)

    const starting = bench({ memory: { company: 'datanalysis', ready: () => undefined, status: () => ({ ok: false, reason: 'la mémoire démarre' }) } })
    const late = await starting.service.requestApproval({
      kind: 'propose_memory', title: 'Mémoire : une note', payload: {}, requestedBy: owner,
      memoryProposal: { kind: 'fact', text: 'Le salaire de Paul est confidentiel', scope: { kind: 'company', id: 'datanalysis' } },
    } as never)
    expect((await starting.call('POST', `/approvals/${late.id}/decide`, 'owner', { decision: 'approved' })).status).toBe(503)
    expect(starting.warned).toContain(`mndt memory: a memory card's decision refused 503 (memory-unavailable; card ${late.id})`)

    const ready = bench({ memory: memoryWith(() => Promise.reject(new Error('never written'))) })
    const done = await ready.service.requestApproval({
      kind: 'propose_memory', title: 'Mémoire : une note', payload: {}, requestedBy: owner,
      memoryProposal: { kind: 'fact', text: 'Le salaire de Paul est confidentiel', scope: { kind: 'company', id: 'datanalysis' } },
    } as never)
    await ready.service.decideApproval(done.id, owner, 'rejected', 'non')
    const decided = await ready.call('POST', `/approvals/${done.id}/decide`, 'owner', { decision: 'approved' })
    expect(decided).toMatchObject({ status: 409, body: { code: 'decided' } })
    expect(ready.warned).toContain(`mndt memory: a memory card's decision refused 409 (decided; card ${done.id})`)
    for (const said of [noMemory.warned, starting.warned, ready.warned]) expect(said.join('\n')).not.toMatch(/salaire/)
  })
})

describe('a turn\'s engine session is served to who has the shell alone (A3 diagnostic, 22/12)', () => {
  const SECRET = 'gateway-secret'
  /** @returns a team instance (the gateway's identity), a channel and a message with an answered turn. */
  async function team() {
    const service = new WorkbenchService({ store: new MemoryStore() })
    const api = createMndtApi({
      service, runner: noMissions,
      identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: viewer, role: 'viewer' }] }) },
      machines: { baseUrl: 'http://127.0.0.1:9', token: 'tok', timeoutMs: 300 },
      connections: { vault: new ConnectionVault(mkdtempSync(join(tmpdir(), 'mndt-vault-')), () => []) },
    } as never)
    const ask = async (method: string, path: string, email: string, shell: boolean, query?: Record<string, string>) => {
      const headers: Record<string, string> = {
        'x-forwarded-email': email, 'x-mndt-gateway': SECRET, ...(shell ? { 'x-mndt-shell': '1' } : {}),
      }
      return api({ method, path, headers, ...(query === undefined ? {} : { query }) })
    }
    const read = async (path: string, email: string, shell: boolean, query?: Record<string, string>) =>
      (await ask('GET', path, email, shell, query)).body as Record<string, unknown>
    const draft = { handle: 'qwen', name: 'Qwen', provider: 'deepseek', model: 'deepseek-v4.1-flash' }
    const agent = await service.createAgent(draft as never, owner, 'owner')
    const channel = await service.createChannel({ name: 'general', members: [owner, viewer], agents: [agent.id] }, owner)
    const asked = await service.postMessage(channel.id, viewer, '@qwen bonjour')
    const turnId = asked.turns?.[0]?.id ?? ''
    await service.updateTurn(asked.id, turnId, { status: 'done', sessionId: 'ses_secret_trace' })
    // A mission's session too (startMission once put it in its journal line).
    const mission = await service.createMission({ kind: 'custom', prompt: 'bonjour de mission', createdBy: admin, visibility: 'team' })
    await service.startMission(mission.id, 'ses_secret_mission')
    return { read, ask, channel, service }
  }

  it('a member without the shell reads the turn, never its sessionId; the owner with the shell does', async () => {
    const { read, channel, service } = await team()
    const kept = JSON.stringify((await service.snapshot()).messages)
    // The stored turn holds its session (else the test proves nothing).
    expect(kept).toContain('ses_secret_trace')
    const plain = JSON.stringify(await read(`/channels/${channel.id}/messages`, viewer, false))
    expect(plain).toContain('bonjour')
    expect(plain).not.toContain('ses_secret_trace')
    expect(plain).not.toContain('sessionId')
    expect(JSON.stringify(await read(`/channels/${channel.id}/messages`, owner, true))).toContain('ses_secret_trace')
  })

  it('no session VALUE anywhere a reader without the shell is served: events, journal (JSON, CSV), missions, search (C on #212)', async () => {
    const { read, channel, service } = await team()
    // The values are in the storage (else not finding them proves nothing).
    const kept = JSON.stringify(await service.snapshot())
    expect(kept).toContain('ses_secret_trace')
    expect(kept).toContain('ses_secret_mission')
    const served = [
      await read('/events', admin, false),
      await read('/journal', admin, false),
      await read('/journal', admin, false, { format: 'csv' }),
      await read('/missions', admin, false),
      await read('/search', admin, false, { q: 'bonjour' }),
      await read(`/channels/${channel.id}/messages`, viewer, false),
    ].map(body => JSON.stringify(body))
    // Each answer serves something (else the test proves nothing).
    expect(served[0]).toContain('mission.started')
    expect(served[1]).toContain('mission.started')
    expect(served[2]).toContain('mission.started')
    expect(served[3]).toContain('bonjour de mission')
    expect(served[4]).toContain('bonjour')
    expect(served[5]).toContain('@qwen bonjour')
    for (const text of served) {
      expect(text).not.toContain('ses_secret_trace')
      expect(text).not.toContain('ses_secret_mission')
    }
  })

  it('on a team instance: the gestures follow the role table, the owner\'s lane included; a computer starts for a person of the space', async () => {
    const { read, ask, channel } = await team()
    const writes = async (email: string) => ((await read('/channels', email, false)).channels as (Channel & { can: unknown })[])
      .find(one => one.id === channel.id)?.can
    expect(await writes(owner)).toEqual({ context: true, coordination: true, post: true })
    expect(await writes(viewer)).toEqual({ context: false, coordination: false, post: false })
    // The owner's own lane: the same rule, served with it.
    const lane = ((await read('/channels', owner, false)).channels as (Channel & { can: unknown })[]).find(one => one.kind === 'solo')
    expect(lane?.can).toEqual({ context: true, coordination: true, post: true })
    expect(((await read(`/channels/${channel.id}`, viewer, false)).channel as { can: unknown }).can).toEqual({ context: false, coordination: false, post: false })
    // machine/start: a stranger the proxy let through is refused before the sidecar; a viewer gets past the right.
    const stranger = await ask('POST', '/me/machine/start', 'inconnu@datanalysis.re', false)
    expect(stranger.status).toBe(403)
    // A Lecteur starts no computer (members/rights.ts), refused before the sidecar.
    expect((await ask('POST', '/me/machine/start', viewer, false)).status).toBe(403)
    // An Opérateur, the owner here, gets past the right: the sidecar (nowhere here) is asked, and unreachable.
    expect((await ask('POST', '/me/machine/start', owner, false)).status).toBe(502)
  })

  it('no session value in a direct\'s answers nor the connections\' (C on the integration)', async () => {
    const { read, service } = await team()
    const agent = (await service.snapshot()).agents?.[0]
    const general = (await service.channelsOf(owner)).find(one => one.kind === 'team')
    expect(general?.agents).toContain(agent?.id)
    const direct = await service.openDirect([owner], viewer, () => true)
    const asked = await service.postMessage(direct.channel.id, viewer, '@qwen une question')
    await service.updateTurn(asked.id, asked.turns?.[0]?.id ?? '', { status: 'done', sessionId: 'ses_secret_direct' })
    expect(JSON.stringify(await service.snapshot())).toContain('ses_secret_direct')
    const answers = [
      await read('/channels', viewer, false),
      await read(`/channels/${direct.channel.id}`, viewer, false),
      await read(`/channels/${direct.channel.id}/messages`, viewer, false),
      await read('/me/connections', viewer, false),
    ].map(body => JSON.stringify(body))
    expect(answers[2]).toContain('une question')
    expect(answers[3]).toContain('qonto')
    for (const text of answers) expect(text).not.toContain('ses_secret_direct')
    // The same path with the shell: the owner, a participant of this direct, is served the value.
    expect(JSON.stringify(await read(`/channels/${direct.channel.id}/messages`, owner, true))).toContain('ses_secret_direct')
  })
})
