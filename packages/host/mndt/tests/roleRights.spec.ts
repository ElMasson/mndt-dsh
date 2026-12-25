/**
 * The rights of the roles (contrat-roles.md, C on 25/12): one test per line of the
 * contract, each checked against the route's real answer. What the screen is served
 * (`can`, `canDecide`, `canReject`, `decidableBy`, `requesterLeft`) is exactly what the
 * route then does, never more. The Lecteur is refused every write route read from
 * api.ts itself, but the named ones that withdraw.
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
import type { MndtApiOptions } from '../src/api.ts'
import { ConnectionVault } from '../src/connections/index.ts'
import { fileGrants } from '../src/grants.ts'
import { VIEWER_WITHDRAWS } from '../src/members/rights.ts'
import { authorWrites, standingReader } from '../src/members/standing.ts'
import type { TeamMemory } from '../src/memory/team-memory.ts'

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

/** @returns a machine service answering « stopped » for anyone, counting the starts it is asked. */
async function machines() {
  const started: string[] = []
  const server = createServer((request, response) => {
    if (request.url?.includes('start') === true) started.push(request.url)
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"state":"stopped"}')
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  servers.push(server)
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, started }
}

type Note = { id: string; createdBy: string; scope: { kind: string; id: string }; text?: string }

/**
 * A memory over plain maps, with the base's rules of writing as the real one applies them to
 * these cards (a person's note: its person; a channel's: its members; the company's and an
 * agent's: as the role allows). memoryCardRight itself is the real one, inside the API.
 */
