/**
 * The briefing as a task of @briefing: passed once from the automation, neither
 * doubled, nor skipped, nor run twice on the day of the passage; it reads the
 * mounted connectors by their reading tools only, whatever else they can do.
 */
import type { OpenTools } from '../src/tool-policy.ts'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultAutomations, dueAutomations, readAutomations, reserveRun, writeAutomations } from '../src/automations.ts'
import type { Automation } from '../src/automations.ts'
import { BRIEFING_CONNECTORS, cadenceOf, handledSlot, migrateBriefing, readingTools } from '../src/briefing-task.ts'
import { MemoryStore, SPACE_PREAMBLE, WorkbenchService } from '../src/core/index.ts'
import type { PriceGrid, Schedule } from '../src/core/index.ts'
import { parseModelRoles } from '../src/model-roles.ts'
import { createMndtApi } from '../src/api.ts'
import { hideOutsidePolicy, readingPolicy, toolRefusal } from '../src/tool-policy.ts'
import { TaskScheduler } from '../src/task-runs.ts'
import type { TurnEngine, TurnInput, TurnOutput } from '../src/turns.ts'

/** What the connectors of these tests open: more than what reads, on purpose. */
const OPEN: OpenTools = new Map([
  ['approvals', { allow: ['request_approval'], deny: [] }],
  ['crm', { allow: ['list_*', 'get_contact', 'update_contact'], deny: [] }],
  ['workbench_facts', { allow: ['workbench_facts'], deny: [] }],
])

const ZONE = 'Indian/Reunion'
const owner = 'duke@datanalysis.re'
const PRICES: PriceGrid = { 'scaleway-genapi/glm-5.3': { input: 1, output: 2 }, 'vllm-qwen/*': { input: 0, output: 0 } }
/** A time at La Réunion (UTC+4) on a day of December 2026; the 1st is a Tuesday. */
const reunion = (day: number, hour: number, minute: number): Date => new Date(Date.UTC(2026, 11, day, hour - 4, minute))
const AUTOMATION: Automation = {
  id: 'auto_briefing', name: 'Briefing du matin', kind: 'briefing', prompt: 'p', at: '07:30', enabled: true, enabledBy: owner, createdBy: 'scheduler',
}

/** @param item - the automation before. @returns the space, its registry, its scheduler, its clock. */
async function bench(item: Automation = AUTOMATION, mounted: Readonly<Record<string, readonly string[]>> = { office365: ['mail_*'] }) {
  let clock = reunion(1, 6, 0)
  const path = join(mkdtempSync(join(tmpdir(), 'briefing-')), 'automations.json')
  await writeAutomations(path, [item, ...defaultAutomations().filter(other => other.id !== 'auto_briefing')])
  const service = new WorkbenchService({ store: new MemoryStore(), now: () => clock })
  const runs: TurnInput[] = []
  const engine: TurnEngine = {
    run: async (input): Promise<TurnOutput> => {
      runs.push(input)
      return { text: 'Le briefing.', tokens: { input: 1000, output: 100 } }
    },
  }
  const policy = '{"routes": {"volume": "vllm-qwen/q", "jugement": "scaleway-genapi/glm-5.3"}, "roles": {"scheduled": "volume", "briefing": "jugement"}, "missionEurMax": 1}'
  const tasks = new TaskScheduler({
    service, engine, prices: PRICES, dataDir: '/tmp/mndt-briefing', timeZone: ZONE, warn: () => undefined, now: () => clock,
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
    modelRoles: async () => parseModelRoles(policy, {}, PRICES),
    readingTools: () => new Map(Object.entries(mounted)),
  })
  const migrate = (owners: readonly string[] = [owner]) =>
    migrateBriefing(service, path, undefined, { owners: new Set(owners), timeZone: ZONE, now: clock })
  const briefing = async (): Promise<readonly Schedule[]> => ((await service.snapshot()).schedules ?? []).filter(task => task.kind === 'briefing')
  const ids = async () => (await readAutomations(path)).map(candidate => candidate.id)
  // As the gateway's pass: the passage first, then what is due, then the tasks.
  const pass = async (at: Date) => {
    clock = at
    await migrate()
    const started: string[] = []
    for (const due of dueAutomations(await readAutomations(path), at, ZONE)) {
      if ((await reserveRun(path, due.id, at, ZONE)) !== undefined) started.push(due.id)
    }
    await tasks.tick()
    await tasks.settled()
    return started
  }
  return { path, service, runs, tasks, migrate, briefing, ids, pass, at: (date: Date) => { clock = date } }
}

