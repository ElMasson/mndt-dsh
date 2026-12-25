/**
 * An action nobody opened by name is refused by the host, where the call passes,
 * whatever starts the run (lot 1a of the outgoing actions, 25/12). Each run here
 * goes through the real schedulers and the real runners, on a fake engine whose
 * model asks for every tool of every connector, the unknown ones included,
 * whether or not it was offered them. What passes is compared with the exact
 * list; everything else must answer the one sentence an agent can repeat.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMndtApi } from '../src/api.ts'
import { runReserved, writeAutomations } from '../src/automations.ts'
import type { Automation } from '../src/automations.ts'
import { missionPolicy, readingTools } from '../src/briefing-task.ts'
import { MemoryStore, turnPrompt, WorkbenchService } from '../src/core/index.ts'
import type { Agent, Channel, Message, PriceGrid } from '../src/core/index.ts'
import { clearActor, publishActor, readActor } from '../src/machine-tools.ts'
import { closedConnectors, CONNECTOR_CLOSED, MACHINE_TOOLS, openTools } from '../src/open-tools.ts'
import { DshMissionRunner, DshTurnRunner } from '../src/runner.ts'
import { TaskScheduler } from '../src/task-runs.ts'
import { ACTION_CLOSED, channelPolicy, toolRefusal } from '../src/tool-policy.ts'
import type { ToolPolicy } from '../src/tool-policy.ts'
import { ToolsReadiness } from '../src/tools-ready.ts'
import { TurnScheduler } from '../src/turns.ts'
import { CONNECTOR_TOOLS } from './support/connectorTools.ts'
import { sitesFile } from './support/sites.ts'

const SENTENCE = 'Je ne peux pas faire cette action depuis mndt pour le moment.'
const deploy = join(import.meta.dirname, '..', 'deploy')
const catalog = JSON.parse(readFileSync(join(deploy, 'connectors', 'catalog.json'), 'utf8')) as Record<string, Record<string, unknown>>
const owner = 'duke@datanalysis.re'
const operator = 'jdoe@datanalysis.re'
const PRICES: PriceGrid = { 'route-a/*': { input: 1, output: 2 }, 'route-b/*': { input: 3, output: 4 } }

/** Mounted by hand before 25/12, without the list of its tools. */
const CRM = ['mcp__crm__search_records', 'mcp__crm__create_record', 'mcp__crm__delete_record']
const UNKNOWN = ['mcp__qonto__send_money', 'mcp__machine__machine_transfer', 'mcp__approvals__approve_everything', 'mcp__nowhere__send', 'mcp__qonto', 'bash', 'web_fetch', 'send_mail', '']
const named = (server: string, tools: readonly string[]): string[] => tools.map(tool => `mcp__${server}__${tool}`)
const reads = (server: string): string[] => named(server, CONNECTOR_TOOLS[server]!.reads)
const FACTS = 'mcp__workbench_facts__workbench_facts'
const EVERY_TOOL = [
  ...Object.entries(CONNECTOR_TOOLS).flatMap(([server, tools]) => named(server, [...tools.reads, ...tools.writes])),
  FACTS, ...CRM,
]

/** @returns a connectors folder as a tenant's: the whole catalog, the facts as mounted before 25/12, a hand-mounted CRM. */
function mounted(extra: Record<string, unknown> = {}): string {
  const folder = join(mkdtempSync(join(tmpdir(), 'outgoing-')), 'connectors')
  mkdirSync(folder)
  const descriptors: Record<string, unknown> = {
    ...Object.fromEntries(Object.entries(catalog).filter(([name]) => !name.startsWith('_'))),
    workbench_facts: { command: ['node', '/opt/mndt-tools/facts-mcp.mjs'] },
    crm: { command: ['npx', 'crm'] },
    ...extra,
  }
  for (const [server, body] of Object.entries(descriptors)) writeFileSync(join(folder, `${server}.json`), JSON.stringify({ serverName: server, ...body as object }))
  return folder
}