function fakeMemory() {
  const notes = new Map<string, Note>()
  type Reader = { actor: string; role?: string; groups: string[]; agent?: string }
  const rank = (role: string | undefined) => ['viewer', 'operator', 'admin', 'owner'].indexOf(role ?? '')
  const base = {
    note: async (_reader: Reader, id: string) => notes.get(id),
    // A person reads their own notes and their channels' (enough for « Partager »).
    notes: async (reader: Reader) => [...notes.values()]
      .filter(note => (note.scope.kind === 'person' && note.scope.id === reader.actor) || (note.scope.kind === 'group' && reader.groups.includes(note.scope.id)))
      .map(note => ({ kind: 'fact', text: '', createdAt: '2026-12-25T00:00:00.000Z', ...note })),
    canWrite: async (writer: Reader, draft: { scope: { kind: string; id: string }; audience?: { minRole?: string } }) => {
      if (draft.scope.kind === 'person') return draft.scope.id === writer.actor
      if (draft.scope.kind === 'group') return writer.groups.includes(draft.scope.id)
      if (draft.scope.kind === 'agent') return writer.agent === draft.scope.id
      return rank(writer.role) >= rank(draft.audience?.minRole ?? 'admin')
    },
    write: async (_writer: Reader, note: Note) => { notes.set(note.id, note) },
    replace: async (_writer: Reader, id: string, next: { id: string; scope: Note['scope'] }) => {
      const before = notes.get(id)
      if (before === undefined) return undefined
      notes.delete(id)
      notes.set(next.id, { ...before, ...next })
      return notes.get(next.id)
    },
  }
  const memory = {
    company: 'datanalysis',
    ready: () => base,
    status: () => ({ ok: true }),
    readerFor: (identity: string, role: string | undefined, channels: readonly Channel[]) => ({
      actor: identity.trim().toLowerCase(), ...(role === undefined ? {} : { role }),
      groups: channels.filter(channel => channel.members.includes(identity)).map(channel => channel.id),
    }),
  }
  return { memory: memory as unknown as TeamMemory, notes }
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
  const pcs = await machines()
  const { memory, notes } = fakeMemory()
  const launched: string[] = []
  const options: MndtApiOptions = {
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants,
    standing: standingReader(grants, grantsFile),
    connections: { vault },
    machines: { baseUrl: pcs.baseUrl, token: 'tok' },
    memory,
    turns: { current: () => undefined, launch: (message: { id: string }) => { launched.push(message.id) }, stop: () => undefined } as never,
    tasks: { launch: async () => ({ runId: 'run_1' }) },
  }
  const api = createMndtApi(options)
  const call = async (method: string, path: string, who: string, body?: unknown, headers: Record<string, string> = {}) => {
    const answer = await api({
      method, path, headers: { 'x-forwarded-email': who, 'x-mndt-gateway': SECRET, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: answer.status, body: (answer.body ?? {}) as Record<string, unknown> }
  }
  const agent = (await call('POST', '/agents', owner, { handle: 'compta', name: 'Compta', provider: 'vllm-qwen', model: 'q', connectors: [] })).body.agent as { id: string }
  const channel = (await call('POST', '/channels', owner, { name: 'finances', agents: [agent.id], connectors: [], members: [admin, operator, other, viewer] })).body.channel as Channel
  const lane = await service.laneOf(operator)
  const viewerLane = await service.laneOf(viewer)
  /** @returns a pending card, asked by `by` in `channelId`. */
  const card = async (kind: ApprovalAction, by: string, extra: Partial<Approval> = {}, channelId: string = channel.id): Promise<Approval> =>
    service.requestApproval({
      kind, title: `carte ${kind}`, payload: {}, requestedBy: by, channelId, requestedByAgent: { id: agent.id, handle: 'compta' }, ...extra,
    })
  const task = (destination: ScheduleProposal['destination']): ScheduleProposal => ({
    title: 'Relance', instructions: 'Fais le point.', cadence: { every: 'day', at: '08:00' }, agentId: agent.id, destination, eurPerRun: 0.2,
  })
  type Served = Approval & { canDecide?: boolean; canReject?: boolean; decidableBy?: string; requesterLeft?: boolean }
  /** @returns what `who` is served of a card (undefined: not served). */
  const served = async (who: string, id: string): Promise<Served | undefined> =>
    ((await call('GET', '/approvals', who)).body.approvals as Served[] | undefined)?.find(one => one.id === id)
  /** @returns what `who` is served of a card, then what the route does when they decide it. */
  const decide = async (who: string, id: string, decision: 'approved' | 'rejected') => {
    const seen = await served(who, id)
    const answer = await call('POST', `/approvals/${id}/decide`, who, { decision, ...(decision === 'rejected' ? { reason: 'non' } : {}) }, SHOWS)
    return {
      canDecide: seen?.canDecide, canReject: seen?.canReject, requesterLeft: seen?.requesterLeft,
      status: answer.status, code: answer.body.code,
    }
  }
  /** Put the agent in the operator's lane: a first task there, approved by an admin. */
  const agentInLane = async () => {
    const first = await card('propose_schedule', operator, { scheduleProposal: task({ kind: 'lane', member: operator }) }, lane.id)
    expect((await call('POST', `/approvals/${first.id}/decide`, admin, { decision: 'approved' }, SHOWS)).status).toBe(200)
  }
  const schedules = async (who: string) => ((await call('GET', '/schedules', who)).body.schedules as { id: string; requestedBy: string; can: Record<string, boolean> }[])
  return {
    call, service, holding, agent, channel, lane, viewerLane, card, task, served, decide, agentInLane, schedules, notes, pcs, launched,
    vault, grantsFile,
  }
}

describe('the rights of the roles: one test per line of the contract, what is served is what the route does', () => {
  it('§1 write in a channel, a lane, a direct: an Opérateur and above; a Lecteur 403 read-only, nothing kept, no turn', async () => {
    const t = await team()
    const direct = (await t.call('POST', '/directs', operator, { members: [viewer] })).body.channel as Channel
    for (const [conversation, who, may] of [
      [t.channel, viewer, false], [t.viewerLane, viewer, false], [direct, viewer, false],
      [t.channel, operator, true], [t.lane, operator, true], [direct, operator, true],
    ] as const) {
      const before = (await t.service.messages(conversation.id)).length
      const listed = ((await t.call('GET', '/channels', who)).body.channels as (Channel & { can: { post: boolean } })[]).find(one => one.id === conversation.id)
      const one = ((await t.call('GET', `/channels/${conversation.id}`, who)).body.channel as { can: { post: boolean } }).can.post
      const write = await t.call('POST', `/channels/${conversation.id}/messages`, who, { text: '@compta fais le point' })
      expect([conversation.kind, who, listed?.can.post, one, write.status], JSON.stringify(write.body))
        .toEqual([conversation.kind, who, may, may, may ? 201 : 403])
      if (!may) {
        expect(write.body.code).toBe('read-only')
        expect((await t.service.messages(conversation.id)).length).toBe(before)
      }
      expect((await t.call('GET', `/channels/${conversation.id}/messages`, who)).status).toBe(200)
    }
    // Each message kept launched its turns; a refused one launched nothing.
    expect(t.launched).toHaveLength(3)
  })

  it('§1 open a direct, create a channel: served as the route answers it, for each role', async () => {
    const t = await team()
    for (const [who, may] of [[owner, true], [admin, true], [operator, true], [viewer, false]] as const) {
      const can = ((await t.call('GET', '/channels', who)).body as { can: { createChannel: boolean; openDirect: boolean } }).can
      const made = await t.call('POST', '/channels', who, { name: `c-${who.split('@')[0] ?? 'x'}`, members: [], agents: [], connectors: [] })
      const opened = await t.call('POST', '/directs', who, { members: [who === admin ? owner : admin] })
      expect([who, can.createChannel, made.status === 201, can.openDirect, opened.status === 201 || opened.status === 200])
        .toEqual([who, may, may, may, may])
      if (!may) expect([made.body.code, opened.body.code]).toEqual(['read-only', 'read-only'])
    }
  })

  it('§1 what withdraws stays a Lecteur\'s: delete their message, leave a direct', async () => {
    const t = await team()
    const direct = (await t.call('POST', '/directs', operator, { members: [viewer] })).body.channel as Channel
    const theirs = await t.service.postMessage(t.channel.id, viewer, 'écrit avant de devenir Lecteur')
    expect((await t.call('POST', `/channels/${t.channel.id}/messages/${theirs.id}/delete`, viewer, {})).status).toBe(200)
    expect((await t.call('POST', `/channels/${direct.id}/leave`, viewer, {})).status).toBe(204)
  })

  it('§1 the gate, before any route: a Lecteur is refused 403 read-only on every write, known or not, but the named withdrawals', async () => {
    const t = await team()
    // The gate is tested itself, not a list read from api.ts: a path no route knows, and real
    // routes, answer the same, so a route added tomorrow is covered without being listed.
    const unknown = ['/no-such-route', '/no/such/route/at/all', `/channels/${t.channel.id}/no-such-tail`, '/approvals/x/decide/more', '/me/machine/stop/now']
    // Near misses of each withdrawal: another method, a segment more or less (a trailing slash is the
    // same path once canonical, identity.ts canonicalPath: the withdrawal itself).
    const nearMisses: readonly (readonly [string, string])[] = [
      ['DELETE', `/channels/${t.channel.id}/messages/x/delete`], ['POST', `/channels/${t.channel.id}/messages/x/delete/again`],
      ['POST', `/channels/${t.channel.id}/messages/delete`], ['PUT', `/channels/${t.channel.id}/leave`],
      ['POST', '/schedules/x/pause/again'], ['POST', '/schedules/x'], ['DELETE', '/schedules/x/run'],
      ['PUT', '/approvals/x/decide'], ['POST', '/me/connections/qonto'], ['DELETE', '/me/connections/qonto/key'],
      ['POST', '/me/machine/start'], ['DELETE', '/me/machine/stop'],
    ]
    const known = ['/channels', `/channels/${t.channel.id}/messages`, '/agents', '/directs', '/schedules/x/run', '/schedules/x/resume', '/missions', '/memory']
    let checked = 0
    for (const path of [...unknown, ...known]) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        if (VIEWER_WITHDRAWS.some(route => route.method === method && route.pattern.test(path))) continue
        const answer = await t.call(method, path, viewer, { decision: 'approved', text: 'x' })
        expect([method, path, answer.status, answer.body.code]).toEqual([method, path, 403, 'read-only'])
        checked += 1
      }
    }
    for (const [method, path] of nearMisses) {
      const answer = await t.call(method, path, viewer, { decision: 'rejected' })
      expect([method, path, answer.status, answer.body.code]).toEqual([method, path, 403, 'read-only'])
      checked += 1
    }
    expect(checked).toBeGreaterThan(60)
    // The same unknown path for an Opérateur: not the gate's (a 404 of no route), so the 403 above is the gate's.
    expect((await t.call('POST', '/no-such-route', operator, {})).body.code).not.toBe('read-only')
    // The exceptions, each named with why; a card is only rejected, never approved.
    expect(VIEWER_WITHDRAWS.map(route => route.why)).toEqual([
      'delete their own message (its turns stop)', 'leave a direct', 'pause their own request', 'delete their own request',
      'reject a card of their own (a rejection only)', 'disconnect one of their accounts', 'turn their computer off',
    ])
    expect((await t.call('POST', '/approvals/x/decide', viewer, { decision: 'approved' })).body.code).toBe('read-only')
  })

  it('§6 can.share on each listed note is the route\'s answer: its author, an Opérateur or above', async () => {
    const t = await team()
    for (const who of [owner, admin, operator, viewer]) {
      const id = `mem_${who.split('@')[0] ?? ''}`
      t.notes.set(id, { id, createdBy: who, scope: { kind: 'person', id: who } })
      const listed = ((await t.call('GET', '/memory', who)).body.notes as { id: string; can?: { share: boolean } }[]).find(note => note.id === id)
      const shared = await t.call('POST', `/memory/${id}/scope`, who, { scope: { kind: 'group', id: t.channel.id } })
      expect([who, listed?.can?.share, shared.status === 200], JSON.stringify(shared.body)).toEqual([who, who !== viewer, who !== viewer])
    }
    // Someone else's note they read (a channel's): never theirs to share.
    const theirs = ((await t.call('GET', '/memory', admin)).body.notes as { createdBy: string; can: { share: boolean } }[])
      .filter(note => note.createdBy !== admin)
    expect(theirs.length).toBeGreaterThan(0)
    expect(theirs.every(note => !note.can.share)).toBe(true)
  })

  it('§3 a task: run by hand and resumed by a decider, or by its requester in their own lane; an Admin\'s team task is not its requester\'s to run', async () => {
    const t = await team()
    await t.agentInLane()
    const there = await t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'channel', channelId: t.channel.id }) })
    expect((await t.call('POST', `/approvals/${there.id}/decide`, admin, { decision: 'approved' }, SHOWS)).status).toBe(200)
    const mine = (await t.schedules(operator))
    const inLane = mine.find(one => one.can.run)?.id ?? ''
    const inChannel = mine.find(one => one.id !== inLane)?.id ?? ''
    const cases = [[operator, inLane, true], [operator, inChannel, false], [admin, inChannel, true], [admin, inLane, true]] as const
    for (const [who, id, may] of cases) {
      const can = (await t.schedules(who)).find(one => one.id === id)?.can
      const ran = await t.call('POST', `/schedules/${id}/run`, who)
      expect([who, id === inLane, can?.run, ran.status === 200 || ran.status === 202]).toEqual([who, id === inLane, may, may])
    }
    // Paused: resumed by the same rule.
    for (const id of [inLane, inChannel]) expect((await t.call('POST', `/schedules/${id}/pause`, operator)).status).toBe(200)
    for (const [who, id, may] of [[operator, inChannel, false], [operator, inLane, true], [admin, inChannel, true]] as const) {
      const can = (await t.schedules(who)).find(one => one.id === id)?.can
      const resumed = await t.call('POST', `/schedules/${id}/resume`, who)
      expect([who, id === inLane, can?.resume, resumed.status === 200]).toEqual([who, id === inLane, may, may])
    }
  })

  it('§3 pausing or deleting one\'s own request stays theirs, a Lecteur\'s too (it withdraws); never another\'s', async () => {
    const t = await team()
    const there = await t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'channel', channelId: t.channel.id }) })
    expect((await t.call('POST', `/approvals/${there.id}/decide`, admin, { decision: 'approved' }, SHOWS)).status).toBe(200)
    const id = (await t.schedules(operator))[0]?.id ?? ''
    // The requester is now a Lecteur.
    t.holding(FULL.map(row => (row.subject === operator ? { ...row, role: 'viewer' } : row)))
    const can = (await t.schedules(operator)).find(one => one.id === id)?.can
    expect(can).toMatchObject({ run: false, pause: true, delete: true })
    expect((await t.call('POST', `/schedules/${id}/run`, operator)).body.code).toBe('read-only')
    expect((await t.call('POST', `/schedules/${id}/pause`, operator)).status).toBe(200)
    expect((await t.schedules(operator)).find(one => one.id === id)?.can).toMatchObject({ resume: false })
    expect((await t.call('POST', `/schedules/${id}/resume`, operator)).body.code).toBe('read-only')
    expect((await t.call('POST', `/schedules/${id}/pause`, other)).status).not.toBe(200)
    expect((await t.call('DELETE', `/schedules/${id}`, other)).status).not.toBe(200)
    expect((await t.call('DELETE', `/schedules/${id}`, operator)).status).toBe(200)
  })

  it('§1 a computer: started by an Opérateur and above (a Lecteur 403 read-only, before the sidecar); turned off by anyone', async () => {
    const t = await team()
    for (const [who, may] of [[owner, true], [operator, true], [viewer, false]] as const) {
      const can = ((await t.call('GET', '/me/machine', who)).body as { can: { start: boolean } }).can.start
      const started = await t.call('POST', '/me/machine/start', who)
      expect([who, can, started.status === 200]).toEqual([who, may, may])
      if (!may) expect(started.body.code).toBe('read-only')
    }
    expect(t.pcs.started).toHaveLength(2)
    expect((await t.call('POST', '/me/machine/stop', viewer)).status).toBe(200)
  })

  it('§4 a connection: added by an Opérateur and above, by hand or by card; removed by anyone', async () => {
    const t = await team()
    expect(await t.call('POST', '/me/connections/qonto/key', viewer, { key: QONTO_KEY })).toMatchObject({ status: 403, body: { code: 'read-only' } })
    expect((await t.call('POST', '/me/connections/qonto/key', operator, { key: QONTO_KEY })).status).toBe(204)
    expect((await t.call('DELETE', '/me/connections/qonto', operator)).status).toBe(204)
    expect((await t.call('DELETE', '/me/connections/qonto', viewer)).status).not.toBe(403)
  })

  it('§0 a person gone since the gate: their write is refused no-role, as everywhere', async () => {
    const t = await team()
    t.holding(FULL.filter(row => row.subject !== operator))
    expect(await t.call('POST', `/channels/${t.channel.id}/messages`, operator, { text: 'encore là ?' })).toMatchObject({ status: 403, body: { code: 'no-role' } })
  })

  it('§0 the roles unsure (no owner): nothing approved nor started, 503; rejecting and withdrawing stay; repaired, it is', async () => {
    const t = await team()
    await t.agentInLane()
    const asked = await t.card('send-email', operator)
    const id = (await t.schedules(operator))[0]?.id ?? ''
    t.holding(FULL.filter(row => row.role !== 'owner'))
    expect(await t.decide(admin, asked.id, 'approved')).toMatchObject({ canDecide: false, status: 503, code: 'roles-unreadable' })
    expect((await t.served(admin, asked.id))?.decidableBy).toBeUndefined()
    expect(((await t.call('GET', '/me/machine', operator)).body as { can: { start: boolean } }).can.start).toBe(false)
    expect(await t.call('POST', '/me/machine/start', operator)).toMatchObject({ status: 503, body: { code: 'roles-unreadable' } })
    expect(await t.call('POST', `/channels/${t.channel.id}/messages`, operator, { text: 'x' })).toMatchObject({ status: 503, body: { code: 'roles-unreadable' } })
    expect((await t.schedules(operator)).find(one => one.id === id)?.can).toMatchObject({ run: false, pause: true })
    expect(await t.call('POST', `/schedules/${id}/run`, operator)).toMatchObject({ status: 503, body: { code: 'roles-unreadable' } })
    expect((await t.call('POST', `/schedules/${id}/pause`, operator)).status).toBe(200)
    expect(await t.call('POST', `/schedules/${id}/resume`, operator)).toMatchObject({ status: 503, body: { code: 'roles-unreadable' } })
    t.holding(FULL)
    expect(((await t.call('GET', '/me/machine', operator)).body as { can: { start: boolean } }).can.start).toBe(true)
    expect(await t.decide(admin, asked.id, 'approved')).toMatchObject({ canDecide: true, status: 200 })
  })

  it('§2 its requester gone: a team card can no longer be approved, said, nobody awaited; a decider rejects it', async () => {
    const t = await team()
    const asked = await t.card('send-email', operator)
    t.holding(FULL.filter(row => row.subject !== operator))
    const seen = await t.served(admin, asked.id)
    expect([seen?.canDecide, seen?.canReject, seen?.requesterLeft, seen?.decidableBy]).toEqual([false, true, true, undefined])
    expect(await t.decide(admin, asked.id, 'approved')).toMatchObject({ status: 403, code: 'not-yours-to-decide' })
    expect(await t.decide(admin, asked.id, 'rejected')).toMatchObject({ status: 200 })
  })

  it('§2 a Lecteur\'s own note: they approve nothing, reject its card alone, and nobody is awaited', async () => {
    const t = await team()
    const asked = await t.card('propose_memory', viewer, { memoryProposal: { kind: 'fact', text: 'Je préfère le matin.', scope: { kind: 'person', id: viewer } } }, t.viewerLane.id)
    const seen = await t.served(viewer, asked.id)
    expect([seen?.canDecide, seen?.canReject, seen?.decidableBy]).toEqual([false, true, undefined])
    expect((await t.call('POST', `/approvals/${asked.id}/decide`, viewer, { decision: 'approved' }, SHOWS)).body.code).toBe('read-only')
    expect((await t.call('POST', `/approvals/${asked.id}/decide`, viewer, { decision: 'rejected', reason: 'non' })).status).toBe(200)
  })
})

