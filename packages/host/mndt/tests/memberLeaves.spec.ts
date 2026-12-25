/**
 * A member removed from the page (POST /members/applied, after null) leaves
 * nothing running: their turns waiting or running stop, their tasks stop and
 * pause, their computer is turned off. A turn whose author lost their role
 * without that call (the call failed) is refused at its start all the same:
 * turns.ts reads the author's role again (#stale).
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Message, PriceGrid } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { fileGrants } from '../src/grants.ts'
import { roleOf } from '../src/policy.ts'
import { TurnScheduler } from '../src/turns.ts'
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
async function machines(status = 200) {
  const stopped: string[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString() })
    request.on('end', () => {
      if (request.url === '/pcs/stop' && request.headers['x-machine-token'] === 'machine-token') stopped.push((JSON.parse(body) as { identity: string }).identity)
      response.writeHead(status, { 'content-type': 'application/json' }).end('{}')
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  servers.push(server)
  return { stopped, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

async function team(options: { machinesUrl?: string; tasks?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'leaves-'))
  const grantsFile = join(dir, 'grants.json')
  const holding = (rows: readonly unknown[]) => { writeFileSync(grantsFile, JSON.stringify({ grants: rows })) }
  holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
  const grants = fileGrants(grantsFile)
  const service = new WorkbenchService({ store: new MemoryStore() })
  const engine = new Engine()
  const turns = new TurnScheduler({
    service, engine, prices: PRICES, dataDir: dir,
    authorHolds: async (subject) => {
      const table = await grants.grants()
      return !table.ok || roleOf(table.grants, subject.trim().toLowerCase()) !== undefined
    },
  })
  const asked: string[] = []
  const api = createMndtApi({
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants,
    rolesFrom: 'members',
    instanceOwner: owner,
    turns,
    ...(options.tasks === true
      ? { tasks: { launch: async () => ({ refused: 'gone' }), stopRequester: async (subject: string) => { asked.push(subject); return { stopped: 1, paused: 2 } } } as never }
      : {}),
    ...(options.machinesUrl === undefined ? {} : { machines: { baseUrl: options.machinesUrl, token: 'machine-token' } }),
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
  return { api, call, service, engine, turns, holding, say, turnOf, asked }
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
    t.holding([{ subject: owner, role: 'owner' }])
    const applied = await t.call('POST', '/members/applied', owner, leaves(operator))
    expect(applied).toMatchObject({ status: 200, body: { recorded: true, stopped: { turns: 2 } } })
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

  it('their tasks stop and pause, their computer is turned off; each said', async () => {
    const pcs = await machines()
    const t = await team({ machinesUrl: pcs.baseUrl, tasks: true })
    t.holding([{ subject: owner, role: 'owner' }])
    const applied = await t.call('POST', '/members/applied', owner, leaves(operator))
    expect(applied.body).toMatchObject({ recorded: true, stopped: { turns: 0, tasks: { stopped: 1, paused: 2 }, computer: 'off' } })
    expect(t.asked).toEqual([operator])
    expect(pcs.stopped).toEqual([operator])
  })

  it('a computer that does not stop is said, the removal still recorded', async () => {
    const pcs = await machines(500)
    const t = await team({ machinesUrl: pcs.baseUrl })
    t.holding([{ subject: owner, role: 'owner' }])
    expect((await t.call('POST', '/members/applied', owner, leaves(operator))).body)
      .toMatchObject({ recorded: true, stopped: { turns: 0, computer: 'failed' } })
  })

  it('a change of role is no departure: nothing is stopped', async () => {
    const t = await team()
    t.holding([{ subject: owner, role: 'owner' }, { subject: operator, role: 'viewer' }])
    const applied = await t.call('POST', '/members/applied', owner, { subject: operator, before: 'operator', after: 'viewer' })
    expect(applied.status).toBe(200)
    expect(applied.body).not.toHaveProperty('stopped')
  })
})