describe('from auto_briefing to a task of @briefing', () => {
  it('as it was: daily at its hour, active, asked by the owner who enabled it, in their lane; the automation leaves the list, the others stay', async () => {
    const b = await bench()
    expect(await b.migrate()).toContain('auto_briefing is now the task')
    const [task] = await b.briefing()
    expect(task).toMatchObject({
      title: 'Briefing du matin', state: 'active', cadence: { every: 'day', at: '07:30' }, eurPerRun: 0.5, requestedBy: owner,
      destination: { kind: 'lane', member: owner },
    })
    expect(await b.ids()).toEqual(['auto_approvals', 'auto_mandates'])
    const agent = (await b.service.listAgents()).find(candidate => candidate.handle === 'briefing')
    expect(agent).toMatchObject({ id: task?.agentId, eurPerMonth: 5, model: 'glm-5.3' })
    expect((await b.service.channelsOf(owner)).find(channel => channel.kind === 'solo')?.agents).toContain(agent?.id)
  })

  it('once: neither a second call, nor a deleted task, nor a stop between the two writes makes another', async () => {
    const b = await bench()
    await b.migrate()
    expect(await b.migrate()).toBeUndefined()
    // A stop after the task and before the registry: finished, nothing doubled.
    await writeAutomations(b.path, [AUTOMATION, ...(await readAutomations(b.path))])
    expect(await b.migrate()).toContain('already made')
    // Deleted by the state itself (an earlier version, by hand): still never made again.
    const state = await b.service.snapshot()
    ;(state.schedules as Schedule[] | undefined)?.splice(0, 1,
      { ...(state.schedules?.[0] as Schedule), deletedAt: new Date().toISOString() })
    await writeAutomations(b.path, [AUTOMATION])
    await b.migrate()
    expect(await b.briefing()).toHaveLength(1)
    expect(await b.ids()).toEqual([])
  })

  it('off, or enabled by no owner: a paused task; its days kept; a test clock left alone; no readable owner, nothing', async () => {
    const off = await bench({ ...AUTOMATION, enabled: false })
    await off.migrate()
    expect((await off.briefing())[0]).toMatchObject({ state: 'paused', pausedBecause: 'owner' })
    const stranger = await bench({ ...AUTOMATION, enabledBy: 'ancien@datanalysis.re' })
    await stranger.migrate()
    expect((await stranger.briefing())[0]).toMatchObject({ state: 'paused', requestedBy: owner })
    const days = await bench({ ...AUTOMATION, days: [0, 1, 5] })
    await days.migrate()
    expect((await days.briefing())[0]?.cadence).toEqual({ every: 'week', days: [1, 5, 7], at: '07:30' })
    const test = await bench({ ...AUTOMATION, everyMinutes: 5 })
    expect(await test.migrate()).toBeUndefined()
    expect(await test.ids()).toContain('auto_briefing')
    const none = await bench()
    expect(await none.migrate([])).toBeUndefined()
    expect(await none.ids()).toContain('auto_briefing')
  })

  it('a retired @briefing keeps its handle: the automation stays, said', async () => {
    const b = await bench()
    const old = await b.service.createAgent({ handle: 'briefing', name: 'Vieux', provider: 'scaleway-genapi', model: 'glm-5.3' }, owner)
    await b.service.retireAgent(old.id, owner)
    expect(await b.migrate()).toContain('was retired')
    expect(await b.ids()).toContain('auto_briefing')
    expect(await b.briefing()).toEqual([])
  })

  it('a new installation: Monday to Friday, paused until its owner resumes it', async () => {
    const shipped = defaultAutomations().find(item => item.id === 'auto_briefing') as Automation
    const b = await bench(shipped)
    await b.migrate()
    expect((await b.briefing())[0]).toMatchObject({ state: 'paused', cadence: { every: 'week', days: [1, 2, 3, 4, 5], at: '07:30' } })
  })
})