/** Every sort of card, asked by the Opérateur (the requester), and who may approve and reject it. */
describe('canDecide, canReject and decidableBy: for each role and each sort of card, the route\'s own answer', () => {
  type Row = readonly [who: string, approve: boolean | 'unread', reject: boolean, by: string | undefined]
  type Deciders = { owner?: Row; admin?: Row }
  const everyone = (approve: boolean, reject: boolean, by: string | undefined, deciders: Deciders = {}): readonly Row[] => [
    deciders.owner ?? [owner, true, true, undefined],
    deciders.admin ?? [admin, true, true, undefined],
    [operator, approve, reject, by],
    [other, false, false, by],
    [viewer, false, false, by],
  ]
  type Team = Awaited<ReturnType<typeof team>>
  const sorts: readonly { name: string; ask: (t: Team, n: number) => Promise<Approval>; rows: readonly Row[] }[] = [
    ...(['send-email', 'publish', 'spend', 'delete'] as const).map(kind => ({
      name: kind, ask: (t: Awaited<ReturnType<typeof team>>) => t.card(kind, operator), rows: everyone(false, false, 'decider'),
    })),
    {
      name: 'an agent at the default ceiling',
      ask: (t, n) => t.card('propose_agent', operator, { proposal: { handle: `sobre${n}`, name: 'Sobre', provider: 'vllm-qwen', model: 'q', eurPerMonth: 5 } }),
      rows: everyone(false, false, 'decider'),
    },
    {
      name: 'an agent above the default ceiling',
      ask: (t, n) => t.card('propose_agent', operator, { proposal: { handle: `cher${n}`, name: 'Cher', provider: 'vllm-qwen', model: 'q', eurPerMonth: 50 } }),
      rows: everyone(false, false, 'owner', { admin: [admin, false, true, 'owner'] }),
    },
    {
      name: 'a channel\'s context',
      ask: async (t) => {
        const version = (await t.service.channel(t.channel.id))?.context?.version ?? 0
        return t.card('propose_context', operator, { contextProposal: { text: 'Client : Orange.', baseVersion: version } })
      },
      rows: everyone(false, false, 'decider'),
    },
    {
      name: 'a task to a channel',
      ask: t => t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'channel', channelId: t.channel.id }) }),
      rows: everyone(false, false, 'decider'),
    },
    {
      name: 'a task of their own lane, with its agent',
      ask: t => t.card('propose_schedule', operator, { scheduleProposal: t.task({ kind: 'lane', member: operator }) }, t.lane.id),
      // Read by its person, and by the deciders (nobody decides in a lane: it rises); nobody else.
      rows: [[owner, true, true, undefined], [admin, true, true, undefined], [operator, true, true, undefined],
        [other, 'unread', false, undefined], [viewer, 'unread', false, undefined]],
    },
    {
      name: 'a note an agent proposes for the channel',
      ask: t => t.card('propose_memory', operator, { memoryProposal: { kind: 'fact', text: 'Orange paie à 60 jours.', scope: { kind: 'group', id: t.channel.id } } }),
      rows: everyone(false, false, 'decider'),
    },
    {
      name: 'a personal note of theirs',
      ask: t => t.card('propose_memory', operator, { memoryProposal: { kind: 'fact', text: 'Je préfère le matin.', scope: { kind: 'person', id: operator } } }, t.lane.id),
      rows: [[owner, 'unread', false, undefined], [admin, 'unread', false, undefined], [operator, true, true, undefined],
        [other, 'unread', false, undefined], [viewer, 'unread', false, undefined]],
    },
    {
      name: 'sharing a note of theirs into the channel',
      ask: async (t, n) => {
        t.notes.set(`mem_own${n}`, { id: `mem_own${n}`, createdBy: operator, scope: { kind: 'person', id: operator }, text: 'x' })
        return t.card('propose_memory_scope', operator, { memoryScopeProposal: { noteId: `mem_own${n}`, scope: { kind: 'group', id: t.channel.id } } }, t.lane.id)
      },
      rows: [[owner, 'unread', false, undefined], [admin, 'unread', false, undefined], [operator, true, true, undefined],
        [other, 'unread', false, undefined], [viewer, 'unread', false, undefined]],
    },
  ]

  for (const sort of sorts) {
    it(sort.name, async () => {
      const t = await team()
      await t.agentInLane()
      let n = 0
      for (const [who, approve, reject, by] of sort.rows) {
        const toApprove = await sort.ask(t, (n += 1))
        const toReject = await sort.ask(t, (n += 1))
        const seen = await t.served(who, toApprove.id)
        const approved = await t.call('POST', `/approvals/${toApprove.id}/decide`, who, { decision: 'approved' }, SHOWS)
        const rejected = await t.call('POST', `/approvals/${toReject.id}/decide`, who, { decision: 'rejected', reason: 'non' })
        // The cards left pending go (a requester has at most three proposals waiting), by the service itself.
        for (const left of [toApprove, toReject]) await t.service.decideApproval(left.id, owner, 'rejected', 'ménage').catch(() => undefined)
        if (approve === 'unread') {
          // Not served: the route answers as for an absent card (a Lecteur is refused any approval first).
          // A note moved by its author: a decider may still reject it unread (C on #213), never read it.
          const moved = sort.name.startsWith('sharing') && (who === owner || who === admin)
          expect([who, seen, approved.status, rejected.status]).toEqual([who, undefined, who === viewer ? 403 : 404, moved ? 200 : 404])
          continue
        }
        expect([who, seen?.canDecide, seen?.canReject, seen?.decidableBy], JSON.stringify(seen)).toEqual([who, approve, reject, by])
        expect([who, approved.status === 200, rejected.status === 200], JSON.stringify([approved.body, rejected.body]))
          .toEqual([who, approve, reject])
      }
    })
  }

  it('a connection card: never approved by a decision; « Pas maintenant » is its requester\'s alone; nobody else reads it', async () => {
    const t = await team()
    const ask = () => t.card('propose_connection', operator, { connectionProposal: { connector: 'qonto', action: 'connect' } }, t.lane.id)
    const first = await ask()
    const seen = await t.served(operator, first.id)
    expect([seen?.canDecide, seen?.canReject, seen?.decidableBy]).toEqual([true, true, undefined])
    expect((await t.call('POST', `/approvals/${first.id}/decide`, operator, { decision: 'approved' })).status).not.toBe(200)
    expect((await t.call('POST', `/approvals/${first.id}/decide`, operator, { decision: 'rejected' })).status).toBe(200)
    const second = await ask()
    for (const who of [owner, admin, other]) {
      expect([who, await t.served(who, second.id), (await t.call('POST', `/approvals/${second.id}/decide`, who, { decision: 'rejected' })).status])
        .toEqual([who, undefined, 404])
    }
  })
})

