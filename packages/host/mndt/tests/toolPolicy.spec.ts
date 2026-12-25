import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DshMissionRunner, DshTurnRunner, MissionsRunning, NO_FACTS_NOTE } from '../src/runner.ts'
import { REQUIRED_TOOLS, ToolsReadiness } from '../src/tools-ready.ts'
import { clearOperatorWarning } from '../src/operator-log.ts'
import { soloWorkstation } from '../src/gateway.ts'
import {
  ALLOWED_TOOLS, ALWAYS_SERVERS, TEAM_MISSION_POLICY, channelPolicy, hideOutsidePolicy, isServerName, mcpServerOf,
  noCardsPolicy, scopeToolPolicy, toolRefusal,
} from '../src/tool-policy.ts'
import type { LineageAgentLike, ScopedToolsLike } from '../src/tool-policy.ts'
import type { Mission } from '../src/core/index.ts'
import { MissionStopped, usedWhenStopped } from '../src/core/index.ts'
import { RouteUnreachable, TurnBudgetReached, TurnStopped } from '../src/turns.ts'
import type { TurnInput } from '../src/turns.ts'
import { parseModelRoles } from '../src/model-roles.ts'
import { actorFilePath, clearActor, publishActor, readActor, runOfToken } from '../src/machine-tools.ts'

/** The engine's default composition, as a turn's agent would inherit it, plus MCP servers. */
const ENGINE_DEFAULTS = [
  'bash', 'terminal', 'read_file', 'write_file', 'edit_file', 'list_directory', 'grep', 'glob',
  'web_fetch', 'web_search', 'subagent', 'send_message', 'interrupt_agent', 'workflow', 'run_code',
  'working_directory', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
]
const MCP = ['mcp__qonto__list_transactions', 'mcp__approvals__request_approval', 'mcp__dolibarr__get_invoices', 'mcp__office365__list_mail']

type Guard = (execution: { readonly name: string }) => string | undefined
type FakeTools = ScopedToolsLike & { allow: readonly string[] | undefined; deny: readonly string[] | undefined; guards: Guard[] }

/** @param names - the tools the agent sees. @returns a face recording the restriction and the guards. */
function fakeTools(names: readonly string[]): FakeTools {
  const face = {
    guards: [] as Guard[],
    allow: undefined as readonly string[] | undefined,
    deny: undefined as readonly string[] | undefined,
    schemas: () => names.map(name => ({ name })),
    restrict(filter: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }) {
      face.allow = filter.allow
      face.deny = filter.deny
      return () => undefined
    },
    guard(guard: Guard) {
      face.guards.push(guard)
      return () => undefined
    },
  }
  return face
}

// The runs here follow each other at once: no hand-over wait between them (machine-tools.ts).
process.env.MNDT_ACTOR_HANDOVER_MS = '0'

describe('the allow-list of the agents of the team', () => {
  it('names no tool outside MCP, and only the approvals server for everyone', () => {
    expect(ALLOWED_TOOLS).toEqual([])
    expect(ALWAYS_SERVERS).toEqual(['approvals'])
  })

  it('refuses every tool of the engine\'s default composition to a channel turn', () => {
    const policy = channelPolicy(['qonto'])
    for (const name of ENGINE_DEFAULTS) expect(toolRefusal(name, policy), name).toBeDefined()
  })

  it('opens the channel\'s servers and the approvals, and nothing of another server', () => {
    const policy = channelPolicy(['qonto'])
    expect(toolRefusal('mcp__qonto__list_transactions', policy)).toBeUndefined()
    expect(toolRefusal('mcp__approvals__request_approval', policy)).toBeUndefined()
    expect(toolRefusal('mcp__dolibarr__get_invoices', policy)).toMatch(/dolibarr is not allowed/)
    // A name that only looks like MCP is not one.
    expect(toolRefusal('mcp__qonto', policy)).toBeDefined()
    expect(toolRefusal('mcp_qonto__x', policy)).toBeDefined()
    expect(toolRefusal('MCP__qonto__x', policy)).toBeDefined()
  })

  it('gives a team mission MCP tools only', () => {
    expect(toolRefusal('mcp__dolibarr__get_invoices', TEAM_MISSION_POLICY)).toBeUndefined()
    for (const name of ENGINE_DEFAULTS) expect(toolRefusal(name, TEAM_MISSION_POLICY), name).toBeDefined()
  })

  it('reads a server only from a well-formed name, and never allows a badly named one', () => {
    expect(mcpServerOf('mcp__approvals__request_approval')).toBe('approvals')
    expect(mcpServerOf('mcp__workbench_facts__read')).toBe('workbench_facts')
    expect(isServerName('approvals__x')).toBe(false)
    expect(isServerName('approvals_')).toBe(false)
    // mcp__approvals___x splits at the first `__`: server approvals, tool _x.
    expect(mcpServerOf('mcp__approvals___x')).toBe('approvals')
    expect(channelPolicy(['approvals__x', 'qonto_']).servers).toEqual(new Set(['approvals']))
  })

  it('hides from one agent all but the allowed tools', () => {
    const face = fakeTools([...ENGINE_DEFAULTS, ...MCP])
    const visible = hideOutsidePolicy(face, channelPolicy(['qonto']), undefined)
    expect(visible).toEqual(['mcp__qonto__list_transactions', 'mcp__approvals__request_approval'])
    expect(face.allow).toEqual(visible)
    expect(face.deny).toBeUndefined()
  })
})