interface Session { readonly header: { readonly id: string; readonly parentSession?: string } }
interface FakeAgent { readonly session: Session; readonly ctx: { readonly tools: unknown } }

/**
 * A fake engine under the real runners: the child of each run asks for every tool
 * and reads what the guards answer; `answer` is what it says.
 * @returns the host context, and by run what passed, what was refused with which words, and what the model was offered.
 */
function engine(answer: (turnId: string) => Promise<string> | string = () => 'Réponse.') {
  const guards = new Set<(execution: { name: string; agent?: FakeAgent }) => string | undefined>()
  const created = new Set<(payload: { agent: FakeAgent }) => void>()
  const live = new Map<string, FakeAgent>()
  const runs = new Map<string, { passed: string[]; words: Set<string>; offered: readonly string[]; prompt: string }>()
  const agentOf = (id: string, parentSession?: string) => {
    const seen: { offered: readonly string[] } = { offered: [] }
    const agent: FakeAgent = {
      session: { header: { id, ...(parentSession === undefined ? {} : { parentSession }) } },
      ctx: {
        tools: {
          schemas: () => EVERY_TOOL.map(name => ({ name })),
          restrict: (filter: { allow?: readonly string[] }) => { seen.offered = filter.allow ?? []; return () => undefined },
          guard: () => () => undefined,
        },
      },
    }
    live.set(id, agent)
    for (const listener of created) listener({ agent })
    return { agent, seen }
  }
  const workflowEngine = {
    config: { provider: 'spawn' },
    start: ({ script, parent }: { script: string; parent: FakeAgent }) => {
      const id = parent.session.header.id
      const { agent, seen } = agentOf(`${id}-child`, id)
      const refusal = (name: string) => [...guards].map(guard => guard({ name, agent })).find(reason => reason !== undefined)
      const asked = [...EVERY_TOOL, ...UNKNOWN].map(name => ({ name, refused: refusal(name) }))
      runs.set(id, {
        passed: asked.filter(call => call.refused === undefined).map(call => call.name).sort(),
        words: new Set(asked.flatMap(call => (call.refused === undefined ? [] : [call.refused]))),
        offered: [...seen.offered].sort(),
        prompt: script,
      })
      return { id, result: Promise.resolve(answer(id)), dispose: async () => undefined }
    },
  }
  const services: Record<string, unknown> = {
    workflowEngine,
    subagents: { getProvider: () => ({}) },
    tools: {
      guard: (guard: (execution: { name: string }) => string | undefined) => {
        guards.add(guard)
        return () => { guards.delete(guard) }
      },
    },
  }
  const ctx = {
    on: (event: string, listener: never) => {
      if (event !== 'agent/created') return () => undefined
      created.add(listener)
      return () => { created.delete(listener) }
    },
    logger: { warn: () => undefined },
    get: (name: string) => services[name],
    agents: {
      get: (id: string) => live.get(id),
      create: async ({ sessionId }: { sessionId: string }) => ({ agent: agentOf(sessionId).agent, dispose: async () => undefined }),
    },
  } as unknown as Context
  return { ctx, runs }
}

const readiness = () => new ToolsReadiness(
  () => ({ schemas: () => EVERY_TOOL.map(name => ({ name })) }), () => () => undefined, () => undefined, 30,
)

/** @param run - what a run did. @param allowed - the exact tools it may call. Everything else is refused in the host's one sentence. */
function expectOnly(run: { passed: string[]; words: Set<string>; offered: readonly string[] } | undefined, allowed: readonly string[]) {
  expect(run?.passed).toEqual([...allowed].sort())
  expect(run?.offered).toEqual([...allowed].sort())
  expect([...(run?.words ?? [])]).toEqual([SENTENCE])
}