describe('a workstation reached by tokens (solo): its answers have not changed', () => {
  /** @param rows - the role table. @returns the API at the workstation, its person `owner`. */
  async function solo(rows: readonly unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), 'role-rights-solo-'))
    const grantsFile = join(dir, 'grants.json')
    writeFileSync(grantsFile, JSON.stringify({ grants: rows }))
    const service = new WorkbenchService({ store: new MemoryStore() })
    const pcs = await machines()
    const vault = new ConnectionVault(mkdtempSync(join(tmpdir(), 'role-rights-solo-vault-')), () => [{ key: randomBytes(32), version: '1' }])
    const api = createMndtApi({
      service,
      runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: { tokens: { me: { user: owner } } },
      grants: fileGrants(grantsFile),
      connections: { vault },
      machines: { baseUrl: pcs.baseUrl, token: 'tok' },
      tasks: { launch: async () => ({ runId: 'run_1' }) },
    })
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const answer = await api({ method, path, authorization: 'Bearer me', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: answer.status, body: (answer.body ?? {}) as Record<string, unknown> }
    }
    return { call, service }
  }

  for (const [name, rows] of [
    ['its person the owner', [{ subject: owner, role: 'owner' }]],
    ['a table without an owner (its person an admin): no standing is read, nothing answers roles-unreadable', [{ subject: owner, role: 'admin' }]],
  ] as const) {
    it(name, async () => {
      const s = await solo(rows)
      const made = await s.call('POST', '/channels', { name: 'general', members: [], agents: [], connectors: [] })
      expect(made.status).toBe(201)
      const channel = made.body.channel as Channel
      expect(((await s.call('GET', '/channels')).body as { can: unknown }).can).toEqual({ createChannel: true, openDirect: true })
      expect((await s.call('POST', `/channels/${channel.id}/messages`, { text: 'bonjour' })).status).toBe(201)
      expect(((await s.call('GET', '/me/machine')).body as { can: { start: boolean } }).can.start).toBe(true)
      expect((await s.call('POST', '/me/machine/start')).status).toBe(200)
      expect((await s.call('POST', '/me/connections/qonto/key', { key: QONTO_KEY })).status).toBe(204)
      const card = await s.service.requestApproval({ kind: 'send-email', title: 'x', payload: {}, requestedBy: owner, channelId: channel.id })
      const listed = ((await s.call('GET', '/approvals')).body.approvals as { id: string; canDecide: boolean; canReject: boolean }[]).find(one => one.id === card.id)
      expect([listed?.canDecide, listed?.canReject]).toEqual([true, true])
      expect((await s.call('POST', `/approvals/${card.id}/decide`, { decision: 'approved' }, SHOWS)).status).toBe(200)
    })
  }

  it('a table that names nobody: a member of a conversation writes in it, as before', async () => {
    const s = await solo([])
    const channel = await s.service.createChannel({ name: 'general', members: [owner], agents: [], connectors: [] }, owner)
    expect((await s.call('POST', `/channels/${channel.id}/messages`, { text: 'bonjour' })).status).toBe(201)
  })
})

describe('the author of a turn (turns.ts authorHolds, as the gateway wires it)', () => {
  it('holds and writes: goes on; a Lecteur or gone: stops; unsure: nothing starts, nothing stopped', () => {
    expect(authorWrites({ kind: 'holds', role: 'operator' })).toBe(true)
    expect(authorWrites({ kind: 'holds', role: 'viewer' })).toBe(false)
    expect(authorWrites({ kind: 'gone' })).toBe(false)
    expect(authorWrites({ kind: 'unsure', reason: 'x' })).toBeUndefined()
  })
})