/** A host context that records its guards and lets a test announce agents. */
function fakeHost(): {
  host: { agents: { get: (id: never) => LineageAgentLike | undefined }; tools: { guard: (guard: (execution: { name: string; agent?: LineageAgentLike }) => string | undefined) => () => void }; on: (event: 'agent/created', listener: (payload: { agent: LineageAgentLike }) => void) => () => void }
  guards: Set<(execution: { name: string; agent?: LineageAgentLike }) => string | undefined>
  announce: (agent: LineageAgentLike) => void
  refused: (name: string, agent?: LineageAgentLike) => string | undefined
} {
  const guards = new Set<(execution: { name: string; agent?: LineageAgentLike }) => string | undefined>()
  const listeners = new Set<(payload: { agent: LineageAgentLike }) => void>()
  return {
    host: {
      agents: { get: (id: never) => live.get(id) },
      tools: { guard: (guard) => { guards.add(guard); return () => { guards.delete(guard) } } },
      // Only agent/created is announced; the runner's other listeners hear nothing.
      on: (event, listener) => {
        if (event !== 'agent/created') return () => undefined
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    guards,
    announce: (agent) => { for (const listener of listeners) listener({ agent }) },
    refused: (name, agent) => [...guards]
      .map(guard => guard({ name, ...(agent === undefined ? {} : { agent }) }))
      .find(reason => reason !== undefined),
  }
}

/** The live agents, as the engine's registry holds them. */
const live = new Map<string, LineageAgentLike>()

/** @returns a live agent of the given session, with its own recorded tools face. */
const agentOf = (id: string, parentSession?: string): LineageAgentLike & { ctx: { tools: FakeTools } } => {
  const agent = {
    session: { header: { id, ...(parentSession === undefined ? {} : { parentSession }) } },
    ctx: { tools: fakeTools([...ENGINE_DEFAULTS, ...MCP]) },
  }
  live.set(id, agent)
  return agent
}

describe('the policy follows the session lineage of a run, not the agent it is set on', () => {
  it('refuses and hides for the root, its child and the child\'s child; never for another session', () => {
    const { host, announce, refused, guards } = fakeHost()
    const stop = scopeToolPolicy(host, 'trn_1', channelPolicy(['qonto']))
    const root = agentOf('trn_1')
    const child = agentOf('child_1', 'trn_1')
    const grandchild = agentOf('child_2', 'child_1')
    for (const agent of [root, child, grandchild]) {
      announce(agent)
      expect(agent.ctx.tools.allow, agent.session.header.id).toEqual(['mcp__qonto__list_transactions', 'mcp__approvals__request_approval'])
      expect(refused('bash', agent), agent.session.header.id).toBeDefined()
      expect(refused('mcp__dolibarr__get_invoices', agent)).toBeDefined()
      expect(refused('mcp__qonto__list_transactions', agent)).toBeUndefined()
    }
    // A child refused before it was announced is refused all the same.
    expect(refused('bash', agentOf('child_3', 'trn_1'))).toBeDefined()
    // Another person's run, and a call with no agent: untouched.
    const other = agentOf('trn_2')
    announce(other)
    expect(other.ctx.tools.allow).toBeUndefined()
    expect(refused('bash', other)).toBeUndefined()
    expect(refused('bash')).toBeUndefined()
    stop()
    expect(guards.size).toBe(0)
    expect(refused('bash', root)).toBeUndefined()
  })

  it('refuses a grandchild whose parent was never announced nor ran a tool', () => {
    const { host, refused } = fakeHost()
    scopeToolPolicy(host, 'trn_race', channelPolicy(['qonto']))
    agentOf('trn_race')
    agentOf('race_child', 'trn_race')
    const grandchild = agentOf('race_grandchild', 'race_child')
    expect(refused('bash', grandchild)).toBeDefined()
    expect(refused('mcp__qonto__list_transactions', grandchild)).toBeUndefined()
  })

  it('bounds two runs at once each to its own servers, and leaves nothing behind either', () => {
    const { host, refused, guards } = fakeHost()
    const stopQonto = scopeToolPolicy(host, 'trn_q', channelPolicy(['qonto']))
    const stopDolibarr = scopeToolPolicy(host, 'trn_d', channelPolicy(['dolibarr']))
    const q = agentOf('child_q', 'trn_q')
    const d = agentOf('child_d', 'trn_d')
    agentOf('trn_q')
    agentOf('trn_d')
    expect(refused('mcp__qonto__list_transactions', q)).toBeUndefined()
    expect(refused('mcp__dolibarr__get_invoices', q)).toMatch(/dolibarr is not allowed/)
    expect(refused('mcp__dolibarr__get_invoices', d)).toBeUndefined()
    expect(refused('mcp__qonto__list_transactions', d)).toMatch(/qonto is not allowed/)
    stopQonto()
    // The other run keeps its bound; the finished one leaves no guard.
    expect(refused('mcp__qonto__list_transactions', d)).toMatch(/qonto is not allowed/)
    expect(refused('mcp__dolibarr__get_invoices', q)).toBeUndefined()
    stopDolibarr()
    expect(guards.size).toBe(0)
    // A later run with the same session id starts from its own policy alone.
    const stopNext = scopeToolPolicy(host, 'trn_q', channelPolicy(['dolibarr']))
    expect(refused('mcp__dolibarr__get_invoices', q)).toBeUndefined()
    expect(refused('mcp__qonto__list_transactions', q)).toMatch(/qonto is not allowed/)
    stopNext()
  })
})

describe('the runners scope it before the agent exists, and lift it after', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mndt-tool-policy-'))
    process.env.MNDT_MISSION_ACTOR_FILE = join(dir, 'actor.json')
  })
  afterEach(async () => {
    delete process.env.MNDT_MISSION_ACTOR_FILE
    await rm(dir, { recursive: true, force: true })
  })

  /**
   * @param createdAs - the session id the fake engine gives the agent (its requested id when omitted).
   * @returns a host whose run creates an agent and a workflow child, and records what each saw.
   */
  /** How the fake host's run ends and which child provider its workflow engine uses. */
  interface FakeOptions {
    readonly createdAs?: string
    readonly provider?: { readonly name?: string; readonly start?: () => void; readonly unregistered?: true } | 'unreadable'
    readonly agentDisposeThrows?: boolean
    /** Model messages the run reports, by their input tokens (each writes `output`). */
    readonly messages?: readonly { readonly input: number; readonly output: number; readonly toolCalls?: number }[]
    /** The output cap the host's llm reports for the model (defaultMaxTokens). */
    readonly outputCap?: number
    /** The context window it reports (with an output cap). */
    readonly window?: number
    /** The reasoning efforts the model's info offers (14th A). */
    readonly efforts?: readonly string[]
    /** The workstation's default model, the one a mission runs on. */
    readonly defaultModel?: { readonly provider: string; readonly model: string }
    /** What the run settles with (« Réponse. » when absent). */
    readonly result?: unknown
    /** The model answers for ever: only the run's own signal ends it, never its agent's disposal. */
    readonly endless?: boolean
    /** The run's disposal waits for this: a tool call still in flight when the run is stopped. */
    readonly holdDispose?: Promise<void>
    /** How the agent's turn ended, when not completed: the engine's reason (an LlmFailure for an error). */
    readonly turnEnd?: { readonly kind: string; readonly error?: { readonly message: string; readonly code: string } }
  }

  function fakeCtx(options: FakeOptions = {}) {
    const { host, announce, refused, guards } = fakeHost()
    type Announced = ReturnType<typeof agentOf>
    interface Seen {
      root?: Announced
      child?: Announced
      childBash?: string | undefined
      guardsAtCreate?: number
      guardsAtRunDispose?: number
      runDisposedBeforeAgent?: boolean
      /** How many messages had been reported when the agent was disposed. */
      messagesAtAgentDispose?: number
      /** The script the run was started with. */
      script?: string
      /** The actor record the tools read while it ran. */
      published?: unknown
      /** The model the agent was created on. */
      agentOptions?: { provider: string; model: string; reasoningEffort?: string }
    }
    const seen: Seen = {}
    let runDisposed = false
    let agentDisposed = false
    let reported = 0
    type SessionListener = (session: unknown, event: unknown) => void
    const sessionListeners = new Set<SessionListener>()
    const provider = options.provider ?? {}
    const engine = {
      ...(provider === 'unreadable' ? {} : { config: { provider: provider.name ?? 'spawn' } }),
      start: (spec?: { script?: string; signal?: AbortSignal }) => {
        if (spec?.script !== undefined) seen.script = spec.script
        if (existsSync(actorFilePath())) seen.published = JSON.parse(readFileSync(actorFilePath(), 'utf8'))
        // The workflow child: the agent that actually calls the model.
        const child = agentOf('child_1', seen.root!.session.header.id)
        announce(child)
        seen.child = child
        seen.childBash = refused('bash', child)
        for (const [index, message] of (options.messages ?? []).entries()) {
          if (agentDisposed) break
          reported = index + 1
          for (const listener of sessionListeners) {
            listener(seen.root!.session, { type: 'assistant/message', data: { usage: { inputTokens: message.input, outputTokens: message.output }, message: { content: Array.from({ length: message.toolCalls ?? 0 }, () => ({ type: 'tool-call' })) } } })
          }
        }
        if (options.turnEnd !== undefined) {
          for (const listener of sessionListeners) listener(seen.root!.session, { type: 'turn/end', data: { reason: options.turnEnd } })
        }
        return {
          id: 'run-1',
          result: options.endless !== true
            ? Promise.resolve(options.result ?? 'Réponse.')
            : new Promise((resolve) => {
              const end = (): void => { resolve({ value: null, stopReason: 'cancelled', agentsStarted: 1 }) }
              if (spec?.signal?.aborted === true) end()
              else spec?.signal?.addEventListener('abort', end, { once: true })
            }),
          dispose: async () => {
            await options.holdDispose
            runDisposed = true
            seen.guardsAtRunDispose = guards.size
          },
        }
      },
    }
    const subagents = {
      getProvider: (name: string) => (provider !== 'unreadable' && provider.unregistered !== true && name === (provider.name ?? 'spawn')
        ? (provider.start === undefined ? {} : { start: provider.start })
        : undefined),
    }
    const ctx = {
      on: (event: string, listener: never) => {
        if (event !== 'session/event') return host.on(event as 'agent/created', listener)
        sessionListeners.add(listener)
        return () => { sessionListeners.delete(listener) }
      },
      logger: { warn: () => undefined },
      // As in production: this plugin does not inject `tools`, so reading it throws.
      get tools(): never { throw new Error('cannot get property "tools" without inject') },
      get: (name: string) => ({
        tools: host.tools, workflowEngine: engine, subagents,
        ...(options.outputCap === undefined && options.efforts === undefined ? {} : { llm: {
          resolveModelInfo: async () => ({
            defaultMaxTokens: options.outputCap,
            context: { contextWindow: options.window },
            ...(options.efforts === undefined ? {} : { reasoning: { efforts: options.efforts.map(id => ({ id, name: id })) } }),
          }),
        } }),
        ...(options.defaultModel === undefined ? {} : { agentDefaultModel: { currentSelection: () => options.defaultModel } }),
      } as Record<string, unknown>)[name],
      agents: {
        get: host.agents.get,
        create: async (create: { sessionId: string; agentOptions?: { provider: string; model: string; reasoningEffort?: string } }) => {
          seen.guardsAtCreate = guards.size
          if (create.agentOptions !== undefined) seen.agentOptions = create.agentOptions
          const root = agentOf(options.createdAs ?? create.sessionId)
          announce(root)
          seen.root = root
          return {
            agent: root,
            dispose: async () => {
              if (!agentDisposed) seen.messagesAtAgentDispose = reported
              agentDisposed = true
              seen.runDisposedBeforeAgent = runDisposed
              if (options.agentDisposeThrows === true) throw new Error('dispose failed')
            },
          }
        },
      },
    }
    // `on` also serves the runner's own session/event listener.
    return { ctx: ctx as unknown as Context, seen, guards }
  }

  const turn = (): TurnInput => ({
    turnId: 'trn_1', actor: 'smarion@datanalysis.re', prompt: 'Bonjour', cwd: join(dir, 'files'),
    servers: ['qonto'], signal: new AbortController().signal,
    agent: { handle: 'assistant', provider: 'p', model: 'm' },
    channel: { id: 'ch_1', name: 'compta' },
  } as unknown as TurnInput)

  /** @param names - the tools registered now. @returns a readiness over them, with a short bound. */
  const readinessOver = (names: string[], warned: string[] = []) =>
    new ToolsReadiness(() => ({ schemas: () => names.map(name => ({ name })) }), () => () => undefined, (m) => { warned.push(m) }, 30)
  /** The approvals' six card tools, registered. */
  const APPROVALS = REQUIRED_TOOLS.approvals!.map(tool => `mcp__approvals__${tool}`)

  it('a turn that could not reach its model route (the engine\'s TRANSPORT, TIMEOUT or SERVER) fails as RouteUnreachable; any other failure does not', async () => {
    for (const code of ['TRANSPORT', 'TIMEOUT', 'SERVER']) {
      const { ctx } = fakeCtx({ turnEnd: { kind: 'error', error: { message: `connect ECONNREFUSED (${code})`, code } } })
      await expect(new DshTurnRunner(ctx, readinessOver([...APPROVALS, 'mcp__qonto__list'])).run(turn())).rejects.toBeInstanceOf(RouteUnreachable)
    }
    for (const code of ['INVALID_REQUEST', 'AUTH', 'RATE_LIMIT', 'PI_AI_ERROR']) {
      const { ctx } = fakeCtx({ turnEnd: { kind: 'error', error: { message: 'refused', code } } })
      const failed = await new DshTurnRunner(ctx, readinessOver([...APPROVALS, 'mcp__qonto__list'])).run(turn()).catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(Error)
      expect(failed).not.toBeInstanceOf(RouteUnreachable)
    }
    // A turn that ended aborted is not a route failure either.
    const aborted = fakeCtx({ turnEnd: { kind: 'aborted' } })
    expect(await new DshTurnRunner(aborted.ctx, readinessOver([...APPROVALS, 'mcp__qonto__list'])).run(turn()).catch((error: unknown) => error)).not.toBeInstanceOf(RouteUnreachable)
  })

  it('the approvals not registered at the bound: the turn does not start, and says why', async () => {
    const { ctx, seen } = fakeCtx()
    await expect(new DshTurnRunner(ctx, readinessOver(['mcp__qonto__list'])).run(turn()))
      .rejects.toThrow('outils indisponibles : approvals (démarrage en cours ou connecteur en panne)')
    expect(seen.root).toBeUndefined()
  })

  it('a channel connector not registered: the turn runs with the tools ready, told so, and records it', async () => {
    const { ctx, seen } = fakeCtx()
    const output = await new DshTurnRunner(ctx, readinessOver(APPROVALS)).run(turn())
    expect(output.text).toBe('Réponse.')
    expect(output.toolsUnavailable).toEqual(['qonto'])
    expect(seen.script).toContain('Outils indisponibles pour ce tour : qonto (démarrage en cours ou connecteur en panne). Ne prétends pas les avoir consultés.')
  })

  it('the approvals with one card tool still missing count as not ready: a partial list would freeze a partial allow-list', async () => {
    const { ctx, seen } = fakeCtx()
    await expect(new DshTurnRunner(ctx, readinessOver([...APPROVALS.slice(1), 'mcp__qonto__list'])).run(turn()))
      .rejects.toThrow('outils indisponibles : approvals')
    expect(seen.root).toBeUndefined()
  })

  it('a failure that may be the model\'s context never marks its route, judged on sizes; a prompt over the window is refused before any call', async () => {
    const failing = (code: string, options: object) => fakeCtx({ outputCap: 8192, turnEnd: { kind: 'error', error: { message: 'x', code } }, ...options })
    const run = async (made: ReturnType<typeof fakeCtx>, prompt = 'Bonjour') =>
      new DshTurnRunner(made.ctx, readinessOver(APPROVALS)).run({ ...turn(), prompt }).then(() => undefined, (error: unknown) => error)
    const loop = [{ input: 120_000, output: 1_000, toolCalls: 1 }]
    // A loop whose next message fills the window, then a 5xx: the context, perhaps; the route is not marked.
    expect(await run(failing('SERVER', { window: 131_072, messages: loop }))).not.toBeInstanceOf(RouteUnreachable)
    // The same 5xx far from the window, or a connection refused whatever the size: the route.
    expect(await run(failing('SERVER', { window: 131_072 }))).toBeInstanceOf(RouteUnreachable)
    expect(await run(failing('SERVER', { window: 1_000_000, messages: loop }))).toBeInstanceOf(RouteUnreachable)
    expect(await run(failing('TRANSPORT', { window: 131_072, messages: loop }))).toBeInstanceOf(RouteUnreachable)
    // The engine's own code for an exceeded context is never the route's.
    expect(await run(failing('CONTEXT_WINDOW_EXCEEDED', {}))).not.toBeInstanceOf(RouteUnreachable)
    const long = fakeCtx({ outputCap: 8192, window: 1000 })
    expect(String(await run(long, 'x'.repeat(3003)))).toContain('la demande est trop longue pour le modèle')
    expect(long.seen.child).toBeUndefined()
    // The system and the tools count too (15 000 tokens declared), for a refusal as for a failure:
    // 1 000 tokens of prompt fit a 16 000 window, 1 001 do not.
    const edge = (prompt: string) => run(fakeCtx({ outputCap: 8192, window: 16_000 }), prompt)
    expect(await edge('x'.repeat(3000))).toBeUndefined()
    expect(String(await edge('x'.repeat(3003)))).toContain('la demande est trop longue pour le modèle')
    // A first message of 1 000 tokens, and 8 192 to write: 24 192 in all with the frame, over 24 000.
    expect(await run(failing('SERVER', { window: 24_000 }), 'x'.repeat(3000))).not.toBeInstanceOf(RouteUnreachable)
    expect(await run(failing('SERVER', { window: 25_000 }), 'x'.repeat(3000))).toBeInstanceOf(RouteUnreachable)
  })

  it('the run the tools name is the turn a step belongs to, as the turn takes it (machineActivity)', async () => {
    const { ctx, seen } = fakeCtx()
    await new DshTurnRunner(ctx, readinessOver(APPROVALS)).run({ ...turn(), turnId: 'trn_1-w1', runId: 'trn_1' })
    expect(seen.published).toEqual({ actor: 'smarion@datanalysis.re', missionId: 'trn_1', token: expect.stringMatching(/^[0-9a-f]{48}$/) })
  })

  it('a mission or a turn made of thought alone is refused, and its error carries the form of the run, never a word of it', async () => {
    const thought = 'PENSEE-SECRETE du modèle sur le client\n</think>\n'
    const custom = { id: 'msn_t', kind: 'custom', prompt: 'Fais le point', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const options = { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS) }
    const mission = fakeCtx({ defaultModel: { provider: 'scaleway-genapi', model: 'deepseek-v4.1-flash' }, result: { value: thought } })
    const missionError = await new DshMissionRunner(mission.ctx, options).run(custom)
      .then(() => undefined, (error: unknown) => error)
    expect(String(missionError)).toContain(`the agent returned no text (settled: object{value}, text ${thought.length} chars, <think> 0, </think> 1)`)
    expect(String(missionError)).not.toContain('PENSEE')
    const turned = fakeCtx({ result: `<think>${thought}` })
    const turnError = await new DshTurnRunner(turned.ctx, readinessOver(APPROVALS)).run(turn())
      .then(() => undefined, (error: unknown) => error)
    expect(String(turnError)).toContain(`the agent returned no text (settled: string, text ${thought.length + 7} chars, <think> 1, </think> 1)`)
    expect(String(turnError)).not.toContain('PENSEE')
  })

  it('a mission plays on the « mission » role\'s route and a briefing on the « briefing » one (roles.json), each priced for it', async () => {
    const custom = { id: 'msn_r', kind: 'custom', prompt: 'Fais le point', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const briefing = { id: 'msn_b', kind: 'briefing', prompt: 'Le briefing', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const defaultModel = { provider: 'scaleway-genapi', model: 'deepseek-v4.1-flash' }
    const prices = {
      'scaleway-genapi/deepseek-v4.1-flash': { input: 0.2, output: 0.8 },
      'scaleway-genapi/glm-5.3': { input: 1, output: 2 },
      'vllm-qwen/*': { input: 0, output: 0 },
    }
    const policy = '{"routes": {"volume": "vllm-qwen/qwen3.5", "jugement": "scaleway-genapi/glm-5.3"}, "roles": {"mission": "volume", "briefing": "jugement"}, "missionEurMax": 1.5}'
    const modelRoles = async () => parseModelRoles(policy, {}, prices)
    const options = { tools: TEAM_MISSION_POLICY, readiness: readinessOver([...APPROVALS, 'mcp__workbench_facts__get_facts']), prices, modelRoles }
    const asMission = fakeCtx({ defaultModel, messages: [{ input: 1_000_000, output: 0 }] })
    expect((await new DshMissionRunner(asMission.ctx, options).run(custom)).eur).toBe(0)
    expect(asMission.seen.agentOptions).toEqual({ provider: 'vllm-qwen', model: 'qwen3.5' })
    const asBriefing = fakeCtx({ defaultModel, messages: [{ input: 1_000_000, output: 0 }] })
    expect((await new DshMissionRunner(asBriefing.ctx, options).run(briefing)).eur).toBeCloseTo(1, 6)
    expect(asBriefing.seen.agentOptions).toEqual({ provider: 'scaleway-genapi', model: 'glm-5.3' })
    // Without a policy: the workstation's default model, as before.
    const unset = fakeCtx({ defaultModel, messages: [{ input: 1_000_000, output: 0 }] })
    const noPolicy = async () => parseModelRoles(undefined, {}, prices)
    expect((await new DshMissionRunner(unset.ctx, { ...options, modelRoles: noPolicy }).run(custom)).eur).toBeCloseTo(0.2, 6)
    expect(unset.seen.agentOptions).toEqual(defaultModel)
    // A policy that cannot be read: refused, no agent created.
    const refused = fakeCtx({ defaultModel })
    await expect(new DshMissionRunner(refused.ctx, { ...options, modelRoles: async () => ({ ok: false as const, reason: 'roles.json n’est pas un JSON valide' }) }).run(custom))
      .rejects.toThrow('la politique des modèles de l’espace ne se lit pas : roles.json n’est pas un JSON valide')
    expect(refused.seen.root).toBeUndefined()
  })

  it('a mission is bounded by the policy\'s missionEurMax: stopped before a message that would pass it, refused without a bound or a price', async () => {
    const custom = { id: 'msn_e', kind: 'custom', prompt: 'Fais le point', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const prices = { 'scaleway-genapi/glm-5.3': { input: 1, output: 2 } }
    const policy = (bound: string) => async () => parseModelRoles(`{"routes": {"j": "scaleway-genapi/glm-5.3"}, "roles": {"mission": "j"}${bound}}`, {}, prices)
    const options = { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS), prices }
    // 0.4 € spent, then a next message of 0.4 M tokens and its reserve would pass 0.5 €: the second is never sent.
    const long = fakeCtx({ messages: [{ input: 400_000, output: 0, toolCalls: 1 }, { input: 400_000, output: 0 }] })
    await expect(new DshMissionRunner(long.ctx, { ...options, modelRoles: policy(', "missionEurMax": 0.5') }).run(custom))
      .rejects.toThrow('le coût de la mission a atteint sa borne')
    expect(long.seen.messagesAtAgentDispose).toBe(1)
    // The first message alone would not fit: the engine is not started.
    const tight = fakeCtx()
    await expect(new DshMissionRunner(tight.ctx, { ...options, modelRoles: policy(', "missionEurMax": 0.001') }).run(custom))
      .rejects.toThrow('le coût de la mission a atteint sa borne')
    expect(tight.seen.child).toBeUndefined()
    // A policy that declares no bound, or a model with no price: not run, no agent created.
    const undeclared = fakeCtx()
    await expect(new DshMissionRunner(undeclared.ctx, { ...options, modelRoles: policy('') }).run(custom)).rejects.toThrow('missionEurMax')
    expect(undeclared.seen.root).toBeUndefined()
    const unpriced = fakeCtx({ defaultModel: { provider: 'p', model: 'm' } })
    const onDefault = async () => parseModelRoles('{"missionEurMax": 1}', {}, prices)
    await expect(new DshMissionRunner(unpriced.ctx, { ...options, modelRoles: onDefault }).run(custom)).rejects.toThrow('n’a pas de prix')
    expect(unpriced.seen.root).toBeUndefined()
  })

  it('a model that never ends: the mission\'s bound ends it, and gives the queue back', async () => {
    const custom = { id: 'msn_c', kind: 'custom', prompt: 'Fais le point', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const prices = { 'scaleway-genapi/glm-5.3': { input: 1, output: 1 } }
    const modelRoles = async () => parseModelRoles('{"routes": {"j": "scaleway-genapi/glm-5.3"}, "roles": {"mission": "j"}, "missionEurMax": 0.5}', {}, prices)
    const endless = fakeCtx({ endless: true, messages: [{ input: 400_000, output: 1000, toolCalls: 1 }] })
    const options = { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS), prices, modelRoles }
    await expect(new DshMissionRunner(endless.ctx, options).run(custom))
      .rejects.toThrow('le coût de la mission a atteint sa borne')
    expect(endless.guards.size).toBe(0)
    expect((await new DshTurnRunner(fakeCtx().ctx).run(turn())).text).toBe('Réponse.')
  })

  it('a mission whose person left stops as at its bound, with what it used; another person\'s keeps running', async () => {
    const custom = { id: 'msn_l', kind: 'custom', prompt: 'Fais le point', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const prices = { 'scaleway-genapi/glm-5.3': { input: 1, output: 1 } }
    const modelRoles = async () => parseModelRoles('{"routes": {"j": "scaleway-genapi/glm-5.3"}, "roles": {"mission": "j"}, "missionEurMax": 5}', {}, prices)
    const running = new MissionsRunning()
    const endless = fakeCtx({ endless: true, messages: [{ input: 100_000, output: 1000, toolCalls: 1 }] })
    const options = { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS), prices, modelRoles, running }
    const pending = new DshMissionRunner(endless.ctx, options).run(custom).then(() => undefined, (error: unknown) => error)
    await vi.waitFor(() => { expect(endless.seen.child).toBeDefined() })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(running.stop({ createdBy: 'autre@datanalysis.re' })).toBe(0)
    expect(running.stop({ createdBy: 'Stephane@datanalysis.re' })).toBe(1)
    const error = await pending
    expect(error).toBeInstanceOf(MissionStopped)
    expect(usedWhenStopped(error)).toMatchObject({ tokens: { input: 100_000, output: 1000 } })
    expect(usedWhenStopped(error)?.eur).toBeCloseTo(0.101, 6)
    expect(endless.guards.size).toBe(0)
    // Settled: forgotten, nothing more to stop.
    expect(running.stop({ createdBy: 'stephane@datanalysis.re' })).toBe(0)
  })

  it('a mission reports its cost when its model\'s price is known, and none when it is not', async () => {
    const custom = { id: 'msn_c', kind: 'custom', prompt: 'Fais le point', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const defaultModel = { provider: 'scaleway-genapi', model: 'deepseek-v4.1-flash' }
    const priced = fakeCtx({ defaultModel, messages: [{ input: 1_000_000, output: 500_000 }] })
    const prices = { 'scaleway-genapi/deepseek-v4.1-flash': { input: 0.2, output: 0.8 } }
    const options = { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS) }
    const result = await new DshMissionRunner(priced.ctx, { ...options, prices }).run(custom)
    expect(result.eur).toBeCloseTo(0.6, 6)
    const unpriced = fakeCtx({ defaultModel, messages: [{ input: 1_000_000, output: 500_000 }] })
    expect((await new DshMissionRunner(unpriced.ctx, { ...options, prices: {} }).run(custom)).eur).toBeUndefined()
  })

  it('a mission waits too: without the approvals it does not start; a briefing needs the facts as well', async () => {
    const briefing = { id: 'msn_1', kind: 'briefing', prompt: 'Brief', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const custom = { ...briefing, id: 'msn_2', kind: 'custom' } as unknown as Mission
    const none = fakeCtx()
    await expect(new DshMissionRunner(none.ctx, { tools: TEAM_MISSION_POLICY, readiness: readinessOver(['mcp__workbench_facts__get_facts']) }).run(briefing))
      .rejects.toThrow('outils indisponibles : approvals (démarrage en cours ou connecteur en panne) ; la mission n’a pas été lancée')
    expect(none.seen.root).toBeUndefined()
    const noFacts = fakeCtx()
    await expect(new DshMissionRunner(noFacts.ctx, { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS) }).run(briefing))
      .rejects.toThrow('outils indisponibles : workbench_facts')
    expect(noFacts.seen.root).toBeUndefined()
    const other = fakeCtx()
    await new DshMissionRunner(other.ctx, { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS) }).run(custom)
    expect(other.seen.root).toBeDefined()
  })

  it('a space that does not configure the approvals (a solo workstation) neither waits for nor requires them', async () => {
    const briefing = { id: 'msn_1', kind: 'briefing', prompt: 'Brief', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const slow = () => new ToolsReadiness(() => ({ schemas: () => [] }), () => () => undefined, () => undefined, 60_000)
    const started = Date.now()
    const solo = fakeCtx()
    await new DshMissionRunner(solo.ctx, { readiness: slow(), configured: () => false }).run(briefing)
    expect(solo.seen.root).toBeDefined()
    const turnCtx = fakeCtx()
    const output = await new DshTurnRunner(turnCtx.ctx, slow(), server => server === 'qonto').run({ ...turn(), servers: [] })
    expect(output.toolsUnavailable).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2000)
    // Configured: required again.
    const team = fakeCtx()
    await expect(new DshMissionRunner(team.ctx, { readiness: readinessOver([]), configured: () => true }).run(briefing)).rejects.toThrow('outils indisponibles : approvals')
  })

  it('behind the proxy the approvals stay required even with no descriptor; only a declared solo workstation lifts them', async () => {
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { requiredServersRule } = await import('../src/gateway.ts')
    const empty = mkdtempSync(join(tmpdir(), 'mndt-nodesc-'))
    const none = () => new ToolsReadiness(() => ({ schemas: () => [] }), () => () => undefined, () => undefined, 30)
    // A proxy (a tenant), no connectors/approvals.json: the turn fails, said.
    const tenant = fakeCtx()
    await expect(new DshTurnRunner(tenant.ctx, none(), requiredServersRule('x-forwarded-email', empty, { DSH_MNDT_SOLO_WORKSTATION: '1' })).run(turn()))
      .rejects.toThrow('outils indisponibles : approvals')
    expect(tenant.seen.root).toBeUndefined()
    // Not declared solo, no proxy either: still required.
    const undeclared = fakeCtx()
    await expect(new DshTurnRunner(undeclared.ctx, none(), requiredServersRule(undefined, empty, {})).run(turn()))
      .rejects.toThrow('outils indisponibles : approvals')
    // A declared solo workstation without the descriptor: the turn runs.
    const solo = fakeCtx()
    const output = await new DshTurnRunner(solo.ctx, none(), requiredServersRule(undefined, empty, { DSH_MNDT_SOLO_WORKSTATION: '1' })).run({ ...turn(), servers: [] })
    expect(output.text).toBe('Réponse.')
  })

  it('a mission\'s prompt ends with the date line, in the zone given, as every turn\'s (the prefix cache)', async () => {
    const briefing = { id: 'msn_1', kind: 'briefing', prompt: 'Brief', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const { ctx, seen } = fakeCtx()
    const now = new Date('2026-11-24T21:30:00Z')
    await new DshMissionRunner(ctx, { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS.concat('mcp__workbench_facts__get_facts')), timeZone: 'Indian/Reunion', now: () => now }).run(briefing)
    const sent = JSON.parse((seen.script ?? '').replace(/^return await agent\(/, '').replace(/\)$/, '')) as string
    expect(sent.endsWith('\n\nNous sommes le mercredi 25 novembre 2026, 01:30 (heure de La Réunion).')).toBe(true)
    expect(sent).toContain('Brief')
  })

  /** @returns a team's mission runner over this readiness, the facts server mounted or not. */
  const teamMissions = (ctx: Context, readiness: ToolsReadiness, facts: boolean) =>
    new DshMissionRunner(ctx, { tools: TEAM_MISSION_POLICY, readiness, factsConfigured: () => facts })

  it('a briefing on a space that mounts no facts server runs without them, and its prompt says so', async () => {
    const briefing = { id: 'msn_1', kind: 'briefing', prompt: 'Brief', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const { ctx, seen } = fakeCtx()
    const runner = teamMissions(ctx, readinessOver(APPROVALS), false)
    await runner.run(briefing)
    expect(seen.root).toBeDefined()
    const sent = JSON.parse((seen.script ?? '').replace(/^return await agent\(/, '').replace(/\)$/, '')) as string
    expect(sent).toContain(NO_FACTS_NOTE)
  })

  it('a briefing on a space that mounts the facts, whose tools are absent: it fails, said; a custom mission never carries the note', async () => {
    const briefing = { id: 'msn_1', kind: 'briefing', prompt: 'Brief', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const mounted = fakeCtx()
    const runner = teamMissions(mounted.ctx, readinessOver(APPROVALS), true)
    await expect(runner.run(briefing)).rejects.toThrow('outils indisponibles : workbench_facts')
    expect(mounted.seen.root).toBeUndefined()
    const custom = fakeCtx()
    const plain = teamMissions(custom.ctx, readinessOver(APPROVALS), false)
    await plain.run({ ...briefing, kind: 'custom' } as unknown as Mission)
    expect(custom.seen.script ?? '').not.toContain('workbench_facts (non monté')
  })

  it('the operator hears of « no facts » once per passage, and the briefing records it for the screen', async () => {
    clearOperatorWarning('briefing-without-facts')
    const briefing = { id: 'msn_1', kind: 'briefing', prompt: 'Brief', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const warned: string[] = []
    const run = async (facts: boolean) => {
      const { ctx } = fakeCtx()
      ;(ctx as unknown as { logger: { warn: (m: string) => void } }).logger = { warn: (m: string) => { warned.push(m) } }
      const readiness = readinessOver(facts ? [...APPROVALS, 'mcp__workbench_facts__get_facts'] : APPROVALS)
      return teamMissions(ctx, readiness, facts).run(briefing)
    }
    const first = await run(false)
    await run(false)
    expect(warned.filter(m => m.includes('briefing sans workbench_facts : descripteur absent'))).toHaveLength(1)
    expect(first.toolsUnavailable).toEqual(['workbench_facts'])
    // The facts come back: nothing said, nothing recorded; then gone again: said again, once.
    const back = await run(true)
    expect(back.toolsUnavailable).toBeUndefined()
    await run(false)
    await run(false)
    expect(warned.filter(m => m.includes('briefing sans workbench_facts : descripteur absent'))).toHaveLength(2)
  })

  it('without the approvals a briefing never runs, facts mounted or not', async () => {
    const briefing = { id: 'msn_1', kind: 'briefing', prompt: 'Brief', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    for (const factsConfigured of [true, false]) {
      const { ctx, seen } = fakeCtx()
      const readiness = readinessOver(['mcp__workbench_facts__get_facts'])
      const runner = teamMissions(ctx, readiness, factsConfigured)
      await expect(runner.run(briefing)).rejects.toThrow('outils indisponibles : approvals')
      expect(seen.root).toBeUndefined()
    }
  })

  it('a turn stopped while it waits leaves at once, and does not start', async () => {
    const { ctx, seen } = fakeCtx()
    const controller = new AbortController()
    const slow = new ToolsReadiness(() => ({ schemas: () => [] }), () => () => undefined, () => undefined, 60_000)
    const started = Date.now()
    const running = new DshTurnRunner(ctx, slow).run({ ...turn(), signal: controller.signal })
    setTimeout(() => { controller.abort() }, 20)
    await expect(running).rejects.toThrow('turn stopped')
    expect(Date.now() - started).toBeLessThan(2000)
    expect(seen.root).toBeUndefined()
  })

  it('a turn stopped during the hand-over publishes nothing, and its agent and policy are released', async () => {
    // A run just ended: the next one waits the hand-over before publishing.
    await new DshTurnRunner(fakeCtx().ctx).run(turn())
    process.env.MNDT_ACTOR_HANDOVER_MS = '400'
    try {
      const { ctx, seen, guards } = fakeCtx()
      const controller = new AbortController()
      const running = new DshTurnRunner(ctx).run({ ...turn(), turnId: 'trn_2', signal: controller.signal })
      setTimeout(() => { controller.abort() }, 50)
      await expect(running).rejects.toThrow('turn stopped')
      // Published later neither: the record stays absent past the hand-over.
      await new Promise(resolve => setTimeout(resolve, 450))
      expect(existsSync(actorFilePath())).toBe(false)
      expect(seen.root).toBeDefined()
      expect(seen.messagesAtAgentDispose).toBe(0)
      expect(seen.script).toBeUndefined()
      expect(guards.size).toBe(0)
    } finally {
      process.env.MNDT_ACTOR_HANDOVER_MS = '0'
    }
  })

  it('a reading step (no server) waits for nothing', async () => {
    const { ctx } = fakeCtx()
    const started = Date.now()
    // A readiness that would wait a full minute: any wait at all would show, under any load.
    const slow = new ToolsReadiness(() => ({ schemas: () => [] }), () => () => undefined, () => undefined, 60_000)
    await new DshTurnRunner(ctx, slow).run({ ...turn(), tools: 'none' })
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('a channel turn: the root and the workflow child get its servers and the approvals, nothing else', async () => {
    const { ctx, seen, guards } = fakeCtx()
    const output = await new DshTurnRunner(ctx).run(turn())
    expect(output.text).toBe('Réponse.')
    expect(seen.guardsAtCreate).toBe(1)
    expect(seen.root?.ctx.tools.allow).toEqual(['mcp__qonto__list_transactions', 'mcp__approvals__request_approval'])
    expect(seen.child?.ctx.tools.allow).toEqual(['mcp__qonto__list_transactions', 'mcp__approvals__request_approval'])
    expect(seen.childBash).toBeDefined()
    expect(guards.size).toBe(0)
  })

  it('a worker of « en parallèle puis synthèse »: its connectors, not the approvals', async () => {
    const { ctx, seen } = fakeCtx()
    await new DshTurnRunner(ctx).run({ ...turn(), tools: 'no-cards' })
    expect(seen.root?.ctx.tools.allow).toEqual(['mcp__qonto__list_transactions'])
    expect(seen.child?.ctx.tools.allow).toEqual(['mcp__qonto__list_transactions'])
    expect(noCardsPolicy(['qonto', 'approvals']).servers).toEqual(new Set(['qonto']))
  })

  it('a step with a cost bound stops before a message that would not fit, and says what it used', async () => {
    // 1 €/M in, 1 €/M out. Each message reads 100 000 tokens and writes 1000; a
    // next message reserves that input, that output, 12 500 per tool called,
    // and the model's output cap (8192 unless the host says less).
    const price = { input: 1, output: 1 }
    const call = { input: 100_000, output: 1000, toolCalls: 1 }
    const messages = [call, call, { input: 100_000, output: 1000 }]
    const bounded = fakeCtx({ messages })
    const error = await new DshTurnRunner(bounded.ctx).run({ ...turn(), budget: { eur: 0.25, price } }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(TurnBudgetReached)
    // After two messages (0.202 €), a third (≥ 0.1217 €) would pass 0.25 €.
    expect(bounded.seen.messagesAtAgentDispose).toBe(2)
    expect((error as TurnBudgetReached).tokens).toMatchObject({ input: 200_000, output: 2000 })

    // Each tool called adds a result to the next message's input.
    const one = fakeCtx({ messages })
    await new DshTurnRunner(one.ctx).run({ ...turn(), budget: { eur: 0.23, price } }).catch(() => undefined)
    expect(one.seen.messagesAtAgentDispose).toBe(2)
    const two = fakeCtx({ messages: [{ ...call, toolCalls: 2 }, ...messages.slice(1)] })
    await new DshTurnRunner(two.ctx).run({ ...turn(), budget: { eur: 0.23, price } }).catch(() => undefined)
    expect(two.seen.messagesAtAgentDispose).toBe(1)

    // A model whose output cap is below the reserve lets the step go further.
    const uncapped = fakeCtx({ messages })
    await new DshTurnRunner(uncapped.ctx).run({ ...turn(), budget: { eur: 0.22, price } }).catch(() => undefined)
    expect(uncapped.seen.messagesAtAgentDispose).toBe(1)
    const capped = fakeCtx({ messages, outputCap: 1000 })
    await new DshTurnRunner(capped.ctx).run({ ...turn(), budget: { eur: 0.22, price } }).catch(() => undefined)
    expect(capped.seen.messagesAtAgentDispose).toBe(2)

    // A message that calls no tool ends the turn: its answer is kept, even with no room left.
    const answer = fakeCtx({ messages: [{ input: 100_000, output: 1000 }] })
    expect((await new DshTurnRunner(answer.ctx).run({ ...turn(), budget: { eur: 0.15, price } })).tokens)
      .toMatchObject({ input: 100_000, output: 1000 })

    const roomy = fakeCtx({ messages })
    const output = await new DshTurnRunner(roomy.ctx).run({ ...turn(), budget: { eur: 5, price } })
    expect(output.tokens).toMatchObject({ input: 300_000, output: 3000 })
  })

  it('a model that never ends: a person\'s stop ends the turn, says what it used, and gives the queue back', async () => {
    const stop = new AbortController()
    const endless = fakeCtx({ endless: true, messages: [{ input: 100_000, output: 1000, toolCalls: 1 }] })
    const running = new DshTurnRunner(endless.ctx).run({ ...turn(), signal: stop.signal }).catch((caught: unknown) => caught)
    const next = new DshTurnRunner(fakeCtx().ctx).run(turn())
    let nextDone = false
    void next.then(() => { nextDone = true })
    await vi.waitFor(() => { expect(endless.seen.child).toBeDefined() })
    // One turn at a time: the next one waits for this one, not for its model.
    expect(nextDone).toBe(false)
    stop.abort()
    const error = await running
    expect(error).toBeInstanceOf(TurnStopped)
    expect(error).toMatchObject({ message: 'turn stopped', tokens: { input: 100_000, output: 1000 } })
    expect((await next).text).toBe('Réponse.')
    expect(endless.guards.size).toBe(0)
  })

  it('a stopped turn\'s record goes at once: a tool still in flight acts for nobody (runOfToken), its computer never started again', async () => {
    let release = (): void => undefined
    const hold = new Promise<void>((resolve) => { release = resolve })
    const stop = new AbortController()
    const endless = fakeCtx({ endless: true, holdDispose: hold, messages: [{ input: 10, output: 1, toolCalls: 1 }] })
    const running = new DshTurnRunner(endless.ctx).run({ ...turn(), signal: stop.signal }).catch((caught: unknown) => caught)
    await vi.waitFor(() => { expect(endless.seen.child).toBeDefined() })
    const record = await readActor()
    expect(record).toBeDefined()
    stop.abort()
    // Before the run is released: the record is gone, the token is no one's.
    await vi.waitFor(async () => { expect(await readActor()).toBeUndefined() })
    expect(await runOfToken(record?.token)).toBeUndefined()
    release()
    expect(await running).toBeInstanceOf(TurnStopped)
  })

  it('a record that cannot be removed: said, and its token void all the same in this process', async () => {
    await publishActor('stephane@datanalysis.re', 'turn_x')
    const record = await readActor()
    expect(await runOfToken(record?.token)).toBeDefined()
    const said: string[] = []
    chmodSync(dirname(actorFilePath()), 0o500)
    try {
      await clearActor((line) => { said.push(line) })
    } finally {
      chmodSync(dirname(actorFilePath()), 0o700)
    }
    expect(existsSync(actorFilePath())).toBe(true)
    expect(said).toEqual([expect.stringContaining('its token is void all the same')])
    expect(await readActor()).toBeUndefined()
    expect(await runOfToken(record?.token)).toBeUndefined()
    await clearActor()
  })

  it('a stopped mission\'s record goes at once too, before its run is released', async () => {
    const custom = { id: 'msn_r', kind: 'custom', prompt: 'Fais le point', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    let release = (): void => undefined
    const hold = new Promise<void>((resolve) => { release = resolve })
    const running = new MissionsRunning()
    const endless = fakeCtx({ endless: true, holdDispose: hold, messages: [{ input: 10, output: 1, toolCalls: 1 }] })
    const options = { tools: TEAM_MISSION_POLICY, readiness: readinessOver(APPROVALS), running }
    const pending = new DshMissionRunner(endless.ctx, options).run(custom).then(() => undefined, (error: unknown) => error)
    await vi.waitFor(() => { expect(endless.seen.child).toBeDefined() })
    expect(await readActor()).toBeDefined()
    expect(running.stop({ createdBy: 'stephane@datanalysis.re' })).toBe(1)
    await vi.waitFor(async () => { expect(await readActor()).toBeUndefined() })
    release()
    expect(await pending).toBeInstanceOf(MissionStopped)
  })

  it('a model that never ends: the cost bound ends the turn, says what it used, and gives the queue back', async () => {
    const endless = fakeCtx({ endless: true, messages: [{ input: 100_000, output: 1000, toolCalls: 1 }] })
    const error = await new DshTurnRunner(endless.ctx).run({ ...turn(), budget: { eur: 0.15, price: { input: 1, output: 1 } } })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(TurnBudgetReached)
    expect((error as TurnBudgetReached).tokens).toMatchObject({ input: 100_000, output: 1000 })
    expect((await new DshTurnRunner(fakeCtx().ctx).run(turn())).text).toBe('Réponse.')
    expect(endless.guards.size).toBe(0)
  })

  it('fails closed when the agent is not created under the session its policy is keyed by', async () => {
    const { ctx, guards } = fakeCtx({ createdAs: 'another_session' })
    await expect(new DshTurnRunner(ctx).run(turn())).rejects.toThrow(/tool policy would not apply/)
    expect(guards.size).toBe(0)
  })

  it('a team mission: MCP tools only, child included; a declared solo mission keeps the whole composition', async () => {
    const mission = { id: 'msn_1', kind: 'briefing', prompt: 'Brief', createdBy: 'stephane@datanalysis.re' } as unknown as Mission
    const team = fakeCtx()
    await new DshMissionRunner(team.ctx, { tools: TEAM_MISSION_POLICY }).run(mission)
    expect(team.seen.child?.ctx.tools.allow).toEqual(MCP)
    expect(team.seen.childBash).toBeDefined()

    const solo = fakeCtx()
    await new DshMissionRunner(solo.ctx).run(mission)
    expect(solo.seen.guardsAtCreate).toBe(0)
    expect(solo.seen.child?.ctx.tools.allow).toBeUndefined()
  })

  it('lifts the policy last, after the workflow and the agent, and keeps it when one of them cannot be released', async () => {
    const ordered = fakeCtx()
    await new DshTurnRunner(ordered.ctx).run(turn())
    expect(ordered.seen.guardsAtRunDispose).toBe(1)
    expect(ordered.seen.runDisposedBeforeAgent).toBe(true)
    expect(ordered.guards.size).toBe(0)

    const failing = fakeCtx({ agentDisposeThrows: true })
    await expect(new DshTurnRunner(failing.ctx).run(turn())).rejects.toThrow(/dispose failed/)
    // An agent that could not be released keeps its guard: the run fails closed.
    expect(failing.guards.size).toBe(1)
  })

  it('refuses to start when the workflow\'s children would run out of process, or its provider cannot be read', async () => {
    const cases: NonNullable<FakeOptions['provider']>[] = [{ name: 'claude-code', start: () => undefined }, 'unreadable', { name: 'spawn', unregistered: true }]
    for (const provider of cases) {
      const { ctx, guards, seen } = fakeCtx({ provider })
      await expect(new DshTurnRunner(ctx).run(turn())).rejects.toThrow(/not an in-process one/)
      expect(seen.root).toBeUndefined()
      expect(guards.size).toBe(0)
    }
  })

  it('the whole composition only on a host declared solo, never behind the sign-on proxy', () => {
    expect(soloWorkstation(undefined, {})).toBe(false)
    expect(soloWorkstation(undefined, { DSH_MNDT_SOLO_WORKSTATION: 'true' })).toBe(false)
    expect(soloWorkstation(undefined, { DSH_MNDT_SOLO_WORKSTATION: '1' })).toBe(true)
    expect(soloWorkstation('x-forwarded-email', { DSH_MNDT_SOLO_WORKSTATION: '1' })).toBe(false)
  })

  it('a drafting call reasons « low » where its model offers it; any other call, and a model without it, sends none (14th A)', async () => {
    const scw = ['none', 'low', 'high', 'max']
    const drafting = fakeCtx({ efforts: scw })
    await new DshTurnRunner(drafting.ctx).run({ ...turn(), reasoning: 'low' })
    expect(drafting.seen.agentOptions).toEqual({ provider: turn().agent.provider, model: turn().agent.model, reasoningEffort: 'low' })
    const check = fakeCtx({ efforts: scw })
    await new DshTurnRunner(check.ctx).run(turn())
    expect(check.seen.agentOptions).toEqual({ provider: turn().agent.provider, model: turn().agent.model })
    // vLLM's Qwen: off and high only; no info at all: none either.
    const qwen = fakeCtx({ efforts: ['high'] })
    await new DshTurnRunner(qwen.ctx).run({ ...turn(), reasoning: 'low' })
    expect(qwen.seen.agentOptions).toEqual({ provider: turn().agent.provider, model: turn().agent.model })
    const unknown = fakeCtx({})
    await new DshTurnRunner(unknown.ctx).run({ ...turn(), reasoning: 'low' })
    expect(unknown.seen.agentOptions).toEqual({ provider: turn().agent.provider, model: turn().agent.model })
  })
})
