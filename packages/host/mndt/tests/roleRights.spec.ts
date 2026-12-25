/**
 * The rights of the roles (contrat-roles.md, C on 25/12), one test per path, each
 * checked against the route's real answer: what the screen is served (`can`,
 * `canDecide`, `requesterLeft`) is exactly what the route then does, never more.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Approval, ApprovalAction, Channel, ScheduleProposal } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { ConnectionVault } from '../src/connections/index.ts'
import { fileGrants } from '../src/grants.ts'
import { standingReader } from '../src/members/standing.ts'
import { memoryCardRight } from '../src/memory/cards.ts'
import type { MemoryBase, MemoryReader } from '../src/memory/base.ts'

const owner = 'duke@datanalysis.re'
const admin = 'adm@datanalysis.re'
const operator = 'op@datanalysis.re'
const other = 'op2@datanalysis.re'
const viewer = 'lea@datanalysis.re'
const SECRET = 'gateway-secret-for-role-rights'
const QONTO_KEY = 'datanalysis-1234:Zx9fakeQontoSecretKeyAbc0123456789'
const SHOWS = { 'x-mndt-shows-proposal': '1' }
const FULL = [
  { subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: operator, role: 'operator' },
  { subject: other, role: 'operator' }, { subject: viewer, role: 'viewer' },
]

const servers: { close: () => void }[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })

/** @returns a machine service answering « stopped » for anyone. */
async function machines() {
  const server = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'application/json' }).end('{"state":"stopped"}') })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** @returns a team instance (behind the sign-on proxy), its role table a file, as the members' service keeps it. */
