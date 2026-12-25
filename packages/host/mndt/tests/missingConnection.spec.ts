/**
 * A turn and its actor's personal connections (contract of 04/12, §5), where the space
 * enforces them: the catalog servers its actor does not hold alive are left out of the
 * turn, the turn carries missingConnection, and the prompt says so. Not enforced: the
 * turn runs every server, as before.
 */
import { describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { PriceGrid, Turn } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { CONNECTIONS_UNVERIFIED_SENTENCE, TurnScheduler } from '../src/turns.ts'
import type { TurnEngine, TurnInput, TurnOutput } from '../src/turns.ts'

const owner = 'duke@datanalysis.re'
const lea = 'lea@datanalysis.re'
const PRICES: PriceGrid = { 'route-a/*': { input: 1, output: 2 } }

class Engine implements TurnEngine {
  readonly seen: TurnInput[] = []
  async run(input: TurnInput): Promise<TurnOutput> {
    this.seen.push(input)
    return { text: 'ok', tokens: { input: 10, output: 1 } }
  }
}

async function bench(connections?: { missing: (actor: string, servers: readonly string[]) => Promise<readonly string[]> }) {
  const service = new WorkbenchService({ store: new MemoryStore() })
  const engine = new Engine()
  const turns = new TurnScheduler({ service, engine, prices: PRICES, dataDir: '/data/mndt', ...(connections === undefined ? {} : { connections }) })
  const api = createMndtApi({
    service, turns, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { tokens: { owner: { user: owner }, lea: { user: lea } } },
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: lea, role: 'operator' }] }) },
  })
  const call = async (method: string, path: string, who: string, body?: unknown) => {
    const answer = await api({ method, path, authorization: `Bearer ${who}`, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return answer.body as Record<string, unknown>
  }
  const agent = ((await call('POST', '/agents', 'owner', { handle: 'compta', name: 'Compta', provider: 'route-a', model: 'm', eurPerMonth: 5, connectors: ['qonto', 'swing', 'brevo'] })).agent as { id: string }).id
  const channel = ((await call('POST', '/channels', 'owner', { name: 'finances', agents: [agent], members: [lea], connectors: ['qonto', 'swing', 'brevo'] })).channel as { id: string }).id
  const ask = async () => {
    const posted = await call('POST', `/channels/${channel}/messages`, 'lea', { text: '@compta le solde ?' })
    await turns.settled()
    const asked = (await service.messages(channel)).find(m => m.id === (posted.message as { id: string }).id)
    return asked?.turns?.[0] as Turn
  }
  return { engine, ask }
}

describe('a turn and its actor\'s personal connections', () => {
  it('enforced: the servers the actor lacks are left out, named on the turn and in the prompt', async () => {
    const asked: { actor: string; servers: readonly string[] }[] = []
    const b = await bench({ missing: async (actor, servers) => { asked.push({ actor, servers }); return servers.filter(s => s === 'brevo') } })
    const turn = await b.ask()
    expect(asked[0]?.actor).toBe(lea)
    expect(turn.missingConnection).toEqual(['brevo'])
    expect(b.engine.seen[0]?.servers).toEqual(['qonto', 'swing'])
    expect(b.engine.seen[0]?.prompt).toContain('Connexions personnelles manquantes')
    expect(b.engine.seen[0]?.prompt).toContain('propose_connection')
  })

  it('a vault that cannot be read: every catalog server is left out, the others kept; « not verified », never « missing »', async () => {
    const b = await bench({ missing: async () => { throw new Error('closed') } })
    const turn = await b.ask()
    expect(turn.missingConnection).toBeUndefined()
    expect(b.engine.seen[0]?.servers).toEqual(['swing'])
    expect(b.engine.seen[0]?.prompt).toContain(CONNECTIONS_UNVERIFIED_SENTENCE)
    expect(b.engine.seen[0]?.prompt).not.toContain('propose_connection')
  })

  it('not enforced: every server, no missingConnection, the prompt unchanged', async () => {
    const b = await bench()
    const turn = await b.ask()
    expect(turn.missingConnection).toBeUndefined()
    expect(b.engine.seen[0]?.servers).toEqual(['brevo', 'qonto', 'swing'])
    expect(b.engine.seen[0]?.prompt).not.toContain('Connexions personnelles')
  })
})
