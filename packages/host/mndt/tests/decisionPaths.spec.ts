/**
 * Every path that decides a card goes through the one check (members/decide-check.ts): read
 * from the sources, so a new path that calls the service's decision without it fails here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { WorkbenchGateway } from '../src/gateway.ts'

const SRC = join(import.meta.dirname, '..', 'src')
/** The service's methods that decide a card. */
const DECIDING = /\.(decideApproval|approveAgentProposal|approveScheduleProposal|approveContextProposal)\(/g

/** @returns every .ts file under the folder. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : []
  })
}

/**
 * The regions where a decision is allowed, each from its start to its end marker; the check
 * must be called in the region before the first decision.
 */
const REGIONS: readonly { readonly file: string; readonly start: string; readonly end: string }[] = [
  { file: 'api.ts', start: '/^\\/approvals\\/[^/]+\\/decide$/.test(path)', end: '\n      if (request.method === \'POST\' && ' },
  { file: 'gateway.ts', start: 'async decide(', end: '\n  @Remote(' },
]

describe('every decision of a card goes through the one check', () => {
  it('no path outside the named regions calls the service\'s decision, and each region checks before it decides', () => {
    const outside: string[] = []
    for (const path of sources(SRC)) {
      const file = relative(SRC, path).replaceAll('\\', '/')
      // The service itself (a departure closing the cards that engaged its person alone: the host's, not a person's decision).
      if (file === 'core/service.ts') continue
      const text = readFileSync(path, 'utf8')
      const regions = REGIONS.filter(region => region.file === file).map((region) => {
        const from = text.indexOf(region.start)
        expect(from, `${file}: ${region.start}`).toBeGreaterThan(-1)
        const to = text.indexOf(region.end, from + region.start.length)
        return { from, to: to === -1 ? text.length : to }
      })
      for (const match of text.matchAll(DECIDING)) {
        const at = match.index
        const region = regions.find(candidate => candidate.from <= at && at < candidate.to)
        if (region === undefined) {
          outside.push(`${file}:${text.slice(0, at).split('\n').length} ${match[1] ?? ''}`)
          continue
        }
        const before = text.slice(region.from, at)
        expect(before.includes('checkDecision('), `${file}:${text.slice(0, at).split('\n').length} decides before checkDecision`).toBe(true)
      }
    }
    expect(outside).toEqual([])
  })
})

describe('the shell\'s decide applies the same check', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('a connection card is never approved from the shell; a memory card is not approved without a base', async () => {
    const owner = 'owner@datanalysis.re'
    const service = new WorkbenchService({ store: new MemoryStore() })
    const connection = await service.requestApproval({
      kind: 'propose_connection', title: 'Connecter Qonto', payload: {}, requestedBy: owner, channelId: 'ch_lane',
      connectionProposal: { connector: 'qonto', action: 'connect' },
    } as Parameters<WorkbenchService['requestApproval']>[0])
    const note = await service.requestApproval({
      kind: 'propose_memory', title: 'Mémoire', payload: {}, requestedBy: owner, channelId: 'ch_lane',
      memoryProposal: { kind: 'fact', text: 'x', scope: { kind: 'person', id: owner } },
    } as Parameters<WorkbenchService['requestApproval']>[0])
    vi.stubEnv('DSH_MNDT_SOLO_WORKSTATION', '1')
    const gateway = Object.assign(Object.create(WorkbenchGateway.prototype) as object, {
      service,
      identity: owner,
      proxyUserHeader: undefined,
      rolesFrom: 'local',
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
    }) as unknown as WorkbenchGateway
    expect(JSON.parse(await gateway.decide(connection.id, 'approved'))).toMatchObject({ ok: false, code: 'not-allowed' })
    expect(JSON.parse(await gateway.decide(note.id, 'approved'))).toMatchObject({ ok: false, code: 'memory-unavailable' })
    const states = (await service.snapshot()).approvals.map(card => card.state)
    expect(states).toEqual(['pending', 'pending'])
    // Its requester's « Pas maintenant » passes, as on the screen.
    expect(JSON.parse(await gateway.decide(connection.id, 'rejected'))).toMatchObject({ ok: true })
  })
})