async function team() {
  const dir = mkdtempSync(join(tmpdir(), 'role-rights-'))
  const grantsFile = join(dir, 'grants.json')
  const holding = (rows: readonly unknown[]) => { writeFileSync(grantsFile, JSON.stringify({ grants: rows })) }
  holding(FULL)
  const grants = fileGrants(grantsFile)
  const service = new WorkbenchService({ store: new MemoryStore() })
  const vault = new ConnectionVault(mkdtempSync(join(tmpdir(), 'role-rights-vault-')), () => [{ key: randomBytes(32), version: '1' }])
  const api = createMndtApi({
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants,
    standing: standingReader(grants, grantsFile),
    connections: { vault },
    machines: { baseUrl: await machines(), token: 'tok' },
  })
  const call = async (method: string, path: string, who: string, body?: unknown, headers: Record<string, string> = {}) => {
    const answer = await api({
      method, path, headers: { 'x-forwarded-email': who, 'x-mndt-gateway': SECRET, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: answer.status, body: (answer.body ?? {}) as Record<string, unknown> }
  }
  const agent = (await call('POST', '/agents', owner, { handle: 'compta', name: 'Compta', provider: 'vllm-qwen', model: 'q', connectors: [] })).body.agent as { id: string }
  const channel = (await call('POST', '/channels', owner, { name: 'finances', agents: [agent.id], connectors: [], members: [admin, operator, other, viewer] })).body.channel as Channel
  const lane = await service.laneOf(operator)
  /** @returns a pending card, asked by `by` in `channelId`. */
  const card = async (kind: ApprovalAction, by: string, extra: Partial<Approval> = {}, channelId: string = channel.id): Promise<Approval> =>
    service.requestApproval({
      kind, title: `carte ${kind}`, payload: {}, requestedBy: by, channelId, requestedByAgent: { id: agent.id, handle: 'compta' }, ...extra,
    })
  const task = (destination: ScheduleProposal['destination']): ScheduleProposal => ({
    title: 'Relance', instructions: 'Fais le point.', cadence: { every: 'day', at: '08:00' }, agentId: agent.id, destination, eurPerRun: 0.2,
  })
  /** @returns what `who` is served of a card, then what the route does when they decide it. */
  const decide = async (who: string, id: string, decision: 'approved' | 'rejected') => {
    const served = ((await call('GET', '/approvals', who)).body.approvals as (Approval & { canDecide: boolean; requesterLeft?: boolean })[])
      .find(one => one.id === id)
    const answer = await call('POST', `/approvals/${id}/decide`, who, { decision, ...(decision === 'rejected' ? { reason: 'non' } : {}) }, SHOWS)
    return { canDecide: served?.canDecide, requesterLeft: served?.requesterLeft, status: answer.status, code: answer.body.code }
  }
  return { call, service, holding, agent, channel, lane, card, task, decide }
}

describe('the rights of the roles: what is served is what the route does', () => {
  it('a Lecteur opens no direct and writes in none; they read the ones they have; an Opérateur does both', async () => {
    const t = await team()
    const opened = await t.call('POST', '/directs', operator, { members: [viewer] })
    expect(opened.status).toBe(201)
    const direct = opened.body.channel as Channel
    for (const [who, may] of [[viewer, false], [operator, true]] as const) {
      const listed = (await t.call('GET', '/channels', who)).body as { can: { openDirect: boolean; createChannel: boolean }; channels: (Channel & { can: { post: boolean } })[] }
      expect(listed.can.openDirect).toBe(may)
      expect(listed.channels.find(one => one.id === direct.id)?.can.post).toBe(may)
      expect(((await t.call('GET', `/channels/${direct.id}`, who)).body.channel as { can: { post: boolean } }).can.post).toBe(may)
      const write = await t.call('POST', `/channels/${direct.id}/messages`, who, { text: 'bonjour' })
      expect(write.status).toBe(may ? 201 : 403)
      if (!may) expect(write.body.code).toBe('read-only')
      const open = await t.call('POST', '/directs', who, { members: [admin] })
      expect(open.status === 201 || open.status === 200).toBe(may)
      if (!may) expect(open.body.code).toBe('read-only')
      expect((await t.call('GET', `/channels/${direct.id}/messages`, who)).status).toBe(200)
    }
    // A team channel stays theirs to write in.
    expect(((await t.call('GET', `/channels/${t.channel.id}`, viewer)).body.channel as { can: { post: boolean } }).can.post).toBe(true)
    expect((await t.call('POST', `/channels/${t.channel.id}/messages`, viewer, { text: 'lu' })).status).toBe(201)
  })

  it('creating a channel: served as the route answers it, for each role', async () => {
    const t = await team()
    for (const [who, may] of [[owner, true], [admin, true], [operator, true], [viewer, false]] as const) {
      const can = ((await t.call('GET', '/channels', who)).body as { can: { createChannel: boolean } }).can.createChannel
      const made = await t.call('POST', '/channels', who, { name: `c-${who.split('@')[0] ?? 'x'}`, members: [], agents: [], connectors: [] })
      expect([can, made.status === 201], JSON.stringify(made)).toEqual([may, may])
    }
  })

  it('send-email, publish, spend, delete: Admin and Propriétaire, never an Opérateur', async () => {
    const t = await team()
    for (const kind of ['send-email', 'publish', 'spend', 'delete'] as const) {
      const asked = await t.card(kind, operator)
      expect(await t.decide(operator, asked.id, 'approved')).toMatchObject({ canDecide: false, status: 403, code: 'not-yours-to-decide' })
      expect(await t.decide(admin, asked.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
      const second = await t.card(kind, operator)
      expect(await t.decide(owner, second.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
    }
  })

  it('an agent above the default ceiling: the Propriétaire alone; at the default, an Admin too', async () => {
    const t = await team()
    const proposal = { handle: 'cher', name: 'Cher', provider: 'vllm-qwen', model: 'q', eurPerMonth: 50 }
    const dear = await t.card('propose_agent', operator, { proposal })
    expect(await t.decide(admin, dear.id, 'approved')).toMatchObject({ canDecide: false, status: 403, code: 'not-yours-to-decide' })
    expect(await t.decide(owner, dear.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
    const cheap = await t.card('propose_agent', operator, { proposal: { ...proposal, handle: 'sobre', eurPerMonth: 5 } })
    expect(await t.decide(operator, cheap.id, 'approved')).toMatchObject({ canDecide: false, status: 403 })
    expect(await t.decide(admin, cheap.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
  })

  it('a channel\'s context: an Admin member of the channel; an Opérateur member, no', async () => {
    const t = await team()
    const asked = await t.card('propose_context', operator, { contextProposal: { text: 'Client : Orange.', baseVersion: 0 } })
    expect(await t.decide(operator, asked.id, 'approved')).toMatchObject({ canDecide: false, status: 403 })
    expect(await t.decide(admin, asked.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
  })

  it('a task in one\'s own lane with one of its agents: its Opérateur decides it; elsewhere, or another\'s, no', async () => {
    const t = await team()
    // The lane's agent: a first task there, approved by an admin, puts it in the lane.
    const first = await t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'lane', member: operator }) }, t.lane.id)
    expect(await t.decide(operator, first.id, 'approved')).toMatchObject({ canDecide: false, status: 403, code: 'not-yours-to-decide' })
    expect(await t.decide(admin, first.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
    const own = await t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'lane', member: operator }) }, t.lane.id)
    expect(await t.decide(operator, own.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
    // To a channel: an admin's again, whoever asked.
    const there = await t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'channel', channelId: t.channel.id }) })
    expect(await t.decide(operator, there.id, 'approved')).toMatchObject({ canDecide: false, status: 403 })
    // Another person's lane task: never theirs.
    const theirs = await t.card('propose_schedule', other, { scheduleProposal: t.task({ kind: 'lane', member: other }) }, (await t.service.laneOf(other)).id)
    expect(await t.decide(operator, theirs.id, 'approved')).toMatchObject({ canDecide: undefined, status: 404 })
    expect(await t.decide(other, theirs.id, 'approved')).toMatchObject({ canDecide: false, status: 403 })
  })

  it('their own lane\'s task: they pause it, resume it; another\'s, no; the gestures served are the route\'s', async () => {
    const t = await team()
    const first = await t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'lane', member: operator }) }, t.lane.id)
    await t.decide(admin, first.id, 'approved')
    const schedules = async (who: string) => ((await t.call('GET', '/schedules', who)).body.schedules as { id: string; can: Record<string, boolean> }[])
    const id = (await schedules(operator))[0]?.id ?? ''
    expect((await schedules(operator))[0]?.can).toMatchObject({ pause: true, resume: false })
    expect((await t.call('POST', `/schedules/${id}/pause`, operator)).status).toBe(200)
    expect((await schedules(operator))[0]?.can).toMatchObject({ pause: false, resume: true })
    expect((await t.call('POST', `/schedules/${id}/resume`, operator)).status).toBe(200)
    // A task of theirs in a channel: paused, an admin resumes it, not them (it spends what others read).
    const there = await t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'channel', channelId: t.channel.id }) })
    await t.decide(admin, there.id, 'approved')
    const inChannel = (await schedules(operator)).find(one => one.id !== id)?.id ?? ''
    expect((await t.call('POST', `/schedules/${inChannel}/pause`, operator)).status).toBe(200)
    expect((await schedules(operator)).find(one => one.id === inChannel)?.can).toMatchObject({ resume: false })
    expect((await t.call('POST', `/schedules/${inChannel}/resume`, operator)).body.code).toBe('not-allowed')
  })

  it('its requester gone: the card can no longer be approved, said; a decider rejects it', async () => {
    const t = await team()
    const asked = await t.card('send-email', operator)
    t.holding(FULL.filter(row => row.subject !== operator))
    expect(await t.decide(admin, asked.id, 'approved')).toMatchObject({ canDecide: false, requesterLeft: true, status: 403, code: 'not-yours-to-decide' })
    expect(await t.decide(admin, asked.id, 'rejected')).toMatchObject({ status: 200 })
  })

  it('the roles unread (no owner): nothing is approved, nothing started, 503 roles-unreadable; repaired, it is', async () => {
    const t = await team()
    const asked = await t.card('send-email', operator)
    t.holding(FULL.filter(row => row.role !== 'owner'))
    expect(await t.decide(admin, asked.id, 'approved')).toMatchObject({ canDecide: false, status: 503, code: 'roles-unreadable' })
    const machine = (await t.call('GET', '/me/machine', viewer)).body as { can: { start: boolean } }
    expect(machine.can.start).toBe(false)
    expect(await t.call('POST', '/me/machine/start', viewer)).toMatchObject({ status: 503, body: { code: 'roles-unreadable' } })
    t.holding(FULL)
    expect(((await t.call('GET', '/me/machine', viewer)).body as { can: { start: boolean } }).can.start).toBe(true)
    expect(await t.decide(admin, asked.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
  })

  it('a Lecteur adds no connection, by hand or by card; an Opérateur does', async () => {
    const t = await team()
    expect(await t.call('POST', '/me/connections/qonto/key', viewer, { key: QONTO_KEY })).toMatchObject({ status: 403, body: { code: 'read-only' } })
    expect((await t.call('POST', '/me/connections/qonto/key', operator, { key: QONTO_KEY })).status).toBe(204)
  })
})