let dataDir = ''
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'outgoing-data-'))
  process.env.MNDT_MISSION_ACTOR_FILE = join(dataDir, 'actor.json')
  process.env.MNDT_ACTOR_HANDOVER_MS = '0'
})
afterEach(async () => {
  await clearActor()
  delete process.env.MNDT_MISSION_ACTOR_FILE
})

/** A space whose agents all hold the bank, the computer and the hand-mounted CRM, in a channel that allows them. */
async function space(answer?: (turnId: string, call: Call) => Promise<string> | string) {
  const folder = mounted()
  const service = new WorkbenchService({ store: new MemoryStore() })
  let call: Call = async () => ({ status: 0, body: {} })
  const { ctx, runs } = engine(answer === undefined ? undefined : id => answer(id, call))
  const turns = new TurnScheduler({
    service, engine: new DshTurnRunner(ctx, () => openTools(folder), readiness()), prices: PRICES, dataDir,
  })
  const api = createMndtApi({
    service, turns, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { tokens: { owner: { user: owner } } },
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
  })
  call = async (method, path, body, headers) => {
    const answered = await api({ method, path, authorization: 'Bearer owner', ...(headers === undefined ? {} : { headers }), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: answered.status, body: answered.body as Record<string, unknown> }
  }
  const connectors = ['crm', 'machine', 'qonto']
  const ids: string[] = []
  for (const [handle, provider] of [['alpha', 'route-a'], ['beta', 'route-b'], ['gamma', 'route-b'], ['delta', 'route-a']] as const) {
    ids.push((await service.createAgent({ handle, name: handle, provider, model: 'm', connectors, eurPerMonth: 5 }, owner)).id)
  }
  const channel = await service.createChannel({ title: 'Equipe', members: [owner], agents: ids, connectors }, owner)
  const ask = async (text: string) => {
    expect((await call('POST', `/channels/${channel.id}/messages`, { text })).status).toBe(201)
    await turns.settled()
  }
  return { call, channel, ids, runs, ask }
}
interface Answer { status: number; body: Record<string, unknown> }
type Call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Answer>

/** What an agent holding the bank, the computer and a connector without a list may call, asked by a person. */
const AGENT = [...reads('approvals'), ...reads('qonto'), ...named('machine', MACHINE_TOOLS)]

describe('every way a run starts: only the tools opened by name pass, at the call', () => {
  it('a turn: the bank reads, the computer reads; no click, no typing, no terminal, no desktop, nothing of a connector without a list', async () => {
    const s = await space()
    await s.ask('@alpha bonjour')
    expect(s.runs.size).toBe(1)
    const [run] = [...s.runs.values()]
    expectOnly(run, AGENT)
    // The turn is told, with the sentence to repeat, that this connector gives it nothing; it did not wait for it.
    expect(run?.prompt).toContain('Connecteurs sans aucun outil ouvert : crm')
    expect(run?.prompt).toContain(SENTENCE)
  })

  it('a help between agents: the peers have no tool, the asker reads their advices with its own list', async () => {
    const s = await space(async (id, call) => {
      if (/-hr\d$/.test(id)) return 'Je retiens l’avis A.\n{"retained": "A", "why": "il cite la facture", "verdict": "unblocked"}'
      if (/-h\d[ab]$/.test(id)) return 'Mon avis.'
      const helped = await call('POST', '/help', { task: 'Le point', tried: 'La facture 42', blocker: 'HT ou TTC ?', options: ['HT', 'TTC'], need: 'fact', peers }, { 'x-mndt-run': id, 'x-mndt-run-token': (await readActor())?.token ?? '' })
      expect(helped.status).toBe(201)
      return 'J’ai demandé deux avis.'
    })
    const peers = [s.ids[1], s.ids[2]]
    await s.ask('@alpha le point ?')
    const of = (pattern: RegExp) => [...s.runs].filter(([id]) => pattern.test(id)).map(([, run]) => run)
    expect(of(/-h1[ab]$/)).toHaveLength(2)
    for (const peer of of(/-h1[ab]$/)) expectOnly(peer, [])
    expect(of(/-hr1$/)).toHaveLength(1)
    expectOnly(of(/-hr1$/)[0], AGENT)
  })

  it('a council: no member, no chair has a tool', async () => {
    const s = await space((id) => {
      if (id.endsWith('-cf')) return '{"question": "HT ou TTC ?", "options": ["HT", "TTC"]}'
      return 'position\n{"choice": 1}'
    })
    expect((await s.call('POST', `/channels/${s.channel.id}/coordination`, { mode: 'council', members: s.ids.slice(0, 3) })).status).toBe(200)
    await s.ask('@alpha HT ou TTC ?')
    const council = [...s.runs].filter(([id]) => /-c[fpcs][a-d]?$/.test(id)).map(([, run]) => run)
    expect(council.length).toBeGreaterThanOrEqual(4)
    for (const run of council) expectOnly(run, [])
  })

  it('« en parallèle puis synthèse »: the workers read, without the cards', async () => {
    const s = await space()
    const set = await s.call('POST', `/channels/${s.channel.id}/coordination`, { mode: 'parallel-synthesis', workers: s.ids.slice(0, 2), synthesizer: s.ids[3] })
    expect(set.status).toBe(200)
    await s.ask('@delta le point du trimestre')
    const workers = [...s.runs].filter(([id]) => /-w\d$/.test(id)).map(([, run]) => run)
    expect(workers).toHaveLength(2)
    for (const run of workers) expectOnly(run, [...reads('qonto'), ...named('machine', MACHINE_TOOLS)])
    for (const run of s.runs.values()) expect([...run.words]).toEqual([SENTENCE])
  })

  it('a task in its requester\'s lane: its agent\'s connectors, never the computer though the agent holds it', async () => {
    const folder = mounted()
    let clock = new Date('2026-11-25T05:00:00.000Z')
    const service = new WorkbenchService({ store: new MemoryStore(), now: () => clock })
    const { ctx, runs } = engine()
    const tasks = new TaskScheduler({
      service, engine: new DshTurnRunner(ctx, () => openTools(folder), readiness()), prices: PRICES, dataDir, timeZone: 'Indian/Reunion', warn: () => undefined, now: () => clock,
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }] }) },
    })
    const agent = await service.createAgent({ handle: 'compta', name: 'Compta', provider: 'route-a', model: 'm', connectors: ['qonto', 'machine', 'crm'], eurPerMonth: 5 }, owner)
    const channel = await service.createChannel({ title: 'Finances', members: [operator], agents: [agent.id], connectors: [] }, owner)
    const card = await service.requestApproval({
      kind: 'propose_schedule', title: 'Tâche', requestedBy: operator, channelId: channel.id, requestedByAgent: { id: agent.id, handle: agent.handle },
      scheduleProposal: {
        title: 'Impayés', instructions: 'Fais le point.', cadence: { every: 'day', at: '08:00' }, agentId: agent.id,
        destination: { kind: 'lane', member: operator }, eurPerRun: 0.4,
      },
    })
    await service.approveScheduleProposal(card.id, owner)
    clock = new Date('2026-11-26T04:02:00.000Z')
    await tasks.tick()
    await tasks.settled()
    expect(runs.size).toBe(1)
    expectOnly([...runs.values()][0], [...reads('approvals'), ...reads('qonto')])
  })

  /** What a mission reads: the catalog's reading tools, the facts, the cards. */
  const MISSION = [...['approvals', 'office365', 'qonto', 'dolibarr', 'swing'].flatMap(reads), FACTS]

  it('a mission: the catalog\'s reading tools alone, never the computer nor a connector mounted by hand', async () => {
    const folder = mounted({ attio: { command: ['npx', 'attio'], allow: ['search-*', 'create-record'] } })
    const { ctx, runs } = engine()
    const service = new WorkbenchService({ store: new MemoryStore() })
    const mission = await service.createMission({ kind: 'custom', prompt: 'x', createdBy: owner })
    await new DshMissionRunner(ctx, { tools: () => missionPolicy(folder), readiness: readiness() }).run(mission)
    expectOnly(runs.get(mission.id), MISSION)
    expect(toolRefusal('mcp__attio__create-record', missionPolicy(folder))).toBe(SENTENCE)
    expect(toolRefusal('mcp__attio__search-records', missionPolicy(folder))).toBe(SENTENCE)
    // An agent of the team that holds it keeps what its list names.
    expect(toolRefusal('mcp__attio__create-record', channelPolicy(['attio'], openTools(folder)))).toBeUndefined()
  })

  it('an automation: the same list as a mission; a connector mounted without a list since is still closed', async () => {
    const folder = mounted()
    const { ctx, runs } = engine()
    const service = new WorkbenchService({ store: new MemoryStore() })
    const path = join(dataDir, 'automations.json')
    const item: Automation = { id: 'auto_x', name: 'Relances', kind: 'invoice-chase', prompt: 'x', at: '08:00', enabled: true, createdBy: owner }
    await writeAutomations(path, [item])
    const runner = new DshMissionRunner(ctx, { tools: () => missionPolicy(folder), readiness: readiness() })
    await runReserved(service, runner, path, item, owner, undefined, () => undefined)
    expect(runs.size).toBe(1)
    expectOnly([...runs.values()][0], MISSION)
  })
})

