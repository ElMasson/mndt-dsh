/**
 * What the space's policy does while a route is marked unreachable
 * (roles.json, onUnreachable): its fallback, said and paid, or no call; only
 * for the steps the policy places, never for an agent spoken to directly.
 */
import { describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Message, PriceGrid } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { parseModelRoles, playedOn } from '../src/model-roles.ts'
import { RouteUnreachable, TurnScheduler } from '../src/turns.ts'
import type { TurnEngine, TurnInput, TurnOutput } from '../src/turns.ts'

const owner = 'duke@datanalysis.re'
const PRICES: PriceGrid = {
  'qwen/*': { input: 0, output: 0 }, 'api/*': { input: 1, output: 1 }, 'own/*': { input: 2, output: 2 }, 'judge/*': { input: 1, output: 1 },
}
const ROUTES = '"routes": {"volume": "qwen/q", "repli": "api/flash", "jugement": "judge/j"}'
const roles = (onUnreachable: string, map = '"worker": "volume", "peer": "volume", "synthesis": "jugement"') =>
  `{${ROUTES}, "roles": {${map}}, "onUnreachable": ${onUnreachable}}`

/** An engine whose routes may be down. */
class Engine implements TurnEngine {
  readonly seen: TurnInput[] = []
  readonly down = new Set<string>()
  async run(input: TurnInput): Promise<TurnOutput> {
    this.seen.push(input)
    if (this.down.has(input.agent.provider)) throw new RouteUnreachable('connect ECONNREFUSED 10.0.0.5:8000')
    return { text: input.turnId.endsWith('-v') ? '{"ok": true}' : `réponse de ${input.agent.handle}`, tokens: { input: 1_000_000, output: 0 } }
  }

  /** @returns the models played since the last look. */
  played(): string[] { return this.seen.splice(0).map(input => `${input.agent.handle}:${input.agent.provider}/${input.agent.model}`) }
}

