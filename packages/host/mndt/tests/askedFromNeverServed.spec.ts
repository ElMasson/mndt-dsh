/**
 * The kept `askedFrom` of a personal card (the channel and message it was asked from,
 * 14th D) never leaves the host (review C of the 14th): every way a card is served
 * passes through withoutKept, here every route of the API that reads cards (the page
 * state, the lists, the queue, the search, the journal and its CSV, the events, the
 * channels' messages, a decision's answer), and the shell's remotes (gateway.ts),
 * checked on their source. The person whose lane holds the card reads `askedIn`
 * instead, where visibility.ts allows it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Channel, Message } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { WorkbenchGateway } from '../src/gateway.ts'
import type { MissionRunner } from '../src/api.ts'
import type { TurnScheduler } from '../src/turns.ts'

const owner = 'duke@datanalysis.re'
const admin = 'jadmin@datanalysis.re'
const operator = 'operateur@datanalysis.re'
const viewer = 'smarion@datanalysis.re'
const noMissions: MissionRunner = { run: async () => ({ title: 't', markdown: 'm', sources: [] }) }
const turns = { current: () => undefined, launch: () => undefined, stop: () => undefined } as unknown as TurnScheduler

describe('askedFrom is never served (review C of the 14th)', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('no route of the API that reads cards serves it, to anyone, before or after the decision', async () => {
    const service = new WorkbenchService({ store: new MemoryStore() })
    const api = createMndtApi({
      service, runner: noMissions, turns,
      identity: { tokens: { owner: { user: owner }, admin: { user: admin }, operator: { user: operator }, viewer: { user: viewer } } },
      grants: {
        grants: async () => ({
          ok: true,
          grants: [{ subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: operator, role: 'operator' }, { subject: viewer, role: 'viewer' }],
        }),
      },
    })
    const call = async (method: string, path: string, who: string, body?: unknown, query?: Record<string, string>) => {
      const answer = await api({
        method, path, authorization: `Bearer ${who}`,
        ...(query === undefined ? {} : { query }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: answer.status, body: answer.body as Record<string, unknown> }
    }
    const team = ((await call('POST', '/channels', 'owner', { name: 'finances', members: [admin, operator, viewer] })).body.channel as Channel)
    const asked = ((await call('POST', `/channels/${team.id}/messages`, 'operator', { text: 'retiens que je préfère les relances le lundi' })).body.message as Message)
    expect(asked?.id).toBeDefined()
    const lane = await service.laneOf(operator)
    // A personal card filed in the operator's lane, asked from the team channel: as api.ts writes it.
    const card = await service.requestApproval({
      kind: 'propose_memory', title: 'Mémoire : relances le lundi', payload: {}, requestedBy: operator,
      channelId: lane.id, askedFrom: { channelId: team.id, messageId: asked.id },
    } as Parameters<WorkbenchService['requestApproval']>[0])
    expect((await service.snapshot()).approvals.find(item => item.id === card.id)).toHaveProperty('askedFrom')

    const reads: (readonly [string, string, Record<string, string>?])[] = [
      ['/state', ''], ['/approvals', '', { state: 'all' }], ['/approvals', '', { state: 'pending' }], ['/approvals', '', { mine: '1' }],
      ['/search', '', { q: 'relances' }], ['/events', ''], ['/journal', ''], ['/journal', '', { format: 'csv' }], ['/metrics', ''],
      ['/channels', ''], [`/channels/${team.id}/messages`, ''], [`/channels/${lane.id}/messages`, ''],
    ]
    const served: string[] = []
    const crawl = async (): Promise<void> => {
      for (const who of ['owner', 'admin', 'operator', 'viewer']) {
        for (const [path, , query] of reads) {
          const answer = await call('GET', path, who, undefined, query)
          served.push(`${who} ${path} ${answer.status} ${JSON.stringify(answer.body)}`)
        }
      }
    }
    await crawl()
    // The operator does read the card, and where it was asked (askedIn): the crawl reaches it.
    expect(served.some(line => line.startsWith('operator /approvals') && line.includes(card.id) && line.includes('askedIn'))).toBe(true)
    // A decision's answer, then everything again.
    served.push(JSON.stringify((await call('POST', `/approvals/${card.id}/decide`, 'operator', { decision: 'rejected', reason: 'non' })).body))
    await crawl()
    for (const line of served) expect(line, line.slice(0, 120)).not.toContain('askedFrom')
  })

  it('the shell\'s remotes (gateway.ts state and decide), called for real, serve no askedFrom', async () => {
    const service = new WorkbenchService({ store: new MemoryStore() })
    const card = await service.requestApproval({
      kind: 'propose_memory', title: 'Mémoire : relances le lundi', payload: {}, requestedBy: owner,
      channelId: 'ch_lane', askedFrom: { channelId: 'ch_team', messageId: 'msg_1' },
    } as Parameters<WorkbenchService['requestApproval']>[0])
    // Where these remotes answer at all: a host declared solo (the owner's workstation).
    vi.stubEnv('DSH_MNDT_SOLO_WORKSTATION', '1')
    // The gateway as its constructor leaves it for these two remotes: its service, its identity,
    // its roles, no proxy header (the shell of the owner, not a team page).
    const gateway = Object.assign(Object.create(WorkbenchGateway.prototype) as object, {
      service,
      identity: owner,
      proxyUserHeader: undefined,
      rolesFrom: 'local',
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
    }) as unknown as WorkbenchGateway
    const page = JSON.parse(await gateway.state()) as { ok: boolean; page: { approvals: { id: string }[] } }
    expect(page, JSON.stringify(page)).toMatchObject({ ok: true })
    expect(page.page.approvals.map(item => item.id)).toEqual([card.id])
    const decided = JSON.parse(await gateway.decide(card.id, 'rejected', 'non')) as { ok: boolean; value: { id: string; state: string } }
    expect(decided).toMatchObject({ ok: true, value: { id: card.id, state: 'rejected' } })
    for (const answer of [page, decided]) expect(JSON.stringify(answer)).not.toContain('askedFrom')
    // The stored card keeps it: what is served is what left out.
    expect((await service.snapshot()).approvals.find(item => item.id === card.id)).toHaveProperty('askedFrom')
  })

  it('outside the store, its type and its filing, only visibility.ts names it', () => {
    const src = join(import.meta.dirname, '..', 'src')
    const files = ['api.ts', 'gateway.ts', 'turns.ts', 'runner.ts', 'search.ts', 'visibility.ts', 'core/service.ts', 'core/types.ts', 'core/conversation.ts']
    const naming = files.filter(file => readFileSync(join(src, file), 'utf8').includes('askedFrom'))
    expect(naming).toEqual(['api.ts', 'visibility.ts', 'core/service.ts', 'core/types.ts'])
    // In api.ts: where it is filed, never in an answer of its own.
    const api = readFileSync(join(src, 'api.ts'), 'utf8').split('\n').filter(line => line.includes('askedFrom') && !/^\s*\/\//.test(line))
    const filing = /const askedFrom =|askedFrom !== undefined|askedFrom === undefined \? \{\} : \{ askedFrom \}/
    expect(api.every(line => filing.test(line))).toBe(true)
  })
})
