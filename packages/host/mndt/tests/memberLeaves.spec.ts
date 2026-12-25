/**
 * A member removed from the page (the members' changes follower, hurried by
 * POST /members/applied) leaves nothing running: their turns waiting or running stop, their tasks stop and
 * pause, their computer is turned off. A turn whose author lost their role
 * without that call (the call failed) is refused at its start all the same:
 * turns.ts reads the author's role again (#stale).
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryStore, REQUESTER_LEFT_ACTOR, REQUESTER_LEFT_SENTENCE, WorkbenchService } from '../src/core/index.ts'
import type { Message, PriceGrid } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { fileGrants } from '../src/grants.ts'
import { authorWrites, standingReader } from '../src/members/standing.ts'
import { TurnScheduler } from '../src/turns.ts'
import { GATEWAY_OWN_HEADERS, gatewayOwnProof } from '../src/identity.ts'
import { createMemberChanges, workbenchTidying } from '../src/members/changes.ts'
import { stopWhatTheyStarted } from '../src/members/leave.ts'
import { appendLedger, newChangeId } from '../src/members/ledger.ts'
import type { TurnEngine, TurnInput, TurnOutput } from '../src/turns.ts'

const owner = 'duke@datanalysis.re'
const operator = 'jdoe@datanalysis.re'
const SECRET = 'gateway-secret-for-tests'
const PRICES: PriceGrid = { 'vllm-qwen/*': { input: 0, output: 0 } }
const as = (who: string) => ({ 'x-forwarded-email': who, 'x-mndt-gateway': SECRET })

/** An engine that holds every turn until released, and throws once aborted. */
class Engine implements TurnEngine {
  readonly seen: TurnInput[] = []
  hold: Promise<void> | undefined
  async run(input: TurnInput): Promise<TurnOutput> {
    this.seen.push(input)
    if (this.hold !== undefined) await this.hold
    if (input.signal.aborted) throw new Error('turn stopped')
    return { text: `réponse à ${input.actor ?? ''}`, sessionId: `ses-${input.turnId}`, tokens: { input: 10, output: 0 } }
  }
}

const servers: { close: () => void }[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })

/** @returns a machine service that records the computers it is asked to stop. */
async function machines(initial = 200) {
  const stopped: string[] = []
  const state: { status: number; gate?: Promise<void> } = { status: initial }
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString() })
    request.on('end', () => {
      void (async () => {
        if (state.gate !== undefined) await state.gate
        if (request.url === '/pcs/stop' && request.headers['x-machine-token'] === 'machine-token') stopped.push((JSON.parse(body) as { identity: string }).identity)
        response.writeHead(state.status, { 'content-type': 'application/json' }).end('{}')
      })()
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  servers.push(server)
  return { stopped, state, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

async function team(options: { machinesUrl?: string; tasks?: boolean; work?: (subject: string) => Promise<void> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'leaves-'))
  const grantsFile = join(dir, 'grants.json')
  const holding = (rows: readonly unknown[]) => { writeFileSync(grantsFile, JSON.stringify({ grants: rows })) }
  holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
  const grants = fileGrants(grantsFile)
  const service = new WorkbenchService({ store: new MemoryStore() })
  const engine = new Engine()
  const turns = new TurnScheduler({
    service, engine, prices: PRICES, dataDir: dir,
    // As the gateway wires it (gateway.ts).
    authorHolds: async subject => authorWrites(await standingReader(grants, grantsFile)(subject)),
  })
  const asked: string[] = []
  const tasks = { stopRequester: async (subject: string) => { asked.push(subject); return { stopped: 1, paused: 2 } } }
  const missionsAsked: string[] = []
  const missions = { stop: (filter: { readonly createdBy: string }) => { missionsAsked.push(filter.createdBy); return 1 } }
  const ledgerFile = join(dir, 'changes.jsonl')
  const warnings: string[] = []
  const memberChanges = createMemberChanges({
    grants,
    grantsFile,
    ledgerFile,
    file: join(dir, 'member-changes.json'),
    journal: change => service.recordRoleChange(change.actor, change.subject, { before: change.before ?? undefined, after: change.after ?? undefined, outcome: 'applied', id: change.id }),
    stop: (() => {
      const stopping = stopWhatTheyStarted({
        turns,
        cards: service,
        ...(options.tasks === true ? { tasks, missions } : {}),
        ...(options.machinesUrl === undefined ? {} : { machines: { baseUrl: options.machinesUrl, token: 'machine-token' } }),
        warn: () => undefined,
      })
      const extra = options.work
      if (extra === undefined) return stopping
      const work = async (subject: string, before: number): Promise<void> => { await extra(subject); await stopping.work(subject, before) }
      return { ...stopping, work }
    })(),
    ...workbenchTidying({ domainsFile: join(dir, 'member-domains.json') }),
    warn: (line) => { warnings.push(line) },
  })
  /** The members service applied a change: its ledger lines around the table. */
  const changed = async (subject: string, before: string | null, after: string | null, rows: readonly unknown[]) => {
    const id = newChangeId(Date.now())
    await appendLedger(ledgerFile, { id, state: 'intended', subject, actor: owner, at: new Date().toISOString(), before, after })
    holding(rows)
    await appendLedger(ledgerFile, { id, state: 'applied', at: new Date().toISOString() })
  }
  await memberChanges.follow()
  const api = createMndtApi({
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants,
    rolesFrom: 'members',
    instanceOwner: owner,
    turns,
    memberChanges,
  })
  const call = async (method: string, path: string, who: string, body?: unknown) =>
    api({ method, path, headers: as(who), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const agent = (await call('POST', '/agents', owner, { handle: 'assistant', name: 'Assistant', provider: 'vllm-qwen', model: 'q', connectors: [] }))
  const agentId = (agent.body as { agent: { id: string } }).agent.id
  const created = await call('POST', '/channels', owner, { name: 'general', agents: [agentId], connectors: [], members: [operator] })
  const channelId = (created.body as { channel: { id: string } }).channel.id
  const say = async (who: string, text: string): Promise<Message> => {
    const posted = await call('POST', `/channels/${channelId}/messages`, who, { text })
    expect(posted.status).toBe(201)
    return (posted.body as { message: Message }).message
  }
  const turnOf = async (message: Message) =>
    (await service.messages(channelId)).find(candidate => candidate.id === message.id)?.turns?.[0]
  /** As the gateway says it, in its own name. */
  const applied = async (body: unknown) => {
    const text = JSON.stringify(body)
    const time = String(Date.now())
    return api({
      method: 'POST', path: '/members/applied', body: text,
      headers: { ...as(owner), [GATEWAY_OWN_HEADERS.time]: time, [GATEWAY_OWN_HEADERS.proof]: gatewayOwnProof(SECRET, '/members/applied', time, owner, text) },
    })
  }
  return {
    api, call, service, engine, turns, holding, say, turnOf, asked, missionsAsked, applied, memberChanges, changed, warnings, grantsFile,
  }
}

const leaves = (subject: string) => ({ subject, before: 'operator', after: null })

describe('a member who leaves', () => {
  it('their running turn stops, their queued one never starts, the others go on', async () => {
    const t = await team()
    let release = (): void => undefined
    t.engine.hold = new Promise((resolve) => { release = resolve })
    const running = await t.say(operator, '@assistant longue tâche')
    const others = await t.say(owner, '@assistant autre chose')
    const queued = await t.say(operator, '@assistant encore une')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(t.engine.seen).toHaveLength(1)
    await t.changed(operator, 'operator', null, [{ subject: owner, role: 'owner' }])
    expect(await t.applied(leaves(operator))).toMatchObject({ status: 200, body: { recorded: true, followed: 'done' } })
    expect(t.engine.seen[0]?.signal.aborted).toBe(true)
    release()
    await t.turns.settled()
    expect((await t.turnOf(running))?.status).toBe('cancelled')
    expect((await t.turnOf(queued))?.status).toBe('cancelled')
    expect((await t.turnOf(others))?.status).toBe('done')
    expect(t.engine.seen.map(input => input.actor)).toEqual([operator, owner])
  })

  it('a turn whose author lost their role, the call never made, is refused at its start', async () => {
    const t = await team()
    let release = (): void => undefined
    t.engine.hold = new Promise((resolve) => { release = resolve })
    await t.say(owner, '@assistant d’abord')
    const later = await t.say(operator, '@assistant ensuite')
    await new Promise(resolve => setTimeout(resolve, 20))
    t.holding([{ subject: owner, role: 'owner' }])
    release()
    await t.turns.settled()
    expect(await t.turnOf(later)).toMatchObject({ status: 'cancelled', reason: 'Son auteur n’a plus accès à cet espace.' })
    expect(t.engine.seen).toHaveLength(1)
  })

  it('the cards that engaged them alone close, said, once; a card of the team stays, its requester gone', async () => {
    const t = await team()
    const lane = await t.service.laneOf(operator)
    const ask = (extra: Record<string, unknown>, channelId = lane.id) => t.service.requestApproval({
      title: 'carte', payload: {}, requestedBy: operator, channelId, ...extra,
    } as never)
    const connection = await ask({ kind: 'propose_connection', connectionProposal: { connector: 'qonto', action: 'connect' } })
    const note = await ask({ kind: 'propose_memory', memoryProposal: { kind: 'fact', text: 'x', scope: { kind: 'person', id: operator } } })
    const general = (await t.service.channelsOf(owner)).find(channel => channel.name === 'general')?.id ?? ''
    const teamCard = await ask({ kind: 'send-email' }, general)
    await t.changed(operator, 'operator', null, [{ subject: owner, role: 'owner' }])
    expect((await t.applied(leaves(operator))).body).toEqual({ recorded: true, followed: 'done' })
    const state = (id: string) => t.service.snapshot().then(snapshot => snapshot.approvals.find(card => card.id === id))
    for (const id of [connection.id, note.id]) {
      expect(await state(id)).toMatchObject({ state: 'rejected', decidedBy: REQUESTER_LEFT_ACTOR, reason: REQUESTER_LEFT_SENTENCE })
    }
    expect((await state(teamCard.id))?.state).toBe('pending')
    const closings = (await t.service.snapshot()).events.filter(event => event.actor === REQUESTER_LEFT_ACTOR).length
    await t.memberChanges.follow()
    expect((await t.service.snapshot()).events.filter(event => event.actor === REQUESTER_LEFT_ACTOR).length).toBe(closings)
  })

  it('an absence without a removal (a row erased by mistake) closes no card: pending, requesterLeft, decidable again on their return', async () => {
    const t = await team()
    const lane = await t.service.laneOf(operator)
    const connection = await t.service.requestApproval({
      kind: 'propose_connection', title: 'carte', payload: {}, requestedBy: operator, channelId: lane.id,
      connectionProposal: { connector: 'qonto', action: 'connect' },
    } as never)
    t.holding([{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    await t.memberChanges.follow()
    const state = async () => (await t.service.snapshot()).approvals.find(card => card.id === connection.id)?.state
    expect(await state()).toBe('pending')
    expect((await t.service.snapshot()).events.filter(event => event.actor === REQUESTER_LEFT_ACTOR)).toEqual([])
    // Back: their card is theirs to answer again (« Pas maintenant »).
    t.holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
    await t.memberChanges.follow()
    const answered = await t.call('POST', `/approvals/${connection.id}/decide`, operator, { decision: 'rejected' })
    expect([answered.status, await state()]).toEqual([200, 'rejected'])
  })

  it('at a removal, a personal note closes only when it is for its requester', async () => {
    const t = await team()
    const general = (await t.service.channelsOf(owner)).find(channel => channel.name === 'general')?.id ?? ''
    const forSomeoneElse = await t.service.requestApproval({
      kind: 'propose_memory', title: 'carte', payload: {}, requestedBy: operator, channelId: general,
      memoryProposal: { kind: 'fact', text: 'x', scope: { kind: 'person', id: owner } },
    } as never)
    await t.changed(operator, 'operator', null, [{ subject: owner, role: 'owner' }])
    await t.applied(leaves(operator))
    expect((await t.service.snapshot()).approvals.find(card => card.id === forSomeoneElse.id)?.state).toBe('pending')
  })

  it('their tasks stop and pause, their computer is turned off, at the gateway\'s word', async () => {
    const pcs = await machines()
    const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
    await t.changed(operator, 'operator', null, [{ subject: owner, role: 'owner' }])
    expect((await t.applied(leaves(operator))).body).toEqual({ recorded: true, followed: 'done' })
    expect(t.asked).toEqual([operator])
    expect(t.missionsAsked).toEqual([operator])
    expect(pcs.stopped).toEqual([operator])
    // Once: the next passes stop them no more.
    await t.memberChanges.follow()
    expect(pcs.stopped).toEqual([operator])
  })

  it('a computer that does not stop is said, and tried again until it does', async () => {
    const pcs = await machines(500)
    const t = await team({ machinesUrl: pcs.baseUrl })
    await t.changed(operator, 'operator', null, [{ subject: owner, role: 'owner' }])
    await t.applied(leaves(operator))
    expect(t.warnings.join('\n')).toContain('the computer of jdoe@datanalysis.re could not be stopped')
    pcs.state.status = 200
    await t.memberChanges.follow()
    expect(pcs.stopped).toEqual([operator, operator])
    // The work was stopped once: the computer alone is tried again (a restart in between, the same).
    expect(t.asked).toEqual([])
    await t.memberChanges.follow()
    expect(pcs.stopped).toHaveLength(2)
  })

  it('the gateway\'s word lost: the next pass stops all the same', async () => {
    const pcs = await machines()
    const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
    await t.changed(operator, 'operator', null, [{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    expect(t.asked).toEqual([operator])
    expect(pcs.stopped).toEqual([operator])
  })

  it('a role lost without a removal (a table edited by hand): stopped all the same, it is reversible', async () => {
    const pcs = await machines()
    const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
    t.holding([{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    expect(pcs.stopped).toEqual([operator])
    // Back: stopped again only if they lose it again.
    t.holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
    await t.memberChanges.follow()
    t.holding([{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    expect(pcs.stopped).toEqual([operator, operator])
  })

  it('an unreadable role table: nothing new starts, nobody is stopped', async () => {
    const pcs = await machines()
    const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
    let release = (): void => undefined
    t.engine.hold = new Promise((resolve) => { release = resolve })
    await t.say(owner, '@assistant d’abord')
    const later = await t.say(operator, '@assistant ensuite')
    await new Promise(resolve => setTimeout(resolve, 20))
    writeFileSync(t.grantsFile, '{ broken')
    await t.memberChanges.follow()
    expect(pcs.stopped).toEqual([])
    release()
    await t.turns.settled()
    expect(await t.turnOf(later)).toMatchObject({ status: 'cancelled', reason: 'Les rôles de cet espace ne peuvent pas être lus : rien ne démarre.' })
    expect(t.engine.seen).toHaveLength(1)
  })

  it('a change of role that keeps writing stops nothing', async () => {
    const pcs = await machines()
    const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
    await t.changed(operator, 'operator', 'admin', [{ subject: owner, role: 'owner' }, { subject: operator, role: 'admin' }])
    const applied = await t.applied({ subject: operator, before: 'operator', after: 'admin' })
    expect(applied.body).toEqual({ recorded: true, followed: 'done' })
    expect(t.asked).toEqual([])
    expect(pcs.stopped).toEqual([])
  })

  it('an Opérateur become Lecteur: their work stops, their tasks pause, their computer goes off, once; nothing reopens when back', async () => {
    const pcs = await machines()
    const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
    await t.changed(operator, 'operator', 'viewer', [{ subject: owner, role: 'owner' }, { subject: operator, role: 'viewer' }])
    const applied = await t.applied({ subject: operator, before: 'operator', after: 'viewer' })
    expect(applied.body).toEqual({ recorded: true, followed: 'done' })
    expect(t.asked).toEqual([operator])
    expect(t.missionsAsked).toEqual([operator])
    expect(pcs.stopped).toEqual([operator])
    // Once: a later pass stops nothing again.
    await t.memberChanges.follow()
    expect(t.asked).toEqual([operator])
    expect(pcs.stopped).toEqual([operator])
    // Back to Opérateur: nothing is set going again by the follower.
    await t.changed(operator, 'viewer', 'operator', [{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
    await t.memberChanges.follow()
    expect(t.asked).toEqual([operator])
  })

  it('B1: a table empty, without an owner, or naming them on an invalid row: nobody stopped, nothing paused, nothing new starts; repaired, it starts', async () => {
    for (const broken of [
      [],
      [{ subject: operator, role: 'operator' }],
      [{ subject: owner, role: 'owner' }, { subject: operator, role: 'operatr' }],
    ]) {
      const pcs = await machines()
      const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
      let release = (): void => undefined
      t.engine.hold = new Promise((resolve) => { release = resolve })
      const running = await t.say(operator, '@assistant longue tâche')
      const later = await t.say(operator, '@assistant ensuite')
      await new Promise(resolve => setTimeout(resolve, 20))
      t.holding(broken)
      await t.memberChanges.follow()
      expect(t.engine.seen[0]?.signal.aborted, JSON.stringify(broken)).toBe(false)
      expect(t.asked).toEqual([])
      expect(t.missionsAsked).toEqual([])
      expect(pcs.stopped).toEqual([])
      release()
      await t.turns.settled()
      // The turn under way went to its end; the new one did not start.
      expect((await t.turnOf(running))?.status).toBe('done')
      expect(await t.turnOf(later)).toMatchObject({ status: 'cancelled', reason: 'Les rôles de cet espace ne peuvent pas être lus : rien ne démarre.' })
      t.holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
      const repaired = await t.say(owner, '@assistant et maintenant')
      await t.turns.settled()
      expect((await t.turnOf(repaired))?.status).toBe('done')
    }
  })

  it('B2: the table is read again just before each stop: a person put back meanwhile is not stopped, nor their computer', async () => {
    const second = 'second@datanalysis.re'
    const pcs = await machines()
    const late: { t?: Awaited<ReturnType<typeof team>> } = {}
    const t = await team({
      machinesUrl: pcs.baseUrl, tasks: true,
      // While the first is stopped, the second is put back (the page, at that very moment).
      work: async (subject) => { if (subject === operator) late.t?.holding([{ subject: owner, role: 'owner' }, { subject: second, role: 'operator' }]) },
    })
    late.t = t
    t.holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }, { subject: second, role: 'operator' }])
    await t.memberChanges.follow()
    t.holding([{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    expect(t.asked).toEqual([operator])
    expect(pcs.stopped).toEqual([operator])
  })

  it('B2: a person put back between their stop and their computer\'s keeps their computer', async () => {
    const pcs = await machines()
    const late: { t?: Awaited<ReturnType<typeof team>> } = {}
    const t = await team({
      machinesUrl: pcs.baseUrl, tasks: true,
      work: async () => { late.t?.holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }]) },
    })
    late.t = t
    t.holding([{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    expect(t.asked).toEqual([operator])
    expect(pcs.stopped).toEqual([])
  })

  it('B2: a slow computer never delays the stop of another person\'s work', async () => {
    const second = 'second@datanalysis.re'
    const pcs = await machines()
    const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
    t.holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }, { subject: second, role: 'operator' }])
    await t.memberChanges.follow()
    let open = (): void => undefined
    pcs.state.gate = new Promise((resolve) => { open = resolve })
    t.holding([{ subject: owner, role: 'owner' }])
    const pass = t.memberChanges.follow()
    await vi.waitFor(() => { expect(t.asked).toEqual([operator, second]) })
    expect(pcs.stopped).toEqual([])
    open()
    await pass
    expect(pcs.stopped).toEqual([operator, second])
  })

  it('B2: only the turns launched before the reading stop: one launched after it goes on', async () => {
    const t = await team()
    let release = (): void => undefined
    t.engine.hold = new Promise((resolve) => { release = resolve })
    const earlier = await t.say(operator, '@assistant d’abord')
    await new Promise(resolve => setTimeout(resolve, 5))
    const before = performance.now()
    const after = await t.say(operator, '@assistant ensuite')
    expect(t.turns.stop({ author: operator, before })).toBe(1)
    release()
    await t.turns.settled()
    expect((await t.turnOf(earlier))?.status).toBe('cancelled')
    expect((await t.turnOf(after))?.status).toBe('done')
  })
})