async function bench(policy: string) {
  let clock = new Date()
  const service = new WorkbenchService({ store: new MemoryStore(), now: () => clock })
  const engine = new Engine()
  const lines: string[] = []
  const turns = new TurnScheduler({
    service, engine, prices: PRICES, dataDir: '/tmp/mndt-onun', warn: (line) => { lines.push(line) },
    modelRoles: async () => parseModelRoles(policy, {}, PRICES),
  })
  const api = createMndtApi({
    service, turns, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { tokens: { owner: { user: owner } } },
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
  })
  const call = async (method: string, path: string, body?: unknown) =>
    (await api({ method, path, authorization: 'Bearer owner', ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).body as Record<string, unknown>
  const agent = async (handle: string, provider = 'own') =>
    (await service.createAgent({ handle, name: handle, provider, model: handle, eurPerMonth: 50 }, owner, 'owner')).id
  const channel = async (agents: string[]) => ((await call('POST', '/channels', { name: 'equipe', agents })).channel as { id: string }).id
  const ask = async (id: string, text: string) => {
    const posted = (await call('POST', `/channels/${id}/messages`, { text })).message as { id: string }
    await turns.settled()
    return ((await service.messages(id)) as readonly Message[]).find(message => message.id === posted.id)?.turns?.[0]
  }
  const fan = async () => {
    const [one, two, synth] = [await agent('un'), await agent('deux'), await agent('synthese')]
    const id = await channel([one, two, synth])
    await call('POST', `/channels/${id}/coordination`, { mode: 'parallel-synthesis', workers: [one, two], synthesizer: synth, maxEurPerTurn: 5 })
    return id
  }
  return {
    service, engine, turns, call, agent, channel, ask, fan, lines, later: (ms: number) => { clock = new Date(clock.getTime() + ms) },
  }
}

describe('a marked route, with a fallback declared', () => {
  it('two failures mark it; then its steps go to the fallback at once, said on the step and the turn, paid at its price; back on it once the mark ends', async () => {
    const b = await bench(roles('{"volume": "repli"}'))
    const id = await b.fan()
    b.engine.down.add('qwen')
    // The first turn's two workers: two failures, the route is marked.
    await b.ask(id, '@synthese un')
    expect(b.engine.played().slice(0, 2)).toEqual(['un:qwen/q', 'deux:qwen/q'])
    const second = await b.ask(id, '@synthese deux')
    expect(b.engine.played()).toEqual(['un:api/flash', 'deux:api/flash', 'synthese:judge/j'])
    expect(second?.steps?.map(step => [step.role, step.model, step.fallbackFrom, step.eur])).toEqual([
      ['worker', 'api/flash', 'volume', 1], ['worker', 'api/flash', 'volume', 1], ['synthesis', 'judge/j', undefined, 1],
    ])
    expect(second?.fallbackFrom).toEqual(['volume'])
    // Said to the operator once per mark, never the engine's words.
    await b.ask(id, '@synthese trois')
    expect(b.lines.filter(line => line.includes('« volume » (qwen/q) is unreachable'))).toHaveLength(1)
    b.engine.played()
    b.engine.down.clear()
    b.later(11 * 60_000)
    const back = await b.ask(id, '@synthese quatre')
    expect(b.engine.played().slice(0, 2)).toEqual(['un:qwen/q', 'deux:qwen/q'])
    expect(back?.fallbackFrom).toBeUndefined()
    expect((await b.service.snapshot()).routes).toEqual({})
  })

  it('is bounded at the fallback\'s price: what Qwen did for nothing is held to the turn\'s bound', async () => {
    const b = await bench(roles('{"volume": "repli"}'))
    const id = await b.fan()
    for (let n = 0; n < 2; n += 1) await b.service.noteRouteFailure('qwen/q')
    const agents = (await b.service.listAgents(true)).map(agent => agent.id)
    await b.call('POST', `/channels/${id}/coordination`, { mode: 'parallel-synthesis', workers: agents.slice(0, 2), synthesizer: agents[2], maxEurPerTurn: 0.005 })
    const turn = await b.ask(id, '@synthese')
    expect(turn?.steps?.filter(step => step.role === 'worker').map(step => step.verdict)).toEqual(['skipped', 'skipped'])
    expect(b.engine.played()).toEqual([])
  })

  it('an agent spoken to directly stays on its own model and says its route does not answer: no hidden paid fallback', async () => {
    const b = await bench(roles('{"volume": "repli"}'))
    const qwen = await b.agent('qwen', 'qwen')
    const id = await b.channel([qwen])
    b.engine.down.add('qwen')
    for (let n = 0; n < 3; n += 1) {
      expect(await b.ask(id, '@qwen bonjour')).toMatchObject({ status: 'failed', reasonKind: 'route-unreachable', reason: 'La route du modèle ne répond pas.' })
    }
    expect(new Set(b.engine.played())).toEqual(new Set(['qwen:qwen/qwen']))
  })

  it('the mark is the route\'s: an agent whose steps play elsewhere is not held by it, and a peer is proposed while its advice has somewhere to go', async () => {
    const b = await bench(roles('{"volume": "repli"}'))
    const asker = await b.agent('asker')
    const qwen = await b.agent('qwen', 'qwen')
    const id = await b.channel([asker, qwen])
    for (let n = 0; n < 2; n += 1) { await b.service.noteRouteFailure('qwen/q'); await b.service.noteRouteFailure('qwen/qwen') }
    // Its own route is marked and served as such; its advice would play on the fallback.
    const served = (await b.call('GET', '/agents')).agents as { id: string; routeUnreachable?: { since: string; until: string } }[]
    expect(served.find(agent => agent.id === qwen)?.routeUnreachable).toMatchObject({
      since: expect.any(String), until: expect.any(String),
    })
    expect(served.find(agent => agent.id === asker)).not.toHaveProperty('routeUnreachable')
    expect(await b.turns.unreachablePeers()).toEqual([])
    expect(await b.ask(id, '@asker bonjour')).toMatchObject({ status: 'done' })
    expect(b.engine.seen[0]?.prompt).toContain('@qwen')
  })
})

describe('the ceiling, when the route falls between a step\'s checks and its call', () => {
  /** @returns a bench whose route is marked by the next read of the marks after `checks` of them. */
  const falling = async (checks: number, eurPerMonth: number) => {
    const b = await bench(roles('{"volume": "repli"}'))
    const id = await b.fan()
    for (const agent of await b.service.listAgents(true)) if (agent.handle !== 'synthese') await b.service.updateAgent(agent.id, { eurPerMonth }, owner, 'owner')
    const real = b.service.unreachableRoutes.bind(b.service)
    let reads = 0
    b.service.unreachableRoutes = async () => {
      reads += 1
      return reads > checks ? new Map([['qwen/q', { since: new Date().toISOString(), until: new Date(Date.now() + 600_000).toISOString() }]]) : real()
    }
    return { b, id }
  }

  it('an agent whose ceiling the paid fallback would pass: no call, nothing billed, the step says why', async () => {
    // On Qwen, free, every check passes; the fallback's reservation (8 192 tokens at 1 €/M) does not fit in 0.005 €.
    for (let checks = 1; checks <= 6; checks += 1) {
      const { b, id } = await falling(checks, 0.005)
      const turn = await b.ask(id, '@synthese')
      const worker = turn?.steps?.filter(step => step.role === 'worker') ?? []
      expect([checks, b.engine.played().filter(model => model.includes('api/'))]).toEqual([checks, []])
      expect(worker.filter(step => step.fallbackFrom !== undefined)).toEqual([])
      expect(worker.some(step => step.eur !== undefined && step.eur > 0)).toBe(false)
    }
  })

  it('with room under it, the same fall goes to the fallback, paid', async () => {
    const { b, id } = await falling(1, 50)
    expect((await b.ask(id, '@synthese'))?.fallbackFrom).toEqual(['volume'])
    expect(b.engine.played()).toContain('un:api/flash')
  })
})

describe('a verifier back on its own agent\'s model', () => {
  it('marked, that model is not called: the draft alone, its notice says so', async () => {
    const b = await bench('{"routes": {"j": "own/auteur"}, "roles": {"verifier": "j"}}')
    const [author, verifier] = [await b.agent('auteur'), await b.agent('verif', 'qwen')]
    const id = await b.channel([author, verifier])
    await b.call('POST', `/channels/${id}/coordination`, { mode: 'author-verifier', author, verifier })
    for (let n = 0; n < 2; n += 1) await b.service.noteRouteFailure('qwen/verif')
    await b.ask(id, '@auteur fais le point')
    expect(b.engine.played()).toEqual(['auteur:own/auteur'])
    const reply = ((await b.service.messages(id)) as readonly Message[]).find(message => message.author.kind === 'agent')
    expect(reply).toMatchObject({ text: 'réponse de auteur', notice: 'unverified-route-unreachable' })
  })

  it('its route not answering at the call: the draft is not lost either', async () => {
    const b = await bench('{}')
    const [author, verifier] = [await b.agent('auteur'), await b.agent('verif', 'qwen')]
    const id = await b.channel([author, verifier])
    await b.call('POST', `/channels/${id}/coordination`, { mode: 'author-verifier', author, verifier })
    b.engine.down.add('qwen')
    const turn = await b.ask(id, '@auteur fais le point')
    expect(turn?.status).toBe('done')
    expect(turn?.steps?.[1]).toMatchObject({ role: 'verifier', verdict: 'skipped', notes: ['La route du modèle ne répond pas.'] })
    expect(JSON.stringify(turn)).not.toContain('10.0.0.5')
  })
})

describe('a marked route, with « refuse », its fallback down too, or nothing declared', () => {
  it('« refuse »: no call, nothing paid, the step says why; its agents are no peers meanwhile', async () => {
    const b = await bench(roles('{"volume": "refuse"}'))
    const id = await b.fan()
    for (let n = 0; n < 2; n += 1) await b.service.noteRouteFailure('qwen/q')
    const turn = await b.ask(id, '@synthese')
    expect(turn?.steps?.filter(step => step.role === 'worker').map(step => [step.verdict, step.notes?.[0], step.eur])).toEqual([
      ['skipped', 'la route du modèle ne répond pas', undefined], ['skipped', 'la route du modèle ne répond pas', undefined],
    ])
    expect(b.engine.played().filter(model => model.includes('qwen/q'))).toEqual([])
    expect((await b.turns.unreachablePeers()).length).toBe(3)
  })

  it('the fallback is marked too: no call either, never a second fallback', async () => {
    const b = await bench(roles('{"volume": "repli"}'))
    const id = await b.fan()
    for (let n = 0; n < 2; n += 1) { await b.service.noteRouteFailure('qwen/q'); await b.service.noteRouteFailure('api/flash') }
    await b.ask(id, '@synthese')
    expect(b.engine.played()).toEqual([])
  })

  it('nothing declared: called all the same, as before', async () => {
    const b = await bench(roles('{}'))
    const id = await b.fan()
    for (let n = 0; n < 2; n += 1) await b.service.noteRouteFailure('qwen/q')
    await b.ask(id, '@synthese')
    expect(b.engine.played().slice(0, 2)).toEqual(['un:qwen/q', 'deux:qwen/q'])
  })

  it('a verifier with nowhere to go does not lose the author\'s draft: published, its notice says so', async () => {
    const b = await bench(roles('{"jugement": "refuse"}', '"verifier": "jugement"'))
    const [author, verifier] = [await b.agent('auteur'), await b.agent('verif')]
    const id = await b.channel([author, verifier])
    await b.call('POST', `/channels/${id}/coordination`, { mode: 'author-verifier', author, verifier })
    for (let n = 0; n < 2; n += 1) await b.service.noteRouteFailure('judge/j')
    await b.ask(id, '@auteur fais le point')
    const reply = ((await b.service.messages(id)) as readonly Message[]).find(message => message.author.kind === 'agent')
    expect(reply).toMatchObject({ text: 'réponse de auteur', notice: 'unverified-route-unreachable' })
  })
})

describe('the policy', () => {
  const read = (text: string) => parseModelRoles(text, {}, PRICES)
  it('refuses a rule on an unknown route, to itself, to an unknown one, or a chain', () => {
    const refused = (rules: string): string => {
      const result = read(roles(rules))
      return result.ok ? 'accepted' : result.reason
    }
    expect(refused('{"nulle": "repli"}')).toContain('route inconnue')
    expect(refused('{"volume": "volume"}')).toContain('une autre route')
    expect(refused('{"volume": "nulle"}')).toContain('une autre route')
    expect(refused('{"volume": "constructor"}')).toContain('une autre route')
    expect(refused('{"volume": "repli", "repli": "jugement"}')).toContain('un seul repli')
    expect(refused('[]')).toContain('objet')
    expect(refused('{"volume": "refuse", "jugement": "repli"}')).toBe('accepted')
  })

  it('never replaces an agent\'s own model, marked or not', () => {
    const result = read(roles('{"volume": "repli"}'))
    if (!result.ok) throw new Error(result.reason)
    expect(playedOn(result.policy, 'author', { provider: 'qwen', model: 'q' }, () => true)).toEqual({ provider: 'qwen', model: 'q' })
  })
})