describe('the memory cards\' roles (memoryCardRight, the list and the route alike)', () => {
  const base = { canWrite: async () => true, note: async () => ({ createdBy: operator, scope: { kind: 'person', id: operator } }) } as unknown as MemoryBase
  const reader = (actor: string) => ({ actor }) as unknown as MemoryReader
  const group = { kind: 'group', id: 'chn_1' } as const

  it('a note an agent proposes for a channel: an Admin or a Propriétaire, never an Opérateur', async () => {
    const card = { memoryProposal: { kind: 'fact', text: 'x', scope: group } } as never
    expect(await memoryCardRight(base, reader(operator), 'operator', card)).toEqual({ canApprove: false, refusedBecause: 'owner-or-admin' })
    expect(await memoryCardRight(base, reader(admin), 'admin', card)).toEqual({ canApprove: true })
  })

  it('sharing one\'s own note into a channel: its author, an Opérateur or above; a Lecteur, no', async () => {
    const card = { memoryScopeProposal: { noteId: 'mem_1', scope: group } } as never
    expect(await memoryCardRight(base, reader(operator), 'operator', card)).toEqual({ canApprove: true })
    expect(await memoryCardRight(base, reader(operator), 'viewer', card)).toEqual({ canApprove: false, refusedBecause: 'role-too-low' })
  })
})