describe('the connectors, by their lists', () => {
  it('every tool the catalog\'s connectors expose: opened when it reads, refused when it does not, and none unaccounted for', () => {
    const open = openTools(mounted())
    const every = channelPolicy(Object.keys(CONNECTOR_TOOLS), open)
    for (const [server, tools] of Object.entries(CONNECTOR_TOOLS)) {
      for (const tool of tools.reads) expect(toolRefusal(`mcp__${server}__${tool}`, every), `${server} ${tool}`).toBeUndefined()
      for (const tool of tools.writes) expect(toolRefusal(`mcp__${server}__${tool}`, every), `${server} ${tool}`).toBe(ACTION_CLOSED)
    }
    expect(Object.keys(CONNECTOR_TOOLS).sort()).toEqual(Object.keys(catalog).filter(name => !name.startsWith('_')).sort())
    // Our own connectors: a tool added to one of them must be placed here, on one side or the other.
    for (const [server, file] of [['machine', 'machine-mcp.mjs'], ['approvals', 'connectors/approvals-mcp.mjs'], ['office365', 'connectors/office365-mcp.mjs']] as const) {
      const served = [...readFileSync(join(deploy, file), 'utf8').matchAll(/^ +name: '([a-z_]+)'/gm)].map(match => match[1])
      expect([...CONNECTOR_TOOLS[server]!.reads, ...CONNECTOR_TOOLS[server]!.writes].sort(), server).toEqual(served.sort())
    }
  })

  it('the catalog opens tools by their exact names: one a later version adds stays closed', () => {
    for (const [server, entry] of Object.entries(catalog)) {
      if (server.startsWith('_')) continue
      for (const list of ['allow', 'read', 'deny']) expect(((entry[list] ?? []) as string[]).filter(name => name.includes('*')), `${server} ${list}`).toEqual([])
    }
    const every = channelPolicy(['qonto', 'dolibarr', 'swing'], openTools(mounted()))
    for (const tool of ['mcp__qonto__get_new_thing', 'mcp__qonto__list_and_pay', 'mcp__dolibarr__search_and_replace', 'mcp__swing__get_and_close']) {
      expect(toolRefusal(tool, every), tool).toBe(ACTION_CLOSED)
    }
  })

  it('two files for one server open nothing, in either order, the first one readable or not', () => {
    const broken = '{"serverName": "crm2", "allow": ["read"]'
    const other = JSON.stringify({ serverName: 'crm2', allow: ['read', 'delete_record'] })
    // The server's own file does not read, and another file, read before or after, claims it.
    for (const claims of ['aaa', 'zzz']) {
      const folder = mounted()
      writeFileSync(join(folder, 'crm2.json'), broken)
      writeFileSync(join(folder, `${claims}.json`), other)
      const open = openTools(folder)
      expect([open.has('crm2'), open.has(claims)], claims).toEqual([false, false])
      expect(closedConnectors(folder)).toEqual(expect.arrayContaining(['crm2', claims]))
      // Both read: closed as well.
      writeFileSync(join(folder, 'crm2.json'), other)
      expect(openTools(folder).has('crm2'), claims).toBe(false)
    }
  })

  it('no list, an empty one, « * », a list that is not one, two descriptors for one server, a broken file: nothing is open', () => {
    const folder = mounted({ vide: { allow: [] }, joker: { allow: ['*'] }, nombre: { allow: [1] }, texte: { allow: 'list_*' }, deny: { allow: ['a_*'], deny: 'a_b' }, double: { serverName: 'jumeau', allow: ['x'] }, jumeau: { allow: ['x'] } })
    writeFileSync(join(folder, 'casse.json'), '{')
    const open = openTools(folder)
    for (const server of ['crm', 'vide', 'joker', 'nombre', 'texte', 'deny', 'jumeau', 'casse', 'absent']) {
      expect(open.has(server), server).toBe(false)
      expect(toolRefusal(`mcp__${server}__x`, channelPolicy([server], open)), server).toBe(ACTION_CLOSED)
    }
    expect(closedConnectors(folder)).toEqual(['casse', 'crm', 'deny', 'double', 'joker', 'jumeau', 'nombre', 'texte', 'vide'])
    // No folder at all: the cards alone, and the facts, whose lists are the host's.
    expect([...openTools('/nonexistent').keys()].sort()).toEqual(['approvals', 'workbench_facts'])
  })

  it('a descriptor of an earlier version (« machine_* »), or one that opens more: the host\'s own list holds', () => {
    const open = openTools(mounted({ machine: { allow: ['machine_*'] }, approvals: { allow: ['*', 'decide_approval'] } }))
    expect(open.get('machine')?.allow).toEqual(MACHINE_TOOLS)
    const policy: ToolPolicy = channelPolicy(['machine'], open)
    expect(toolRefusal('mcp__machine__machine_terminal_run', policy)).toBe(ACTION_CLOSED)
    expect(toolRefusal('mcp__approvals__decide_approval', policy)).toBe(ACTION_CLOSED)
    // The computer never reaches a mission, whatever its descriptor claims to read.
    expect(readingTools(mounted({ machine: { allow: ['machine_*'], read: ['machine_*'] } })).has('machine')).toBe(false)
  })

  it('mount-connector.sh refuses a connector without its list, says why, and writes nothing', () => {
    const home = mkdtempSync(join(tmpdir(), 'mount-'))
    for (const list of [[], ['--allow', ' , ']]) {
      const refused = spawnSync('bash', [join(deploy, 'mount-connector.sh'), 'attio', 'npx', 'attio', ...list, '--no-restart'], { env: { ...process.env, MNDT_HOME: home }, encoding: 'utf8' })
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('attio n\'est pas monte. Nommer les outils que les agents peuvent appeler : --allow')
      expect(() => readFileSync(join(home, 'connectors', 'attio.json'))).toThrow()
    }
  })

  it('a descriptor already there without a list is rendered behind the proxy, which opens nothing, and it is said', () => {
    const render = (body: object, server: string) => {
      const file = join(mkdtempSync(join(tmpdir(), 'render-')), 'd.json')
      writeFileSync(file, JSON.stringify(body))
      return execFileSync('python3', ['-I', '-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('r', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(m.script_for(json.load(open(sys.argv[2])), sys.argv[3])); print('NO_LIST=' + m.NO_LIST)`, join(deploy, 'connectors', 'render-connectors.py'), file, server], { encoding: 'utf8' })
    }
    const crm = render({ command: ['npx', 'crm'] }, 'crm')
    expect(crm).toContain("export MCP_PROXY_ALLOW=''; ")
    expect(crm).toMatch(/mcp-proxy\.mjs npx crm/)
    // One sentence for the admin, at the render as in the served row and the log.
    expect(crm).toContain(`NO_LIST=${CONNECTOR_CLOSED}`)
    // The host's facts server, mounted without a list before 25/12: its one tool.
    expect(render({ command: ['node', 'facts-mcp.mjs'] }, 'workbench_facts')).toContain('export MCP_PROXY_ALLOW=workbench_facts; ')
  })
})

describe('the computer: the API refuses what can act, whoever asks', () => {
  it('a click, a key, a text, a command, the desktop, an unknown or missing operation: 403, the sentence, the sidecar never asked', async () => {
    const asked: string[] = []
    const real = globalThis.fetch
    globalThis.fetch = (async (url: string) => { asked.push(url); return new Response('{"ok":true,"text":"page"}', { status: 200 }) }) as never
    try {
      const api = createMndtApi({
        service: new WorkbenchService({ store: new MemoryStore() }), runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
        identity: { tokens: { owner: { user: owner } } }, grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
        machines: { baseUrl: 'http://sidecar.test', token: 'tok', sitesFile: sitesFile('example.org') },
      })
      await publishActor(owner, 'turn-1')
      const token = (await readActor())?.token ?? ''
      const act = (body: unknown) => api({ method: 'POST', path: '/me/machine/act', authorization: 'Bearer owner', headers: { 'x-mndt-run-token': token }, body: JSON.stringify(body) })
      for (const body of [
        { kind: 'browser', op: 'click', selector: '#payer' }, { kind: 'browser', op: 'fill', selector: '#a', text: 'x' }, { kind: 'browser', op: 'press', key: 'Enter' },
        { kind: 'browser', op: 'upload' }, { kind: 'browser' }, { kind: 'browser', op: ['goto'] },
        { kind: 'terminal', command: 'ls' }, { kind: 'terminal', op: 'goto', command: 'ls' },
        { kind: 'desktop', op: 'open', url: 'https://example.org' }, { kind: 'desktop', op: 'screenshot' }, { kind: 'desktop', op: 'click', x: 1, y: 1 },
      ]) {
        expect(await act(body), JSON.stringify(body)).toMatchObject({ status: 403, body: { error: SENTENCE, code: 'machine-action-closed' } })
      }
      expect(asked).toEqual([])
      for (const op of ['goto', 'text', 'screenshot', 'stop']) expect((await act({ kind: 'browser', op, url: 'https://example.org' })).status, op).toBe(200)
      expect(asked).toHaveLength(4)
    } finally {
      globalThis.fetch = real
    }
  })
})

describe('what the agent says', () => {
  it('one sentence, the same in the host, the proxy and the prompt; it promises nothing', () => {
    expect(ACTION_CLOSED).toBe(SENTENCE)
    expect(readFileSync(join(deploy, 'connectors', 'mcp-proxy.mjs'), 'utf8')).toContain(`const ACTION_CLOSED = '${SENTENCE}'`)
    const agent = { id: 'a', handle: 'nav', name: 'Nav' } as unknown as Agent
    const channel = { id: 'c', name: 'equipe', kind: 'channel' } as unknown as Channel
    const asked = { id: 'm', channelId: 'c', author: { kind: 'human', email: owner }, text: 'clique', createdAt: '2026-12-25T08:00:00.000Z' } as unknown as Message
    const prompt = turnPrompt(agent, channel, [], asked, [agent])
    expect(prompt).toContain(`« ${SENTENCE} »`)
    expect(prompt).toContain('sans promettre de la faire plus tard')
  })
})