describe('the day of the passage', { timeout: 60_000 }, () => {
  /** Every half minute of a morning. @returns what started, per pass. */
  const morning = async (b: Awaited<ReturnType<typeof bench>>, day: number, from: [number, number], to: [number, number]) => {
    for (let minute = (from[0] * 60) + from[1]; minute <= (to[0] * 60) + to[1]; minute += 1) {
      expect(await b.pass(reunion(day, Math.floor(minute / 60), minute % 60))).not.toContain('auto_briefing')
    }
  }

  it('installed before the hour: one briefing that day, one the next', async () => {
    const b = await bench()
    await morning(b, 1, [7, 28], [7, 50])
    expect(b.runs).toHaveLength(1)
    await morning(b, 2, [7, 28], [7, 50])
    expect(b.runs).toHaveLength(2)
    expect((await b.briefing())[0]?.missed ?? 0).toBe(0)
  })

  it('installed after today\'s already ran: none that day, one the next', async () => {
    const b = await bench({ ...AUTOMATION, lastFiredDate: '2026-12-01' })
    await morning(b, 1, [7, 31], [7, 50])
    expect(b.runs).toHaveLength(0)
    await morning(b, 2, [7, 28], [7, 40])
    expect(b.runs).toHaveLength(1)
    expect((await b.briefing())[0]?.missed ?? 0).toBe(0)
  })

  it('installed within the window, today\'s not started: it runs, once', async () => {
    const b = await bench()
    await morning(b, 1, [7, 38], [7, 50])
    expect(b.runs).toHaveLength(1)
  })

  it('installed long after the hour, today\'s not started: missed and counted, never run late; one the next day', async () => {
    const b = await bench()
    await morning(b, 1, [12, 0], [12, 4])
    expect(b.runs).toHaveLength(0)
    expect((await b.briefing())[0]?.missed).toBe(1)
    await morning(b, 2, [7, 28], [7, 40])
    expect(b.runs).toHaveLength(1)
  })

  it('the last handled slot, at the seconds\' and the midnight\'s edges', () => {
    const at = (date: Date, lastFiredDate?: string) => handledSlot({ at: '07:30', ...(lastFiredDate === undefined ? {} : { lastFiredDate }) }, date, ZONE)
    expect(at(new Date(reunion(1, 7, 30).getTime() + 59_000), '2026-12-01')).toBe(reunion(1, 7, 30).toISOString())
    expect(at(reunion(1, 0, 0))).toBe(reunion(1, 7, 29).toISOString())
    expect(at(reunion(1, 23, 59), '2026-12-01')).toBe(reunion(1, 7, 30).toISOString())
    expect(cadenceOf({ at: '07:30', everyMinutes: 5 })).toBeUndefined()
  })
})

describe('what it reads, and how it is played', () => {
  it('its agent\'s mounted connectors by their reading tools, on the briefing\'s route, as its requester; without the facts, told so', async () => {
    const b = await bench(AUTOMATION, { office365: ['mail_*'], attio: ['list_*'], qonto: ['get_*'] })
    await b.pass(reunion(1, 7, 31))
    const [run] = b.runs
    expect(`${run?.agent.provider}/${run?.agent.model}`).toBe('scaleway-genapi/glm-5.3')
    expect([run?.actor, run?.budget?.eur, run?.servers]).toEqual([owner, 0.5, ['office365', 'qonto']])
    expect([...(run?.read ?? [])]).toEqual([['office365', ['mail_*']], ['qonto', ['get_*']]])
    expect(run?.prompt).toContain('workbench_facts (non monté sur cet espace)')
    const message = (await b.service.snapshot()).messages?.find(candidate => candidate.mission?.kind === 'scheduled')
    expect(message?.mission).toMatchObject({ title: 'Briefing du matin', toolsUnavailable: ['workbench_facts'], model: 'scaleway-genapi/glm-5.3' })
    const facts = await bench(AUTOMATION, { workbench_facts: ['workbench_facts'] })
    await facts.pass(reunion(1, 7, 31))
    expect(facts.runs[0]?.servers).toEqual(['workbench_facts'])
    expect(facts.runs[0]?.prompt).not.toContain('non monté')
  })

  it('by the tools, not the name: a connector that also writes brings its reading tools alone; one that declares none brings nothing', () => {
    const policy = readingPolicy(new Map([['crm', ['list_*', 'get_contact']]]), OPEN)
    const open = (name: string) => toolRefusal(name, policy) === undefined
    expect(['mcp__crm__list_deals', 'mcp__crm__get_contact', 'mcp__approvals__request_approval'].every(open)).toBe(true)
    expect(['mcp__crm__get_contact_and_delete', 'mcp__crm__update_contact', 'mcp__crm__delete_deal', 'mcp__mail__list_all', 'mcp__machine__machine_terminal_run', 'bash'].filter(open)).toEqual([])
  })

  it('the model never sees a tool that writes: the list sent to the engine is cut by the same rule as the call', () => {
    const schemas = ['mcp__crm__list_deals', 'mcp__crm__update_contact', 'mcp__crm__delete_deal', 'mcp__mail__send_mail', 'mcp__approvals__request_approval',
      'mcp__workbench_facts__workbench_facts', 'mcp__machine__machine_terminal_run', 'bash', 'read_file'].map(name => ({ name }))
    let allowed: readonly string[] | undefined
    const tools = {
      schemas: () => schemas,
      restrict: (filter: { allow?: readonly string[] }) => { allowed = filter.allow; return () => undefined },
      guard: () => () => undefined,
    }
    hideOutsidePolicy(tools, readingPolicy(new Map([['crm', ['list_*']], ['workbench_facts', ['workbench_facts']]]), OPEN), {})
    expect(allowed).toEqual(['mcp__crm__list_deals', 'mcp__approvals__request_approval', 'mcp__workbench_facts__workbench_facts'])
  })

  it('the descriptors\' reading lists: the catalog\'s alone, never the machine; a broken or absent one brings nothing', () => {
    const folder = join(mkdtempSync(join(tmpdir(), 'desc-')), 'connectors')
    expect(readingTools(folder).size).toBe(0)
    mkdirSync(folder)
    const put = (name: string, body: unknown) => { writeFileSync(join(folder, `${name}.json`), typeof body === 'string' ? body : JSON.stringify(body)) }
    put('qonto', { read: ['list_*'], allow: ['*'] })
    put('attio', { allow: ['list-*'] })
    put('machine', { read: ['machine_*'] })
    put('cassé', { read: ['x'] })
    put('brisk', '{')
    put('joker', { read: ['.*', 'a|b'] })
    put('workbench_facts', { command: ['node'] })
    expect([...readingTools(folder)].sort()).toEqual([['qonto', ['list_*']], ['workbench_facts', ['workbench_facts']]])
  })

  it('the catalog: what @briefing reads is every connector that declares reading tools, all of them let through by its own list', () => {
    const catalog = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'deploy', 'connectors', 'catalog.json'), 'utf8')) as Record<string, { allow?: string[]; deny?: string[]; read?: string[] }>
    const readers = Object.entries(catalog).filter(([, entry]) => Array.isArray(entry.read))
    expect(readers.map(([name]) => name).sort()).toEqual([...BRIEFING_CONNECTORS])
    for (const [, entry] of readers) for (const pattern of entry.read ?? []) expect(entry.allow).toContain(pattern)
  })

  it('the space\'s briefing is paused, never deleted: can.delete false, DELETE refused 409 briefing-is-kept; another task is deleted as before', async () => {
    const b = await bench()
    await b.migrate()
    const [task] = await b.briefing()
    const api = createMndtApi({
      service: b.service, tasks: b.tasks, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: { tokens: { owner: { user: owner } } }, grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
    })
    const call = (method: string, path: string) => api({ method, path, authorization: 'Bearer owner', body: '{}' })
    const listed = (await call('GET', '/schedules')).body as { schedules: { id: string; can: Record<string, boolean> }[] }
    expect(listed.schedules.find(item => item.id === task?.id)?.can).toMatchObject({ delete: false, pause: true })
    expect(await call('DELETE', `/schedules/${task?.id ?? ''}`)).toMatchObject({ status: 409, body: { code: 'briefing-is-kept' } })
    expect((await b.briefing())[0]).not.toHaveProperty('deletedAt')
    expect((await call('POST', `/schedules/${task?.id ?? ''}/pause`)).status).toBe(200)
    await expect(b.service.changeSchedule(task?.id ?? '', 'delete', owner)).rejects.toThrow('se suspend')
  })

  it('retiring @briefing pauses its tasks in the same write, every one of them, not waiting for a slot', async () => {
    const b = await bench()
    await b.migrate()
    const [briefing] = await b.briefing()
    const agentId = briefing?.agentId ?? ''
    const channel = await b.service.createChannel({ title: 'C', members: [], agents: [agentId] }, owner)
    const card = await b.service.requestApproval({
      kind: 'propose_schedule', title: 't', requestedBy: owner, channelId: channel.id, requestedByAgent: { id: agentId, handle: 'briefing' },
      scheduleProposal: { title: 'Autre', instructions: 'i', cadence: { every: 'day', at: '09:00' }, agentId, destination: { kind: 'channel', channelId: channel.id }, eurPerRun: 0.4 },
    })
    const other = (await b.service.approveScheduleProposal(card.id, owner)).schedule
    await b.service.changeSchedule(briefing?.id ?? '', 'resume', owner)
    await b.service.retireAgent(agentId, owner)
    const after = (await b.service.snapshot()).schedules ?? []
    expect([briefing?.id, other.id].map(id => after.find(task => task.id === id))).toMatchObject([
      { state: 'paused', pausedBecause: 'agent-retired' }, { state: 'paused', pausedBecause: 'agent-retired' },
    ])
    expect((await b.service.snapshot()).events.filter(event => event.action === 'schedule.paused' && event.detail === 'agent-retired')).toHaveLength(2)
  })

  it('a card never makes a briefing: kind is the host\'s', async () => {
    const b = await bench()
    const agent = await b.service.createAgent({ handle: 'x', name: 'X', provider: 'p', model: 'm' }, owner).catch(() => undefined)
      ?? await b.service.createAgent({ handle: 'xx', name: 'X', provider: 'p', model: 'm' }, owner)
    const channel = await b.service.createChannel({ title: 'C', members: [], agents: [agent.id] }, owner)
    const card = await b.service.requestApproval({
      kind: 'propose_schedule', title: 't', requestedBy: owner, channelId: channel.id, requestedByAgent: { id: agent.id, handle: agent.handle },
      scheduleProposal: { title: 't', instructions: 'i', cadence: { every: 'day', at: '08:00' }, agentId: agent.id, destination: { kind: 'channel', channelId: channel.id }, eurPerRun: 0.4, kind: 'briefing' } as never,
    })
    expect((await b.service.approveScheduleProposal(card.id, owner)).schedule).not.toHaveProperty('kind')
  })

  it('every agent\'s preamble: no machinery, a refusal said in its own words, no em dash; and writes none itself', () => {
    expect(SPACE_PREAMBLE).toMatch(/sandbox.*reformule/s)
    expect(SPACE_PREAMBLE).toContain('tiret cadratin')
    expect(SPACE_PREAMBLE).not.toContain('—')
  })
})
