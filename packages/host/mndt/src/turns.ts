/**
 * Agent turns: a mention asks an agent to answer in its channel.
 *
 * A turn checks the agent's monthly ceiling before any call to the model, then
 * runs the agent with its own model, in its channel's folder, with the MCP
 * servers its channel allows, on a prompt built from that channel only. It
 * answers in the thread of the message that mentioned it. A turn whose message
 * was deleted, or whose agent left the channel, stops: before it starts, while
 * it runs (its engine is aborted), and before its answer is written.
 */
import { CONNECTIONS } from './connections/catalog.ts'
import { turnFailure } from './public-failure.ts'
import { randomUUID } from 'node:crypto'
import { settleMachineActivity, takeMachineActivity } from './machine-activity.ts'
import { takeToolRefusals } from './machine-tools.ts'
import { reservedFor, reserveWithin, TURN_RESERVE_EUR } from './spend-reservations.ts'
import { join } from 'node:path'
import { draftingStep, NO_MODEL_ROLES, playedOn, resolveModel, stepRole } from './model-roles.ts'
import type { ModelRolesRead, ModelRoute } from './model-roles.ts'
import type {
  Agent,
  Channel,
  Message,
  Mission,
  Council,
  CouncilCost,
  CouncilSlot,
  ParallelSynthesis,
  Skill,
  Turn,
  TurnCouncil,
  TurnHelp,
  TurnStep,
  WorkbenchService,
  WorkerPart,
} from './core/index.ts'
import {
  ceilingRefusal,
  councilCritiquePrompt,
  councilFramingPrompt,
  councilPositionPrompt,
  councilSynthesisPrompt,
  eurOf,
  lastJsonLine,
  NONE_OF_THESE,
  parseFraming,
  helpPeerPrompt,
  helpReadingPrompt,
  parseHelpReading,
  MAX_VERDICT_CHARS,
  parseVerdict,
  saidNegative,
  verdictRetryPrompt,
  verdictShape,
  reasonKind,
  dateLine,
  instanceTimeZone,
  skillsOf,
  priceOf,
  revisionPrompt,
  spentThisMonth,
  synthesisPrompt,
  turnPrompt,
  turnServers,
  verifierPrompt,
  Refusal,
  ROUTE_UNREACHABLE,
  routeKey,
} from './core/index.ts'
import type { MessageNotice, TurnFailureKind, TurnMemory } from './core/index.ts'
import { MEMORY_NOTES, promptHistory } from './core/index.ts'
import { ALWAYS_SERVERS } from './tool-policy.ts'
import { dropTraces, hiddenCounts, liveTraceEnd, liveTraceStart, partOf, reasoningKinds, tracesFolder, TurnTrace, writeTrace } from './traces.ts'
import type { TraceListener, TraceOrigin, TracePart } from './traces.ts'
import type { ModelPrice, PriceGrid } from './core/index.ts'
import { ROLES_UNREADABLE } from './members/standing.ts'

/**
 * The output tokens reserved for one model message when a turn has a cost
 * bound: a step starts, and a running step goes on to its next message, only
 * if this much still fits under the bound.
 */
export const RESERVED_OUTPUT_TOKENS = 8192

/**
 * The most a tool result may add to the next message's input, in estimated
 * tokens: the base bundle's spill-policy keeps a result inline up to
 * maxInlineTokens and spills the rest behind a reference
 * (packages/bundle/base/cordis.patch.yml; tests/turnBudgetReserve.spec.ts
 * fails if it moves). An estimate, not a count: the bound holds to it.
 */
export const RESERVED_TOOL_RESULT_TOKENS = 12_500

/** @param text - a prompt. @returns a generous estimate of its input tokens. */
export function estimatedTokens(text: string): number {
  return Math.ceil(text.length / 3)
}

/** What a step of a turn may use: everything, nothing, or its connectors without the cards. */
type StepTools = 'all' | 'none' | 'no-cards'

/**
 * One step's call to a model, played on its role's model (roles.json), with
 * the agent it plays as: its cost estimates must price that same model.
 */
type StepCall = ((
  who: Agent, suffix: string, text: string, tools?: StepTools, budgetEur?: number,
) => Promise<Answered>) & {
  /** @returns the agent as the step with this suffix plays it: its role's model. */
  readonly played: (who: Agent, suffix: string) => Player
  /** The turn's trace, when it is kept: a worker's notes are added to it. */
  readonly trace?: TurnTrace
}

/** An agent as a step plays it, on the model its role takes (model-roles.ts). */
type Player = Agent & { readonly fallbackFrom?: string; readonly unreachable?: true }

/** What one step's call gave. */
interface Answered {
  readonly output: TurnOutput
  readonly eur: number | undefined
  readonly model: string
  /** The unreachable route it was the fallback of. */
  readonly fallbackFrom?: string
}

/** @param answered - a step's call. @returns the fields its record carries of where it was played. */
function playedFields(answered: Answered): { readonly model: string; readonly fallbackFrom?: string } {
  return { model: answered.model, ...(answered.fallbackFrom === undefined ? {} : { fallbackFrom: answered.fallbackFrom }) }
}

/** What a worker of « en parallèle puis synthèse » is told of its role. */
const WORKER_FRAME = 'Dans ce tour, tu rassembles ce qui répond à la demande, pour une synthèse faite ensuite par un autre agent. '
  + 'Tu ne demandes aucune action et aucune carte : une action se demande ensuite en mentionnant un agent seul.'

/** What a synthesis step not run says, by its kind: never the words of the refusal that stopped it. */
export const SYNTHESIS_NOT_RUN = {
  budget: 'le coût du tour a atteint sa borne pendant l’appel',
  refused: 'l’appel de la synthèse a été refusé',
} as const satisfies Partial<Record<TurnFailureKind, string>>

/** A step stopped by its cost bound, with what it had already used. */
export class TurnBudgetReached extends Refusal {
  readonly tokens: NonNullable<Mission['tokens']>
  constructor(tokens: NonNullable<Mission['tokens']>) {
    super('le coût du tour a atteint sa borne pendant l’appel')
    this.name = 'TurnBudgetReached'
    this.tokens = tokens
  }
}

/**
 * A call stopped with its turn, with what it had already used, as reported: no usage
 * comes back for its last message, never finished, so what its provider may still bill
 * for it (the input it read, at least) is not in here.
 */
export class TurnStopped extends Error {
  readonly tokens: NonNullable<Mission['tokens']>
  constructor(tokens: NonNullable<Mission['tokens']>) {
    super('turn stopped')
    this.name = 'TurnStopped'
    this.tokens = tokens
  }
}

/**
 * @param error - what a call threw. @param price - its route's price.
 * @returns what it had used when it was cut, by its bound or by a stop.
 */
function usedWhenCut(error: unknown, price: ModelPrice | undefined): { tokens?: NonNullable<Mission['tokens']>; eur?: number } {
  if (!(error instanceof TurnBudgetReached || error instanceof TurnStopped) || error.tokens.input + error.tokens.output === 0) return {}
  return { tokens: error.tokens, ...(price === undefined ? {} : { eur: eurOf(error.tokens, price) }) }
}

/**
 * The engine's codes for a model route that could not be reached: the
 * connection (TRANSPORT), a time-out (TIMEOUT), the server's 5xx (SERVER), each
 * after the engine's own retries. Routed on the code, never on the message.
 */
export const ROUTE_UNREACHABLE_CODES: readonly string[] = ['TRANSPORT', 'TIMEOUT', 'SERVER']

/**
 * A step whose model route could not be reached: its agent is marked
 * (Agent.routeUnreachable) and set aside as a peer for a while. Its message is
 * the engine's, for the operator's log only, as any failure's.
 */
export class RouteUnreachable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RouteUnreachable'
  }
}

/** Everything one turn gives the engine. */
export interface TurnInput {
  readonly turnId: string
  /** A drafting call (model-roles.ts draftingStep): it reasons « low » where its model offers it; else none. */
  readonly reasoning?: 'low'
  /** What the runner hands on of this call's sessions, for the turn's trace (traces.ts). */
  readonly trace?: TraceListener
  readonly agent: Agent
  readonly channel: Channel
  /** The mentioning person, for the connectors that act on their behalf (O365). */
  readonly actor: string
  readonly prompt: string
  /** The channel's folder: the agent's working directory. */
  readonly cwd: string
  /** The MCP servers the turn may use: the agent's that the channel allows. */
  readonly servers: readonly string[]
  /**
   * « none »: a step that only reads what it is given (a verifier, a synthesis):
   * no server, no tool. « no-cards »: its connectors, without the approvals
   * (a worker of « en parallèle puis synthèse »).
   */
  readonly tools?: 'none' | 'no-cards'
  /** The briefing's: by server, the only tools it may call (briefing-task.ts). */
  readonly read?: ReadonlyMap<string, readonly string[]>
  /**
   * The most this step may cost, in euros, priced at `price`: the engine stops
   * before a model message that would not fit (RESERVED_OUTPUT_TOKENS) and
   * throws TurnBudgetReached.
   */
  readonly budget?: { readonly eur: number; readonly price: ModelPrice }
  /**
   * The turn a step belongs to: a card asked during a step is filed in that
   * turn's thread (x-mndt-run), not outside any channel.
   */
  readonly runId?: string
  /**
   * The server's key of the prompts' fingerprints (WorkbenchService.promptMeasureKey):
   * the operator's line measures the prompt with it, never shows it.
   */
  readonly measureKey?: string
  /** Aborted when the turn must stop. */
  readonly signal: AbortSignal
}

/** What a turn produced. */
export interface TurnOutput {
  readonly text: string
  readonly sessionId?: string
  readonly tokens?: NonNullable<Mission['tokens']>
  /** The channel's servers whose tools were not ready: the turn ran without them, and was told. */
  readonly toolsUnavailable?: readonly string[]
}

/** Runs one agent turn. */
export interface TurnEngine {
  run(input: TurnInput): Promise<TurnOutput>
  /**
   * Optional: wait until the servers a turn will use are ready (bounded),
   * called before the turn takes its place in the queue.
   */
  ready?(servers: readonly string[], signal: AbortSignal): Promise<void>
}

/** What the scheduler needs. */
export interface TurnSchedulerOptions {
  readonly service: WorkbenchService
  readonly engine: TurnEngine
  readonly prices: PriceGrid
  /** Where each channel's folder lives: `<dataDir>/channels/<id>/files`. */
  readonly dataDir: string
  /** The operator's log line (a skill left out of a prompt, its budget passed). */
  readonly warn?: (message: string) => void
  /** The instance's IANA time zone, for the date line of every prompt (default: the process's). */
  readonly timeZone?: string
  /** How many days a computer's capture is kept (machine-activity.ts). */
  readonly captureDays?: number
  /** The clock (tests). */
  readonly now?: () => Date
  /**
   * Whether a person still holds a role in the space (team instances): a turn
   * whose author no longer does is refused at its start and between its steps.
   * Absent (a solo workstation): never asked. Undefined: the role table, read again,
   * cannot say; nothing starts then (a broken file is no departure, but no proof either).
   */
  readonly authorHolds?: (subject: string) => Promise<boolean | undefined>
  /**
   * The space's policy of models by role (model-roles.ts, roles.json), read at
   * each turn. Absent: every step keeps its agent's model.
   */
  readonly modelRoles?: () => Promise<ModelRolesRead>
  /**
   * The team's memory an agent's turn reads (memory phase 1, PR 2): the notes the
   * base lets its reader read, the reader built by the host (memory/agent-reader.ts).
   * Absent: the space has no memory base, and the prompts carry none.
   */
  readonly memory?: (who: Agent, channel: Channel, asked: Message) => Promise<TurnMemory>
  /**
   * The personal connections (contract of 04/12, §5), when the space enforces them
   * (MNDT_PERSONAL_CONNECTIONS=1): of the turn's servers, those whose connection its
   * actor does not hold alive. The turn runs without them and carries missingConnection.
   * Absent: every server runs on the space's own account, as before.
   */
  readonly connections?: { readonly missing: (actor: string, servers: readonly string[]) => Promise<readonly string[]> }
  /** The waits before each new try at writing a turn's end that could not be written (tests). */
  readonly endRetryMs?: readonly number[]
  /** How long a turn waits for its actor's connections (tests); past it, they are not verified. */
  readonly connectionsWaitMs?: number
  /**
   * The secrets to mask in a turn's trace before it is written (traces.ts): the actor's own
   * keys, and those the process already holds. Called for every turn, an actor or none ('').
   * Absent: the key shapes alone are masked. Throwing: the trace keeps no content (each step
   * masked for every reader).
   */
  readonly traceKeys?: (actor: string) => Promise<readonly string[]>
  /**
   * Whether a server is known as the space's own account (a descriptor mounted for the space):
   * what it brings is the channel's to read. Absent, or false: the actor's alone (closed by default).
   */
  readonly spaceServer?: (server: string) => boolean
  /** Whether the turns' traces are kept (default: yes, under <dataDir>/traces). */
  readonly traces?: boolean
}

/** @param dataDir - the data root. @param channelId - the channel. @returns its folder. */
export function channelFolder(dataDir: string, channelId: string): string {
  return join(dataDir, 'channels', channelId, 'files')
}

/** One running turn, so a deletion or a removal can stop it. */
interface Running {
  readonly messageId: string
  readonly channelId: string
  readonly agentId: string
  /** The agent's handle as the turn started, for the cards it asks. */
  readonly agentHandle: string
  readonly controller: AbortController
}

/** @param read - what a turn read of the memory. @returns what its turn keeps of it: counts, never texts. */
export function memoryFields(read: TurnMemory | undefined): Partial<Pick<Turn, 'memoryRead' | 'memoryUnavailable'>> {
  if (read === undefined) return {}
  if ('unavailable' in read) return { memoryUnavailable: true }
  const byScope: Partial<Record<'person' | 'group' | 'company' | 'agent', number>> = {}
  for (const note of read.notes) byScope[note.scope] = (byScope[note.scope] ?? 0) + 1
  return { memoryRead: { count: read.notes.length, byScope } }
}

/** Runs the turns of mentions, one at a time, in the order asked. */
export class TurnScheduler {
  readonly #options: TurnSchedulerOptions
  /** The operator's log: where the engine's or a provider's own words go, never served. */
  readonly #log = (line: string): void => { this.#options.warn?.(line) }

  /** @returns what this agent's turn reads of the memory; a failure is « unavailable », said, never « nothing ». */
  async #memoryFor(who: Agent, channel: Channel, asked: Message): Promise<TurnMemory | undefined> {
    if (this.#options.memory === undefined) return undefined
    try {
      return await this.#options.memory(who, channel, asked)
    } catch (error) {
      this.#log(`mndt memory: a turn of @${who.handle} could not read the memory (${error instanceof Error ? error.name : 'error'})`)
      return { unavailable: true }
    }
  }

  /** The mark (its first moment) whose fallback was last said to the operator, by route: once per mark. */
  readonly #saidFallback = new Map<string, string>()

  /** Say to the operator, once per mark, that a route's steps go to its fallback, paid. */
  #sayFallback(name: string, from: ModelRoute, to: ModelRoute, marks: ReadonlyMap<string, { readonly since: string }>): void {
    const since = marks.get(routeKey(from))?.since ?? ''
    if (this.#saidFallback.get(name) === since) return
    this.#saidFallback.set(name, since)
    this.#log(`mndt: the route « ${name} » (${routeKey(from)}) is unreachable since ${since}: its steps are played on ${routeKey(to)}, at its price`)
  }

  /** @returns the agents whose advice could not be played now (the « peer » role's route marked, with no way round). */
  async unreachablePeers(): Promise<readonly string[]> {
    const marks = await this.#options.service.unreachableRoutes()
    if (marks.size === 0) return []
    const roles = this.#options.modelRoles === undefined ? undefined : await this.#options.modelRoles()
    const policy = roles?.ok === true ? roles.policy : NO_MODEL_ROLES
    const cut = (agent: Agent): boolean => {
      const on = playedOn(policy, 'peer', agent, route => marks.has(routeKey(route)))
      return on.unreachable === true || marks.has(routeKey(on))
    }
    return (await this.#options.service.listAgents(true)).filter(cut).map(agent => agent.id)
  }
  #queue: Promise<unknown> = Promise.resolve()
  readonly #pending = new Set<Promise<unknown>>()
  readonly #running = new Map<string, Running>()
  /** Turns waiting for their servers, before the queue: a stop reaches them too. */
  readonly #waiting = new Map<string, Running>()
  /** Every turn launched and not yet settled, wherever it is (waiting, queued, running). */
  readonly #launched = new Map<string, {
    readonly messageId: string
    readonly channelId: string
    readonly agentId: string
    /** The person whose message asked for it, when a person did: a stop reaches their turns when they leave. */
    readonly author?: string
    /** When it was launched (performance.now()): a departure stops only what was launched before its reading. */
    readonly launchedAt: number
  }>()
  /**
   * Turns stop() was called for: set by stop() itself, so a turn stopped while
   * waiting or queued never starts, whatever the cause (not only one the state shows).
   */
  readonly #stopped = new Set<string>()
  /** Per channel, the last turn's wait for its servers: a channel's turns keep their order. */
  readonly #gates = new Map<string, Promise<unknown>>()

  /** @param options - service, engine, prices and data folder. */
  constructor(options: TurnSchedulerOptions) {
    this.#options = options
  }

  /** @returns the turn running now, if any: its card requests belong to it. */
  current():
    | {
      readonly turnId: string
      readonly messageId: string
      readonly channelId: string
      /** The agent whose turn it is. */
      readonly agent: { readonly id: string; readonly handle: string }
    }
    | undefined {
    const [entry] = this.#running.entries()
    return entry === undefined
      ? undefined
      : {
        turnId: entry[0],
        messageId: entry[1].messageId,
        channelId: entry[1].channelId,
        agent: { id: entry[1].agentId, handle: entry[1].agentHandle },
      }
  }

  /**
   * A turn that threw past its own handling (a read before its `try`, the write of its end):
   * said to the operator's log, then its end written as failed, again a few times, unless it
   * already ended. Never thrown.
   * @param messageId - its message. @param turnId - the turn. @param error - what threw.
   */
  async #endUnrecorded(messageId: string, turnId: string, error: unknown): Promise<void> {
    const failed = turnFailure(error, this.#log, `turn ${turnId}: its end could not be written`)
    for (const wait of this.#options.endRetryMs ?? END_RETRY_MS) {
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
      try {
        const message = ((await this.#options.service.snapshot()).messages ?? []).find(candidate => candidate.id === messageId)
        const status = message?.turns?.find(candidate => candidate.id === turnId)?.status
        if (status !== 'queued' && status !== 'running') return
        await this.#options.service.updateTurn(messageId, turnId, {
          status: 'failed', reason: failed.reason, reasonKind: failed.kind, finishedAt: new Date().toISOString(),
        })
        return
      } catch (again: unknown) {
        this.#log(`mndt: turn ${turnId}: its end could not be written again (${again instanceof Error ? again.name : 'error'})`)
      }
    }
    this.#log(`mndt: turn ${turnId}: its end was never written; it reads « running » until a restart`)
  }

  /**
   * Queue the turns a message asks for.
   * @param message - the message just posted.
   */
  launch(message: Message): void {
    const channelId = message.channelId
    for (const turn of message.turns ?? []) {
      const author = message.author.kind === 'human' ? message.author.email.toLowerCase() : undefined
      this.#launched.set(turn.id, {
        messageId: message.id, channelId, agentId: turn.agentId, launchedAt: performance.now(), ...(author === undefined ? {} : { author }),
      })
      // The turn waits for its servers BEFORE the queue (it stays queued
      // meanwhile): a slow or broken connector delays its own channel's
      // turns, never the other channels'. A channel's turns keep their order:
      // each waits behind the previous one of the same channel, then takes
      // its place in the queue, ready or at the bound.
      const ready = (this.#gates.get(channelId) ?? Promise.resolve())
        .then(() => this.#ready(message.id, turn))
        .catch(() => undefined)
      this.#gates.set(channelId, ready)
      void ready.then(() => { if (this.#gates.get(channelId) === ready) this.#gates.delete(channelId) })
      const settle = (): void => { this.#launched.delete(turn.id); this.#stopped.delete(turn.id) }
      const next = ready.then(() => {
        // A turn whose end could not be written (its own read or write rejected): said to the
        // operator, and its end written again, never « running » on the screen until a restart.
        // Outside the queue: its tries never hold the next turns.
        const played = (): Promise<void> => this.#run(message.id, turn)
          .catch((error: unknown) => {
            const ending = this.#endUnrecorded(message.id, turn.id, error).finally(() => this.#pending.delete(ending))
            this.#pending.add(ending)
          })
          .finally(settle)
        const run = this.#queue.then(played, played)
        this.#queue = run.catch(() => undefined)
        return run
      })
      const tracked = next
        .catch(() => undefined)
        .finally(() => this.#pending.delete(tracked))
      this.#pending.add(tracked)
    }
  }

  /**
   * Stop the turns of a message (it was deleted), of an agent in a channel
   * (it left), of an agent everywhere (it was retired) or asked by a person
   * (they left the space): a running one is aborted, a queued one will not start.
   * @param filter - the message, the channel and the agent, the agent alone, or the author (only
   * what was launched before `before`, performance.now(): the role table was read then).
   * @returns how many turns were not yet settled and are now stopped.
   */
  stop(
    filter:
      | { readonly messageId: string }
      | { readonly channelId: string; readonly agentId: string }
      | { readonly agentId: string }
      | { readonly author: string; readonly before?: number },
  ): number {
    type Launched = {
      readonly messageId: string
      readonly channelId: string
      readonly agentId: string
      readonly author?: string
      readonly launchedAt?: number
    }
    const matches = (turn: Launched): boolean =>
      'messageId' in filter
        ? turn.messageId === filter.messageId
        : 'author' in filter
          ? turn.author !== undefined && turn.author === filter.author.toLowerCase()
            && (filter.before === undefined || (turn.launchedAt !== undefined && turn.launchedAt < filter.before))
          : 'channelId' in filter
            ? turn.channelId === filter.channelId && turn.agentId === filter.agentId
            : turn.agentId === filter.agentId
    // Marked first, in memory: a waiting or queued turn will not start, even
    // if the state does not show why.
    const marked = [...this.#launched].filter(([, turn]) => matches(turn)).map(([turnId]) => turnId)
    for (const turnId of marked) this.#stopped.add(turnId)
    for (const [turnId, running] of [...this.#running, ...this.#waiting]) {
      // A departure reaches a running turn by its launch alone (marked): never by its author alone.
      if (marked.includes(turnId) || (!('author' in filter) && matches(running))) running.controller.abort()
    }
    return marked.length
  }

  /**
   * A « en parallèle puis synthèse » turn: each worker in order (one engine at a
   * time), then the synthesis. Workers keep their connectors but not the cards
   * (« no-cards »): this mode gathers; an action is asked afterwards of one
   * agent. Before every call, its largest estimated cost is reserved against
   * the turn's bound, and the call itself is stopped at that bound, so a turn
   * costs at most maxEurPerTurn. A worker that cannot run is a skipped step,
   * named to the synthesis as a missing part. The synthesis reads the parts
   * as data, with no tool. Without a synthesis, the published text says so and
   * the parts stay in the steps, for the screen to present under each agent.
   * @param input - the turn, and the steps array it records into (kept by the
   * caller, so a stopped or failed turn still counts what it spent).
   */
  async #parallel(input: {
    readonly coordination: ParallelSynthesis
    readonly synthesizer: Agent
    readonly channel: Channel
    readonly message: Message
    readonly history: readonly Message[]
    readonly agents: readonly Agent[]
    readonly steps: TurnStep[]
    readonly signal: AbortSignal
    readonly call: StepCall
  }): Promise<{ output: TurnOutput; note?: string }> {
    const { coordination, synthesizer, channel, message, history, agents, steps, signal, call } = input
    const { service, prices } = this.#options
    const bound = coordination.maxEurPerTurn
    const parts: WorkerPart[] = []
    const missing: string[] = []
    const spent = (): number => steps.reduce((total, step) => total + (step.eur ?? 0), 0)
    /** @returns why a call of `who` with `prompt` would not fit under the bound, or undefined. */
    const overBound = (who: Agent, suffix: string, prompt: string): string | undefined => {
      const price = priceOf(prices, call.played(who, suffix))
      const reserved = price === undefined ? 0 : eurOf({ input: estimatedTokens(prompt), output: RESERVED_OUTPUT_TOKENS }, price)
      return spent() + reserved > bound ? `le coût du tour atteindrait sa borne (${bound} €)` : undefined
    }
    const stopped = (error: unknown): boolean => signal.aborted || (error instanceof Error && error.message === 'turn stopped')
    for (const [index, workerId] of coordination.workerIds.entries()) {
      const worker = agents.find(candidate =>
        candidate.id === workerId && candidate.retiredAt === undefined && channel.agents.includes(candidate.id))
      const name = worker === undefined ? workerId : `@${worker.handle}`
      // Each worker reads the memory as itself (its own agent's notes, the channel's, the company's).
      const workerMemory = worker === undefined ? undefined : await this.#memoryFor(worker, channel, message)
      traceNotes(call.trace, workerMemory, 'worker')
      const prompt = worker === undefined ? '' : `${turnPrompt(worker, channel, history, message, agents, await service.promptMarkOf(channel.id),
        await this.#skillsFor(worker), await this.unreachablePeers(), workerMemory)}\n\n${WORKER_FRAME}`
      const why = worker === undefined
        ? 'n’est plus un agent actif de ce canal'
        : ceilingRefusal(call.played(worker, `w${index + 1}`), prices, spentThisMonth((await service.snapshot()).messages ?? [], worker.id, new Date().toISOString()))
          ?? overBound(worker, `w${index + 1}`, prompt)
      if (worker === undefined || why !== undefined) {
        steps.push({ role: 'worker', agentId: workerId, verdict: 'skipped', notes: [why ?? 'indisponible'] })
        missing.push(`${name} (${why ?? 'indisponible'})`)
        continue
      }
      try {
        const answered = await call(worker, `w${index + 1}`, prompt, 'no-cards', bound - spent())
        const text = answered.output.text.trim()
        steps.push({
          role: 'worker', agentId: worker.id, ...playedFields(answered),
          ...(answered.output.tokens === undefined ? {} : { tokens: answered.output.tokens }),
          ...(answered.eur === undefined ? {} : { eur: answered.eur }),
          ...(text === '' ? { verdict: 'skipped' as const, notes: ['aucun texte'] } : { text: answered.output.text }),
        })
        if (text === '') missing.push(`${name} (aucun texte)`)
        else parts.push({ handle: worker.handle, text: answered.output.text })
      } catch (error) {
        // A stop is not the worker's failure: the step says the turn was stopped.
        if (stopped(error)) {
          steps.push({
            role: 'worker', agentId: worker.id, verdict: 'skipped', notes: ['tour arrêté'],
            ...usedWhenCut(error, priceOf(prices, call.played(worker, `w${index + 1}`))),
          })
          throw error
        }
        // The bound's sentence is the host's; anything else is said by its kind, its words to the log.
        const reason = turnFailure(error, this.#log, 'a worker step failed').reason
        const price = priceOf(prices, call.played(worker, `w${index + 1}`))
        steps.push({
          role: 'worker', agentId: worker.id, verdict: 'skipped', notes: [reason],
          // A call stopped at the bound still cost what it used.
          ...(error instanceof TurnBudgetReached
            ? { tokens: error.tokens, ...(price === undefined ? {} : { eur: eurOf(error.tokens, price) }) }
            : {}),
        })
        missing.push(`${name} (${reason})`)
      }
    }
    if (parts.length === 0) return { output: { text: `Aucune part n’a abouti : ${missing.join(' ; ')}.` } }
    const asIs = (reason: string): { output: TurnOutput; note: string } => ({
      output: { text: `Non synthétisé : ${reason}.` },
      note: `Les parts de ${parts.map(part => `@${part.handle}`).join(', ')} sont dans le détail du tour.`,
    })
    const mark = randomUUID().slice(0, 8)
    const prompt = synthesisPrompt(synthesizer, channel, message, parts, missing, mark, await service.promptMarkOf(channel.id))
    const refusal = ceilingRefusal(call.played(synthesizer, 's'), prices,
      spentThisMonth((await service.snapshot()).messages ?? [], synthesizer.id, new Date().toISOString()))
      ?? overBound(synthesizer, 's', prompt)
    if (refusal !== undefined) {
      steps.push({ role: 'synthesis', agentId: synthesizer.id, verdict: 'skipped', notes: [refusal] })
      return asIs(refusal)
    }
    try {
      const synthesis = await call(synthesizer, 's', prompt, 'none', bound - spent())
      steps.push({
        role: 'synthesis', agentId: synthesizer.id, ...playedFields(synthesis),
        ...(synthesis.output.tokens === undefined ? {} : { tokens: synthesis.output.tokens }),
        ...(synthesis.eur === undefined ? {} : { eur: synthesis.eur }),
      })
      if (synthesis.output.text.trim() === '') return asIs('la synthèse n’a produit aucun texte')
      return { output: synthesis.output }
    } catch (error) {
      if (stopped(error)) {
        steps.push({
          role: 'synthesis', agentId: synthesizer.id, verdict: 'skipped', notes: ['tour arrêté'],
          ...usedWhenCut(error, priceOf(prices, call.played(synthesizer, 's'))),
        })
        throw error
      }
      // Refused at the call itself (its route marked since, its fallback over a ceiling), or
      // stopped at the bound: the parts are not lost. A fixed sentence and its kind are served,
      // the refusal's own words go to the operator's log.
      if (!(error instanceof Refusal)) throw error
      const failureKind = error instanceof TurnBudgetReached ? 'budget' : 'refused'
      const said = SYNTHESIS_NOT_RUN[failureKind]
      this.#log(`mndt: the synthesis step was not run (${failureKind}): ${error.message}`)
      const price = error instanceof TurnBudgetReached ? priceOf(prices, call.played(synthesizer, 's')) : undefined
      steps.push({
        role: 'synthesis', agentId: synthesizer.id, verdict: 'skipped', notes: [said], failureKind,
        ...(error instanceof TurnBudgetReached
          ? { tokens: error.tokens, ...(price === undefined ? {} : { eur: eurOf(error.tokens, price) }) }
          : {}),
      })
      return asIs(said)
    }
  }

  /**
   * The help an agent asked its peers during its turn (ask_peers), run by the
   * host once the agent ended: each peer answers alone, with NO tool, from its
   * own framing, the channel's context and the request (never the discussion
   * nor the other advice); the asker then reads the advices without their
   * authors, with its usual tools, and closes on a verdict. A second round, on
   * a fact still disputed, at most. Everything counts for the asker, under the
   * help's own cost bound, reserved before each call. A person who answers in
   * the thread meanwhile ends it there.
   * @param input - the turn, its asker, and the recorded help.
   * @returns the text to publish and what the help cost.
   */
  async #help(input: {
    readonly messageId: string
    readonly turnId: string
    readonly asker: Agent
    readonly channel: Channel
    readonly prompt: string
    readonly first: string
    readonly agents: readonly Agent[]
    readonly asked: TurnHelp
    readonly signal: AbortSignal
    readonly call: StepCall
  }): Promise<{ text?: string; eur: number }> {
    const { messageId, turnId, asker, channel, prompt, first, agents, asked, signal, call } = input
    const { service, prices } = this.#options
    let help: TurnHelp = { ...asked, state: 'advising' }
    let other = 0
    const save = async (): Promise<void> => { await service.updateTurn(messageId, turnId, { help }) }
    const spent = (): number => help.advices.reduce((total, advice) => total + (advice.eur ?? 0), 0) + other
    const overCap = (who: Agent, suffix: string, text: string): string | undefined => {
      const price = priceOf(prices, call.played(who, suffix))
      const reserved = price === undefined ? 0 : eurOf({ input: estimatedTokens(text), output: RESERVED_OUTPUT_TOKENS }, price)
      return spent() + reserved > help.capEur ? `le coût de l’entraide atteindrait sa borne (${help.capEur} €)` : undefined
    }
    // Every call of the help is the asker's: its own ceiling, with what the help already spent.
    const askerCeiling = async (): Promise<string | undefined> =>
      ceilingRefusal(call.played(asker, 'hr1'), prices, spentThisMonth((await service.snapshot()).messages ?? [], asker.id, new Date().toISOString()) + spent())
    const closedBy = async (): Promise<{ by: string; at: string } | undefined> => {
      const reply = ((await service.snapshot()).messages ?? []).find(candidate =>
        candidate.channelId === channel.id && candidate.replyTo === messageId && candidate.author.kind === 'human'
        && candidate.deletedAt === undefined && candidate.createdAt >= help.askedAt)
      return reply?.author.kind === 'human' ? { by: reply.author.email, at: reply.createdAt } : undefined
    }
    const stopped = (error: unknown): boolean => signal.aborted || (error instanceof Error && error.message === 'turn stopped')
    // The slots, in an order drawn here: A is not « the first one named ».
    const named = randomUUID().charCodeAt(0) % 2 === 0 ? [...help.peerIds] : [...help.peerIds].reverse()
    const slots = named.map((peerId, index) => ({ slot: (index === 0 ? 'A' : 'B') as 'A' | 'B', peerId }))
    // A person answered in the thread: the help ends there, and the asker
    // publishes nothing (no reading after it, no text beside the person's).
    const close = async (by: { by: string; at: string }): Promise<{ text?: string; eur: number }> => {
      const { escalation: _none, ...rest } = help
      help = { ...rest, state: 'done', closedBy: by, eur: spent() }
      await save()
      return { eur: spent() }
    }
    /** @param result - what the help would publish. @returns it, unless a person answered meanwhile. */
    const unlessClosed = async (result: { text: string; eur: number }): Promise<{ text?: string; eur: number }> => {
      const by = await closedBy()
      return by === undefined ? result : close(by)
    }
    /** One round of advices. @returns a person who closed the help meanwhile, if any. */
    const round = async (index: 1 | 2, disputed?: string): Promise<{ by: string; at: string } | undefined> => {
      await save()
      for (const { slot, peerId } of slots) {
        const by = await closedBy()
        if (by !== undefined) return by
        const peer = agents.find(candidate =>
          candidate.id === peerId && candidate.retiredAt === undefined && channel.agents.includes(candidate.id))
        if (peer === undefined) {
          help = { ...help, skipped: [...help.skipped, { slot, agentId: peerId, reason: 'n’est plus un agent actif de ce canal', reasonKind: 'stale' }] }
          continue
        }
        const channelMark = await service.promptMarkOf(channel.id)
        const text = helpPeerPrompt(peer, channel, help.request, disputed, undefined, channelMark, await this.#skillsFor(peer))
        const why = await askerCeiling() ?? overCap(peer, `h${index}${slot.toLowerCase()}`, text)
        if (why !== undefined) {
          help = { ...help, skipped: [...help.skipped, { slot, agentId: peer.id, reason: why, reasonKind: 'refused' }] }
          continue
        }
        try {
          const answered = await call(peer, `h${index}${slot.toLowerCase()}`, text, 'none', help.capEur - spent())
          const said = answered.output.text.trim()
          if (said === '') {
            other += answered.eur ?? 0
            help = { ...help, skipped: [...help.skipped, { slot, agentId: peer.id, reason: 'aucun texte', reasonKind: 'no-answer' }] }
          } else {
            help = {
              ...help,
              advices: [...help.advices, {
                slot, round: index, text: said, agentId: peer.id, model: answered.model,
                ...(answered.eur === undefined ? {} : { eur: answered.eur }),
                ...(answered.output.tokens === undefined ? {} : { tokens: answered.output.tokens }),
              }],
            }
          }
        } catch (error) {
          const price = priceOf(prices, call.played(peer, `h${index}${slot.toLowerCase()}`))
          if (stopped(error)) {
            other += usedWhenCut(error, price).eur ?? 0
            help = { ...help, state: 'done', skipped: [...help.skipped, { slot, agentId: peer.id, reason: 'tour arrêté', reasonKind: 'cancelled' }], eur: spent() }
            await save()
            throw error
          }
          if (error instanceof TurnBudgetReached && price !== undefined) other += eurOf(error.tokens, price)
          const failed = turnFailure(error, this.#log, 'a peer\'s advice failed')
          help = { ...help, skipped: [...help.skipped, { slot, agentId: peer.id, reason: failed.reason, reasonKind: failed.kind }] }
        }
        await save()
      }
      return undefined
    }
    const escalate = async (question: string, body: string, disputed?: string): Promise<{ text?: string; eur: number }> => {
      const by = await closedBy()
      if (by !== undefined) return close(by)
      // Only what the advices add to the question: their count, a remaining
      // disagreement. Without an advice, nothing: the question says it all, and
      // the peers without an advice are served by kind (skipped[].reasonKind).
      const parts = [
        ...(help.advices.length === 0 ? [] : [`Avis reçus : ${help.advices.length}.`]),
        ...(disputed === undefined ? [] : [sentence(`Désaccord restant : ${disputed}`)]),
      ]
      const summary = parts.length === 0 ? undefined : parts.join(' ')
      help = { ...help, state: 'done', escalation: { question, ...(summary === undefined ? {} : { summary }), at: new Date().toISOString() }, eur: spent() }
      await save()
      // The question is the escalation's (shown under the message), never repeated in the text.
      return { text: body, eur: spent() }
    }
    const firstClose = await round(1)
    if (firstClose !== undefined) return close(firstClose)
    if (help.advices.length === 0) return escalate(help.request.blocker, `${first}\n\nAucun avis n’a abouti.`)
    /** The asker's reading of the advices so far. */
    type Reading = ReturnType<typeof parseHelpReading> | { refused: string } | { closed: { by: string; at: string } }
    const read = async (index: 1 | 2): Promise<Reading> => {
      const by = await closedBy()
      if (by !== undefined) return { closed: by }
      help = { ...help, state: 'reading' }
      await save()
      const text = helpReadingPrompt(prompt, help.request, help.advices,
        index === 1 && help.request.need === 'fact' && help.advices.length === 2)
      const why = await askerCeiling() ?? overCap(asker, `hr${index}`, text)
      if (why !== undefined) return { refused: why }
      try {
        const read = await call(asker, `hr${index}`, text, 'all', help.capEur - spent())
        other += read.eur ?? 0
        return parseHelpReading(read.output.text)
      } catch (error) {
        const price = priceOf(prices, call.played(asker, `hr${index}`))
        if (stopped(error)) {
          other += usedWhenCut(error, price).eur ?? 0
          help = { ...help, eur: spent() }
          await save()
          throw error
        }
        if (error instanceof TurnBudgetReached && price !== undefined) other += eurOf(error.tokens, price)
        return { refused: turnFailure(error, this.#log, 'a help reading failed').reason }
      }
    }
    let parsed = await read(1)
    if ('closed' in parsed) return close(parsed.closed)
    if ('refused' in parsed) return escalate(help.request.blocker, `${first}\n\nLecture des avis impossible (${reasonKind(parsed.refused)}).`)
    if (parsed.disputed !== undefined && help.request.need === 'fact' && help.advices.length === 2) {
      const disputed = parsed.disputed
      const secondClose = await round(2, disputed)
      if (secondClose !== undefined) return close(secondClose)
      const again = await read(2)
      if ('closed' in again) return close(again.closed)
      if ('refused' in again) return escalate(help.request.blocker, parsed.body, disputed)
      parsed = again
    }
    let reading = parsed.reading
    // « card » is checked, never taken on trust: a card of this asker, in this
    // thread, since the help was asked.
    if (reading.verdict === 'card') {
      const filed = (await service.snapshot()).approvals.some(card =>
        card.messageId === messageId && card.requestedByAgent?.id === asker.id && card.requestedAt >= help.askedAt)
      if (!filed) reading = { ...reading, verdict: 'escalate', why: `${reading.why} (aucune carte posée)`.trim() }
    }
    help = { ...help, reading }
    if (reading.verdict === 'escalate') return escalate(parsed.question ?? help.request.blocker, parsed.body, parsed.disputed)
    const done = await unlessClosed({ text: parsed.body, eur: spent() })
    if (done.text === undefined) return done
    help = { ...help, state: 'done', eur: spent() }
    await save()
    return done
  }

  /**
   * A « conseil » turn (its chair's): the chair frames a question and options
   * (the host adds « aucune de ces options »); each member takes a position
   * ALONE; each critiques the others without their names and gives a final
   * choice; then a vote on the options' indexes, or a synthesizer (not a
   * member) decides. No member has a tool. A tie, a lost quorum (fewer than
   * two positions counted), « none of these » or a synthesis that cannot
   * decide escalates to the people. Each call counts for the agent who made
   * it, under the turn's cost bound, reserved before each call.
   * @param input - the turn, its coordination and the chair.
   * @returns the text to publish and what the council cost.
   */
  async #council(input: {
    readonly messageId: string
    readonly turnId: string
    readonly coordination: Council
    readonly chair: Agent
    readonly channel: Channel
    readonly message: Message
    readonly agents: readonly Agent[]
    readonly signal: AbortSignal
    readonly call: StepCall
  }): Promise<{ text: string; eur: number }> {
    const { messageId, turnId, coordination, chair, channel, message, agents, signal, call } = input
    const { service, prices } = this.#options
    let council: TurnCouncil = {
      state: 'deliberating', question: '', options: [], positions: [], critiques: [], dissent: [],
      capEur: coordination.maxEurPerTurn, skipped: [], startedAt: new Date().toISOString(),
    }
    const save = async (): Promise<void> => { await service.updateTurn(messageId, turnId, { council }) }
    const spent = (): number => [
      ...(council.framing === undefined ? [] : [council.framing]), ...council.positions, ...council.critiques,
      ...(council.decision?.kind === 'synthesis' ? [council.decision] : []), ...council.skipped,
    ].reduce((total, entry) => total + (entry.eur ?? 0), 0)
    const stopped = (error: unknown): boolean => signal.aborted || (error instanceof Error && error.message === 'turn stopped')
    /** One call with no tool, bounded. @returns its text and cost, or why it could not be made. */
    /** What a call that could not give its part consumed, for its agent: recorded on its skipped entry. */
    type Refused = { refused: string; eur?: number }
    const run = async (who: Agent, suffix: string, text: string): Promise<{ text: string; cost: CouncilCost } | Refused> => {
      const price = priceOf(prices, call.played(who, suffix))
      const reserved = price === undefined ? 0 : eurOf({ input: estimatedTokens(text), output: RESERVED_OUTPUT_TOKENS }, price)
      if (spent() + reserved > council.capEur) return { refused: `le coût du tour atteindrait sa borne (${council.capEur} €)` }
      const monthly = spentThisMonth((await service.snapshot()).messages ?? [], who.id, new Date().toISOString())
      const ceiling = ceilingRefusal(call.played(who, suffix), prices, monthly)
      if (ceiling !== undefined) return { refused: ceiling }
      try {
        const answered = await call(who, suffix, text, 'none', council.capEur - spent())
        return {
          text: answered.output.text.trim(),
          cost: {
            agentId: who.id, model: answered.model,
            ...(answered.eur === undefined ? {} : { eur: answered.eur }),
            ...(answered.output.tokens === undefined ? {} : { tokens: answered.output.tokens }),
          },
        }
      } catch (error) {
        if (stopped(error)) {
          // What it used counts for its agent, by its slot as any other call of a member.
          const slot = /^c[pc]([a-d])$/.exec(suffix)?.[1]?.toUpperCase() as CouncilSlot | undefined
          const { eur } = usedWhenCut(error, price)
          skip(who, { refused: 'tour arrêté', ...(eur === undefined ? {} : { eur }) }, slot)
          await save()
          throw error
        }
        const reason = turnFailure(error, this.#log, 'a council call failed').reason
        return error instanceof TurnBudgetReached && price !== undefined
          ? { refused: reason, eur: eurOf(error.tokens, price) }
          : { refused: reason }
      }
    }
    /** @param who - the agent. @param refused - why its call gave no part. @param slot - its slot, if any. */
    const skip = (who: Agent, refused: Refused, slot?: CouncilSlot): void => {
      council = {
        ...council,
        skipped: [...council.skipped, {
          ...(slot === undefined ? {} : { slot }), agentId: who.id, reason: refused.refused,
          ...(refused.eur === undefined ? {} : { eur: refused.eur }),
        }],
      }
    }
    const escalate = async (question: string, why: string, body: string): Promise<{ text: string; eur: number }> => {
      const summary = [
        sentence(`Question : ${council.question === '' ? question : council.question}`),
        sentence(`Pourquoi : ${why}`),
        `Positions comptées : ${council.positions.filter(p => p.choice !== undefined).length}.`,
        ...(council.decision?.kind === 'vote' ? [`Décompte : ${Object.entries(council.decision.tally).map(([k, n]) => `option ${k} : ${n}`).join(', ')}.`] : []),
        ...(council.critiques.length === 0 ? [] : [sentence(`Critiques : ${council.critiques.map(c => `${c.slot} : ${unended(c.text.replace(/\s+/g, ' ').slice(0, 200))}`).join(' / ')}`)]),
      ].join(' ')
      council = { ...council, state: 'done', escalation: { question, summary, at: new Date().toISOString() }, eur: spent() }
      await save()
      // The question is the escalation's (shown under the message), never repeated in the text.
      return { text: body, eur: spent() }
    }
    // 1. The chair frames the question; the host adds « none of these ».
    await save()
    const framed = await run(chair, 'cf', councilFramingPrompt(chair, channel, message))
    if ('refused' in framed) {
      skip(chair, framed)
      return escalate(withoutMentions(message.text), `cadrage impossible (${reasonKind(framed.refused)})`, 'Le conseil n’a pas pu être cadré.')
    }
    const frame = parseFraming(framed.text)
    // What the chair framed, as people read it: the question and its options, never its JSON line.
    const framedText = frame === undefined ? framed.text
      : [lastJsonLine(framed.text)?.body ?? '', `Question : ${frame.question}`, ...frame.options.map((option, index) => `${index + 1}. ${option}`)]
        .filter(line => line !== '').join('\n')
    council = { ...council, framing: { text: framedText, ...framed.cost } }
    if (frame === undefined) return escalate(withoutMentions(message.text), 'cadrage illisible', 'Le conseil n’a pas pu être cadré.')
    council = { ...council, question: frame.question, options: [...frame.options, NONE_OF_THESE] }
    await save()
    // 2. The members, in slots drawn here: A is not necessarily the chair.
    const active = coordination.memberIds.flatMap((memberId) => {
      const member = agents.find(a => a.id === memberId && a.retiredAt === undefined && channel.agents.includes(a.id))
      if (member === undefined) council = { ...council, skipped: [...council.skipped, { agentId: memberId, reason: 'n’est plus un agent actif de ce canal' }] }
      return member === undefined ? [] : [member]
    })
    const order = active.map(member => ({ member, key: randomUUID() }))
      .sort((a, b) => a.key.localeCompare(b.key)).map(entry => entry.member)
    const slots = order.map((member, index) => ({ slot: (['A', 'B', 'C', 'D'] as const)[index] as CouncilSlot, member }))
    const valid = (choice: unknown): number | undefined =>
      typeof choice === 'number' && Number.isInteger(choice) && choice >= 1 && choice <= council.options.length ? choice : undefined
    for (const { slot, member } of slots) {
      const skills = await this.#skillsFor(member)
      const positioned = await run(member, `cp${slot.toLowerCase()}`, councilPositionPrompt(member, channel, council.question, council.options, undefined, await service.promptMarkOf(channel.id), skills))
      if ('refused' in positioned) {
        skip(member, positioned, slot)
      } else {
        const parsed = lastJsonLine(positioned.text)
        const choice = valid(parsed?.value.choice)
        council = {
          ...council,
          positions: [...council.positions, {
            slot, text: parsed?.body || positioned.text, ...(choice === undefined ? {} : { choice }), ...positioned.cost,
          }],
          ...(choice === undefined ? { skipped: [...council.skipped, { slot, agentId: member.id, reason: 'choix illisible' }] } : {}),
        }
      }
      await save()
    }
    const counted = council.positions.filter(position => position.choice !== undefined)
    if (counted.length < 2) return escalate(council.question, 'quorum manqué (moins de deux positions comptées)', 'Le conseil n’a pas réuni assez de positions.')
    // 3. Each counted member critiques the others, without their names, and chooses again.
    council = { ...council, state: 'critiquing' }
    await save()
    for (const own of counted) {
      const member = slots.find(entry => entry.slot === own.slot)?.member
      if (member === undefined) continue
      const others = counted.filter(other => other.slot !== own.slot).map(other => ({ slot: other.slot, text: other.text }))
      const critiqueSkills = await this.#skillsFor(member)
      const critiqued = await run(member, `cc${own.slot.toLowerCase()}`,
        councilCritiquePrompt(member, channel, council.question, council.options, own, others, undefined, critiqueSkills))
      if ('refused' in critiqued) {
        skip(member, critiqued, own.slot)
      } else {
        const parsed = lastJsonLine(critiqued.text)
        const about = Array.isArray(parsed?.value.about)
          ? (parsed.value.about as unknown[]).filter((s): s is CouncilSlot => others.some(o => o.slot === s))
          : []
        const choice = valid(parsed?.value.choice)
        council = {
          ...council,
          critiques: [...council.critiques, {
            slot: own.slot, about: about.length === 0 ? others.map(o => o.slot) : about, text: parsed?.body || critiqued.text,
            ...(choice === undefined ? {} : { choice }), ...critiqued.cost,
          }],
        }
      }
      await save()
    }
    // 4. The decision. A member's final choice is its critique's, else its position's.
    council = { ...council, state: 'deciding' }
    await save()
    const finalOf = (slot: CouncilSlot): number | undefined =>
      council.critiques.find(c => c.slot === slot)?.choice ?? council.positions.find(p => p.slot === slot)?.choice
    const none = council.options.length
    if (coordination.decision === 'vote') {
      const tally: Record<string, number> = {}
      for (const position of counted) {
        const choice = finalOf(position.slot)
        if (choice !== undefined) tally[String(choice)] = (tally[String(choice)] ?? 0) + 1
      }
      const top = Math.max(...Object.values(tally))
      const votes = Object.values(tally).reduce((sum, n) => sum + n, 0)
      const leaders = Object.entries(tally).filter(([, n]) => n === top).map(([k]) => Number(k))
      // An absolute majority, more than half of the votes counted: a 2-1-1 out of 4 does not decide.
      if (leaders.length !== 1 || top * 2 <= votes) {
        council = { ...council, decision: { kind: 'vote', tally } }
        return escalate(council.question, leaders.length !== 1 ? 'égalité' : 'pas de majorité', 'Le conseil est partagé.')
      }
      const chosen = leaders[0] as number
      council = { ...council, decision: { kind: 'vote', tally, chosen } }
      if (chosen === none) return escalate(council.question, `vote majoritaire sur « ${NONE_OF_THESE} »`, 'Aucune option ne convient au conseil.')
      const dissent = counted.filter(p => finalOf(p.slot) !== chosen).map(p => ({ slot: p.slot }))
      council = { ...council, dissent, state: 'done', eur: spent() }
      await save()
      const count = Object.entries(tally).map(([k, n]) => `option ${k} : ${n}`).join(', ')
      return {
        text: `Décision du conseil (vote) : option ${chosen}, « ${council.options[chosen - 1] ?? ''} ». Décompte : ${count}. ${dissent.length === 0 ? 'Unanime.' : `Ne suivent pas : ${dissent.map(d => d.slot).join(', ')}.`}`,
        eur: spent(),
      }
    }
    const synthesizer = agents.find(a => a.id === coordination.synthesizerId && a.retiredAt === undefined && channel.agents.includes(a.id))
    if (synthesizer === undefined) return escalate(council.question, 'le synthétiseur n’est plus un agent actif de ce canal', 'Le conseil n’a pas pu trancher.')
    const decided = await run(synthesizer, 'cs', councilSynthesisPrompt(synthesizer, channel, council.question, council.options,
      council.positions.map(p => ({ slot: p.slot, text: p.text })), council.critiques.map(c => ({ slot: c.slot, text: c.text })),
      undefined, await service.promptMarkOf(channel.id)))
    if ('refused' in decided) {
      skip(synthesizer, decided)
      return escalate(council.question, `synthèse impossible (${reasonKind(decided.refused)})`, 'Le conseil n’a pas pu trancher.')
    }
    const parsed = lastJsonLine(decided.text)
    const chosen = valid(parsed?.value.chosen)
    const body = parsed?.body || decided.text
    council = { ...council, decision: { kind: 'synthesis', text: body, ...(chosen === undefined ? {} : { chosen }), ...decided.cost } }
    if (chosen === undefined) return escalate(council.question, 'la synthèse ne tranche pas', body)
    if (chosen === none) return escalate(council.question, `synthèse sur « ${NONE_OF_THESE} »`, body)
    // The dissent the synthesizer names, kept to the slots that exist.
    const dissent = Array.isArray(parsed?.value.dissent)
      ? (parsed.value.dissent as unknown[]).flatMap((entry) => {
        const item = entry as { slot?: unknown; why?: unknown }
        return counted.some(p => p.slot === item.slot)
          ? [{ slot: item.slot as CouncilSlot, ...(typeof item.why === 'string' && item.why.trim() !== '' ? { why: item.why.trim() } : {}) }]
          : []
      })
      : []
    council = { ...council, dissent, state: 'done', eur: spent() }
    await save()
    return { text: body, eur: spent() }
  }

  /**
   * @param agent - an agent.
   * @returns the skills its prompt carries, from the library, within the
   * per-turn budget; one left out is said in the operator's log.
   */
  async #skillsFor(agent: Agent): Promise<Skill[]> {
    if ((agent.skills ?? []).length === 0) return []
    const { kept, dropped } = skillsOf(agent, (await this.#options.service.snapshot()).skills ?? [])
    if (dropped.length > 0) {
      this.#options.warn?.(`mndt: @${agent.handle}'s skills ${dropped.join(', ')} left out of its prompt (no longer in the library, or past the per-turn budget)`)
    }
    return kept
  }

  /** @returns once every queued turn has settled (for tests and shutdown). */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.all([...this.#pending])
  }

  /**
   * Why a turn may no longer go on: its message deleted, its agent gone.
   * @param messageId - the mentioning message.
   * @param agentId - the agent.
   * @returns the reason, or undefined while it may go on.
   */
  /**
   * Wait until the servers this turn will use are ready, if the engine can
   * tell; a stop (message deleted, agent gone) ends the wait at once, and the
   * run then cancels the turn as usual.
   * @param messageId - the message.
   * @param turn - the turn.
   */
  async #ready(messageId: string, turn: Turn): Promise<void> {
    const { service, engine } = this.#options
    if (engine.ready === undefined) return
    const message = await service.message(messageId)
    const channel = message === undefined ? undefined : await service.channel(message.channelId)
    const agent = await service.agent(turn.agentId)
    if (message === undefined || channel === undefined || agent === undefined) return
    // The agent's own servers; a synthesizer's workers use theirs too.
    const workers = channel.coordination?.mode === 'parallel-synthesis' && channel.coordination.synthesizerId === agent.id
      ? await Promise.all(channel.coordination.workerIds.map(id => service.agent(id)))
      : []
    const servers = [...new Set([agent, ...workers].flatMap(who => who === undefined ? [] : turnServers(who, channel)))]
    const controller = new AbortController()
    this.#waiting.set(turn.id, { messageId, channelId: channel.id, agentId: agent.id, agentHandle: agent.handle, controller })
    try {
      await engine.ready(servers, controller.signal)
    } finally {
      this.#waiting.delete(turn.id)
    }
  }

  async #stale(
    messageId: string,
    agentId: string,
    starting = false,
  ): Promise<{ message?: Message; channel?: Channel; reason?: string }> {
    const { service } = this.#options
    const message = await service.message(messageId)
    if (message === undefined || message.deletedAt !== undefined)
      return { reason: 'Message supprimé par son auteur.' }
    const channel = await service.channel(message.channelId)
    if (channel === undefined || !channel.agents.includes(agentId)) {
      return { message, reason: 'L’agent a quitté le canal.' }
    }
    // Its author left the space (the role table no longer names them): nothing
    // more starts for them, and a turn of theirs stops at its next step. Roles that
    // cannot be read: nothing starts, but nothing running is stopped either.
    const { authorHolds } = this.#options
    if (message.author.kind === 'human' && authorHolds !== undefined) {
      const holds = await authorHolds(message.author.email)
      if (holds === undefined && starting) return { message, reason: ROLES_UNREADABLE }
      if (holds === false) return { message, reason: 'Son auteur n’a plus accès à cet espace.' }
    }
    return { message, channel }
  }

  /**
   * Run one turn to its end, whatever happens: it always settles with a status.
   * @param messageId - the mentioning message.
   * @param turn - the queued turn.
   */
  async #run(messageId: string, turn: Turn): Promise<void> {
    const { service, engine, prices, dataDir } = this.#options
    // The steps of a coordinated turn as they are done: a turn stopped or failed
    // midway still records them, and what they cost counts on each agent's ceiling.
    let live: TurnStep[] | undefined
    const spentSoFar = (): Partial<Pick<Turn, 'steps' | 'eur' | 'tokens'>> => {
      if (live === undefined || live.length === 0) return {}
      const eur = sumEur(live)
      const tokens = sumTokens(live)
      return { steps: [...live], ...(eur === undefined ? {} : { eur }), ...(tokens === undefined ? {} : { tokens }) }
    }
    // What every call of the turn used, the one a stop cut included: a stopped turn without steps records it.
    const paidCalls: Pick<TurnStep, 'tokens' | 'eur'>[] = []
    const stoppedSoFar = (): Partial<Pick<Turn, 'steps' | 'eur' | 'tokens'>> => {
      if (live !== undefined && live.length > 0) return spentSoFar()
      const calls = paidCalls as TurnStep[]
      const eur = sumEur(calls)
      const tokens = sumTokens(calls)
      return { ...(eur === undefined ? {} : { eur }), ...(tokens === undefined ? {} : { tokens }) }
    }
    // The routes a step found unreachable and left for their fallback.
    const fell = new Set<string>()
    const fellSoFar = (): Partial<Pick<Turn, 'fallbackFrom'>> => (fell.size === 0 ? {} : { fallbackFrom: [...fell] })
    // What its agent read of the memory, once read (counts, never texts).
    let remembered: TurnMemory | undefined
    // Its trace while it runs (traces.ts): written once, at its end.
    let trace: TurnTrace | undefined
    /**
     * Keep its trace, once, whatever its end. A write that fails is said without
     * content and never fails the turn.
     * @param finishedAt - its end. @returns how many steps the state learns.
     */
    const keepTrace = async (finishedAt: string): Promise<Partial<Pick<Turn, 'traceSteps' | 'traceHidden' | 'traceReasoningKinds'>>> => {
      const held = trace
      trace = undefined
      if (held === undefined) return {}
      liveTraceEnd(turn.id)
      const kept = held.finish(finishedAt)
      if (kept.steps.length === 0) return {}
      try {
        await writeTrace(tracesFolder(dataDir), kept)
        // Its message deleted (or its channel gone) while it ran: a deletion drops the traces
        // after marking the message, so checking AFTER the write leaves no window between the
        // two: whichever comes last removes the file.
        const still = await service.message(messageId)
        const channelKept = await service.channel(channel.id)
        if (still === undefined || still.deletedAt !== undefined || channelKept === undefined) {
          await dropTraces(tracesFolder(dataDir), channel.id, [turn.id])
          return {}
        }
      } catch (error) {
        this.#log(`mndt: trace of turn ${turn.id} not kept (${error instanceof Error ? error.name : 'error'})`)
        return {}
      }
      // The steps of the help and of the council are counted apart: until revealed, the count
      // served leaves them out (servedMessage), as the trace's route does.
      const hidden = hiddenCounts(kept)
      const reasoning = reasoningKinds(kept)
      return {
        traceSteps: kept.steps.length,
        ...(hidden.help + hidden.council + hidden.both === 0 ? {} : { traceHidden: hidden }),
        ...(reasoning.length === 0 ? {} : { traceReasoningKinds: reasoning }),
      }
    }
    /** @returns the tools refused during the turn (taken once: the turn settles once). */
    const refusedSoFar = (): Partial<Pick<Turn, 'toolRefusals'>> => {
      const refused = takeToolRefusals(turn.id)
      return refused.length === 0 ? {} : { toolRefusals: refused }
    }
    // Whose computer its tools act on, once it runs.
    let ran: { readonly actor: string; readonly channelId: string } | undefined
    /** Keep what the turn did on its actor's computer (taken once, whatever its end), before the turn is written. */
    const keepMachine = async (): Promise<void> => {
      if (ran === undefined) return
      await settleMachineActivity(service, dataDir, { id: turn.id, ...ran }, {
        now: (this.#options.now ?? (() => new Date()))(), days: this.#options.captureDays, log: this.#log,
      })
    }
    /** @param reason - the host's sentence. @param kind - its kind: a stop, or a turn gone stale. */
    const cancel = async (reason: string, kind: TurnFailureKind = 'cancelled'): Promise<void> => {
      // Its message deleted, or its agent gone: nothing of it is kept.
      const finishedAt = new Date().toISOString()
      let traced: Partial<Pick<Turn, 'traceSteps' | 'traceHidden' | 'traceReasoningKinds'>> = {}
      if (kind === 'stale') {
        takeMachineActivity(turn.id)
        trace = undefined
        liveTraceEnd(turn.id)
      } else {
        await keepMachine()
        traced = await keepTrace(finishedAt)
      }
      await service.updateTurn(messageId, turn.id, {
        status: 'cancelled',
        reason,
        reasonKind: kind,
        finishedAt,
        ...traced,
        ...stoppedSoFar(),
        ...refusedSoFar(),
        ...fellSoFar(),
        ...memoryFields(remembered),
      })
    }
    const before = await this.#stale(messageId, turn.agentId, true)
    if (
      before.reason !== undefined ||
      before.message === undefined ||
      before.channel === undefined
    ) {
      await cancel(before.reason ?? 'Tour impossible.', 'stale')
      return
    }
    const { message, channel } = before
    const agent = await service.agent(turn.agentId)
    if (agent === undefined || agent.retiredAt !== undefined) {
      await cancel('Cet agent a été retiré.', 'stale')
      return
    }
    const now = new Date().toISOString()
    // Loaded once: the reading below is synchronous (service.publishedSpendNow).
    await service.snapshot()
    // What was spent, plus what its turns and task runs in flight reserved, read and its
    // estimate reserved in one step (spend-reservations.ts reserveWithin): never two passing
    // on one reading. Its estimate: never more than what remains.
    const held = reserveWithin(agent.id, () => service.publishedSpendNow(agent.id, now), (spent) => {
      const refused = ceilingRefusal(agent, prices, spent)
      return refused !== undefined ? { refused } : { eur: Math.min(TURN_RESERVE_EUR, Math.max(0, agent.eurPerMonth - spent)) }
    })
    if ('refused' in held) {
      await service.updateTurn(messageId, turn.id, {
        status: 'refused',
        reason: held.refused,
        reasonKind: 'refused',
        finishedAt: now,
      })
      await service.reply(channel.id, messageId, { kind: 'system' }, held.refused)
      return
    }
    const release = held.release
    const ownReserve = held.eur
    // Stopped while it waited or was queued: it does not start. Checked with no
    // await before it is registered as running, so no stop() falls in between.
    if (this.#stopped.has(turn.id)) {
      release()
      await cancel('Tour arrêté avant son départ.')
      return
    }
    const controller = new AbortController()
    this.#running.set(turn.id, {
      messageId,
      channelId: channel.id,
      agentId: agent.id,
      agentHandle: agent.handle,
      controller,
    })
    // From its reservation on, every exit goes through the `finally` below: the reservation is
    // always released, and a failure before the engine (the connections, the turn's own write,
    // the trace's keys) ends the turn failed, never « running » for ever (C on 25b1a3698e).
    // What this turn's calls cost so far, by agent: not yet in the messages.
    const paid = new Map<string, number>()
    try {
      const actor = message.author.kind === 'human' ? message.author.email : ''
      if (actor !== '') ran = { actor, channelId: channel.id }
      // The actor's connections, three cases (C on 043416fc51): present; missing (left out, the turn
      // names them and proposes to connect, §5); not verified (no answer in time, a vault that cannot
      // be read): left out of every step all the same (fails closed), but never said missing, never
      // proposed, and the agent says it could not check them.
      const catalog = CONNECTIONS.map(entry => entry.connector)
      let unverified = false
      const lacking = new Set(this.#options.connections === undefined
        ? []
        : await boundedRead(this.#options.connections.missing(actor, catalog), this.#options.connectionsWaitMs ?? CONNECTIONS_WAIT_MS)
          .catch((error: unknown) => {
            unverified = true
            this.#log(`mndt: turn ${turn.id}: its actor's connections were not verified (${error instanceof Error ? error.name : 'error'})`)
            return catalog
          }))
      const left = turnServers(agent, channel).filter(server => lacking.has(server))
      const missing = unverified ? [] : left
      const missingSentence = unverified && left.length > 0
        ? `\n\nLes connexions personnelles de la personne pour qui tu agis n’ont pas pu être vérifiées : leurs outils (${left.join(', ')}) sont absents de ce tour. Ne prétends pas les avoir consultés et ne lui propose pas de se connecter ; dis-lui, mot pour mot : « ${CONNECTIONS_UNVERIFIED_SENTENCE} »`
        : missing.length === 0
          ? ''
          : `\n\nConnexions personnelles manquantes de la personne pour qui tu agis : ${missing.join(', ')}. Ces outils sont absents de ce tour : ne prétends pas les avoir consultés ; dis-lui qu’il lui manque la connexion, et propose-la (propose_connection).`
      await service.updateTurn(messageId, turn.id, {
        status: 'running',
        startedAt: now,
        ...(actor === '' ? {} : { actor }),
        ...(missing.length === 0 ? {} : { missingConnection: [...missing] }),
      })
      if (this.#options.traces !== false) {
        // The actor's keys for the masking: unread, the trace keeps no content (fails closed).
        let known: readonly string[] | undefined = []
        if (this.#options.traceKeys !== undefined) {
          known = await this.#options.traceKeys(actor).catch((error: unknown) => {
            this.#log(`mndt: trace of turn ${turn.id} kept without content: its actor's keys were not read (${error instanceof Error ? error.name : 'error'})`)
            return undefined
          })
        }
        const spaceServer = this.#options.spaceServer
        trace = new TurnTrace({ turnId: turn.id, channelId: channel.id, actor, startedAt: now }, known, undefined,
          server => ALWAYS_SERVERS.includes(server) || spaceServer?.(server) === true)
        liveTraceStart(turn.id, trace)
      }
      const history = await service.messages(channel.id)
      const agents = await service.listAgents(true)
      // The channel's stable mark (never served): the turns keep one prefix, the blocks stay closed.
      const channelMark = await service.promptMarkOf(channel.id)
      const cut = await this.unreachablePeers()
      remembered = await this.#memoryFor(agent, channel, message)
      // What the prompt carries: its channel, the messages of its history, the message, the notes.
      trace?.read([
        { kind: 'channel', channelId: channel.id },
        ...promptHistory(channel, history, message).map((kept): TraceOrigin => ({ kind: 'message', channelId: channel.id, messageId: kept.id })),
        { kind: 'message', channelId: channel.id, messageId: message.id },
      ])
      traceNotes(trace, remembered, 'answer')
      const prompt = turnPrompt(agent, channel, history, message, agents, channelMark, await this.#skillsFor(agent), cut, remembered)
      // The space's models by role, read now: a policy that does not read refuses the turn, said.
      const roles = this.#options.modelRoles === undefined ? undefined : await this.#options.modelRoles()
      if (roles !== undefined && !roles.ok) throw new Refusal(`la politique des modèles de l’espace ne se lit pas : ${roles.reason}`)
      const policy = roles?.policy ?? NO_MODEL_ROLES
      /**
       * One call of the engine for one agent, with the model its role takes
       * (roles.json; its agent's own when the role says « agent » or the policy
       * is absent), priced at that model. A verifier never takes its author's
       * model (same-model): it keeps its own agent's then. A reading step (the
       * verifier) runs with no server and no tool. Every step files its cards in
       * the thread of this turn. The turn stops between steps.
       */
      // The model a step plays on: its role's (roles.json), the agent keeping its
      // identity. same-model holds after resolution: a verifier that would play on
      // the author's model keeps its own agent's (refused at its setting if that one
      // is the same too).
      let marks = await service.unreachableRoutes()
      const marked = (route: ModelRoute): boolean => marks.has(routeKey(route))
      const played = (who: Agent, suffix: string): Player => {
        const role = stepRole(suffix)
        let chosen = playedOn(policy, role, who, marked)
        if (role === 'verifier' && chosen.provider === agent.provider && chosen.model === agent.model) {
          // Back to its own agent's model, unless that one is marked: no call then.
          const own = { provider: who.provider, model: who.model }
          chosen = marked(own) ? { ...own, unreachable: true } : own
        }
        return {
          ...who, provider: chosen.provider, model: chosen.model,
          ...(chosen.fallbackFrom === undefined ? {} : { fallbackFrom: chosen.fallbackFrom }),
          ...(chosen.unreachable === undefined ? {} : { unreachable: chosen.unreachable }),
        }
      }
      const call: StepCall = Object.assign(async (
        who: Agent,
        suffix: string,
        text: string,
        tools: StepTools = 'all',
        budgetEur?: number,
      ): Promise<Answered> => {
        if (controller.signal.aborted) throw new Error('turn stopped')
        // What its agent spent this month, its other turns and runs in flight, and this turn's calls so far.
        // Read in one step after the await: the published spend and what is in flight together.
        await service.snapshot()
        const monthly = service.publishedSpendNow(who.id, new Date().toISOString())
          + Math.max(0, reservedFor(who.id) - (who.id === agent.id ? ownReserve : 0)) + (paid.get(who.id) ?? 0)
        marks = await service.unreachableRoutes()
        const { fallbackFrom, unreachable, ...player } = played(who, suffix)
        // Its route is marked and the policy declares no way round: no call, nothing paid.
        if (unreachable === true) throw new Refusal(ROUTE_UNREACHABLE)
        const price = priceOf(prices, player)
        // A fallback is paid, and the route may have been marked since the step's own
        // checks: its agent's ceiling and the step's bound again, here, at the
        // fallback's price and with this call's reservation, on the same marks as the
        // call (nothing is read again before it).
        if (fallbackFrom !== undefined) {
          const reserve = price === undefined ? 0 : eurOf({ input: estimatedTokens(text), output: RESERVED_OUTPUT_TOKENS }, price)
          const refused = ceilingRefusal(player, prices, monthly)
            ?? (monthly + reserve > who.eurPerMonth ? `le plafond mensuel de @${who.handle} ne couvre pas le repli de la route « ${fallbackFrom} »` : undefined)
            ?? (budgetEur !== undefined && reserve > budgetEur ? 'le repli de la route passerait la borne du tour' : undefined)
          if (refused !== undefined) throw new Refusal(refused)
          fell.add(fallbackFrom)
          this.#sayFallback(fallbackFrom, resolveModel(policy, stepRole(suffix), who), player, marks)
        }
        // Its route answered, or could not be reached: the route's mark follows its
        // last call, whichever agent played it and in whatever role.
        const output = await engine.run({
          turnId: suffix === '' ? turn.id : `${turn.id}-${suffix}`,
          runId: turn.id,
          measureKey: await service.promptMeasureKey(),
          agent: player,
          channel,
          actor,
          // Every prompt ends with the date and time, computed at this very call: at
          // the end, so that what comes before stays the same from one call to the
          // next (the model servers' prefix cache).
          ...(draftingStep(suffix) ? { reasoning: 'low' as const } : {}),
          prompt: `${text}${missingSentence}\n\n${dateLine((this.#options.now ?? (() => new Date()))(), this.#options.timeZone ?? instanceTimeZone(undefined).timeZone)}`,
          cwd: channelFolder(dataDir, channel.id),
          servers: tools === 'none' ? [] : turnServers(who, channel).filter(server => !lacking.has(server)),
          ...(trace === undefined
            ? {}
            : {
              trace: trace.listener(partOf(suffix), tools === 'none'
                ? []
                : [...turnServers(who, channel).filter(server => !lacking.has(server)), ...(tools === 'all' ? ALWAYS_SERVERS : [])]),
            }),
          ...(tools === 'all' ? {} : { tools }),
          ...(budgetEur === undefined || price === undefined ? {} : { budget: { eur: budgetEur, price } }),
          signal: controller.signal,
        }).catch(async (error: unknown) => {
          if (error instanceof RouteUnreachable) await service.noteRouteFailure(routeKey(player))
          const used = usedWhenCut(error, price)
          paidCalls.push(used)
          // A check or a correction cut by a stop keeps its line; the other steps write their own.
          if (error instanceof TurnStopped && live !== undefined && (suffix === 'r' || suffix.startsWith('v'))) {
            live.push({ role: suffix === 'r' ? 'revision' : 'verifier', agentId: who.id, verdict: 'skipped', notes: ['tour arrêté'], ...used })
          }
          throw error
        })
        await service.clearRouteUnreachable(routeKey(player))
        const eur = output.tokens === undefined || price === undefined ? undefined : eurOf(output.tokens, price)
        paid.set(who.id, (paid.get(who.id) ?? 0) + (eur ?? 0))
        paidCalls.push({ ...(output.tokens === undefined ? {} : { tokens: output.tokens }), ...(eur === undefined ? {} : { eur }) })
        return {
          output,
          eur,
          model: `${player.provider}/${player.model}`,
          ...(fallbackFrom === undefined ? {} : { fallbackFrom }),
        }
      }, { played, ...(trace === undefined ? {} : { trace }) })
      // « En parallèle puis synthèse »: a turn of the channel's synthesizer has each
      // worker answer on its own (its own connectors, its own ceiling), then the
      // synthesizer assembles their parts with NO tool. Bounded: 2 to 4 workers,
      // workers + 1 calls, and the channel's cost bound for the whole turn.
      const parallelMode = channel.coordination?.mode === 'parallel-synthesis' && channel.coordination.synthesizerId === agent.id
        ? channel.coordination
        : undefined
      const parallelSteps: TurnStep[] = []
      if (parallelMode !== undefined) live = parallelSteps
      const councilMode = channel.coordination?.mode === 'council' && channel.coordination.memberIds[0] === agent.id
        ? channel.coordination
        : undefined
      const councilled = councilMode === undefined ? undefined : await this.#council({
        messageId, turnId: turn.id, coordination: councilMode, chair: agent, channel, message, agents,
        signal: controller.signal, call,
      })
      const parallel = parallelMode === undefined ? undefined : await this.#parallel({
        coordination: parallelMode, synthesizer: agent, channel, message, history, agents,
        steps: parallelSteps, signal: controller.signal, call,
      })
      // The council's and the parallel synthesis' steps carry their own models; the
      // single call carries the one it was played on.
      const first: { output: TurnOutput; eur: number | undefined; model?: string } = councilled !== undefined
        ? { output: { text: councilled.text }, eur: councilled.eur }
        : parallel === undefined ? await call(agent, '', prompt) : { output: parallel.output, eur: undefined }
      if (first.output.text.trim() === '')
        throw new Error('l’agent n’a produit aucun texte')
      // « Auteur puis vérificateur »: a turn of the channel's author is checked by
      // its verifier (another model), and corrected once if needed. A host script:
      // at most three calls, each step priced for its own agent and bounded by
      // its own ceiling. A check that cannot happen says why; the draft goes out.
      let output = first.output
      let helpEur: number | undefined
      let helpClosed = false
      // A help the agent asked its peers during this call (ask_peers): run now, by the host.
      const asked = parallel === undefined && councilled === undefined
        ? (await service.message(messageId))?.turns?.find(t => t.id === turn.id)?.help
        : undefined
      if (asked?.state === 'asked') {
        const helped = await this.#help({
          messageId, turnId: turn.id, asker: agent, channel, prompt, first: first.output.text.trim(), agents, asked,
          signal: controller.signal, call,
        })
        helpEur = helped.eur
        if (helped.text === undefined) helpClosed = true
        else output = { ...first.output, text: helped.text }
      }
      let steps: TurnStep[] | undefined = parallel === undefined ? undefined : parallelSteps
      const coordination = channel.coordination
      let notice: MessageNotice | undefined
      if (coordination?.mode === 'author-verifier' && coordination.authorId === agent.id) {
        // The help it asked counts for it, as on a turn without steps (a coordination lifted while it answered let one in).
        const authorEur = helpEur === undefined ? first.eur : (first.eur ?? 0) + helpEur
        steps = [{ role: 'author', agentId: agent.id, ...(first.model === undefined ? {} : { model: first.model }), ...(first.output.tokens === undefined ? {} : { tokens: first.output.tokens }), ...(authorEur === undefined ? {} : { eur: authorEur }) }]
        live = steps
        const verifier = agents.find(candidate =>
          candidate.id === coordination.verifierId && candidate.retiredAt === undefined && channel.agents.includes(candidate.id))
        const spent = verifier === undefined
          ? undefined
          : ceilingRefusal(call.played(verifier, 'v'), prices,
            spentThisMonth((await service.snapshot()).messages ?? [], verifier.id, new Date().toISOString()))
        // same-model, once the roles resolved: a verifier on the author's very model
        // checks nothing. It is not run; the draft goes out said « non vérifiée :
        // même modèle » (C on #178), and the operator is told.
        const checker = verifier === undefined ? undefined : call.played(verifier, 'v')
        const author = call.played(agent, '')
        const sameModel = checker !== undefined && checker.provider === author.provider && checker.model === author.model
        if (verifier === undefined) {
          notice = 'unverified-no-verifier'
          steps.push({ role: 'verifier', agentId: coordination.verifierId, verdict: 'skipped', notes: ['le vérificateur n’est plus un agent actif de ce canal'] })
        } else if (checker?.unreachable === true) {
          // The draft is not lost for a verifier that cannot be played.
          notice = 'unverified-route-unreachable'
          steps.push({ role: 'verifier', agentId: verifier.id, verdict: 'skipped', notes: [ROUTE_UNREACHABLE] })
        } else if (sameModel) {
          notice = 'unverified-same-model'
          steps.push({ role: 'verifier', agentId: verifier.id, model: `${checker.provider}/${checker.model}`, verdict: 'skipped', reasonKind: 'same-model', notes: ['même modèle'] })
          this.#log(`mndt: turn ${turn.id}: its verifier @${verifier.handle} would play on the author's model (${author.provider}/${author.model}): not run, the draft published unverified`)
        } else if (spent !== undefined) {
          notice = priceOf(prices, call.played(verifier, 'v')) === undefined ? 'unverified-no-price' : 'unverified-ceiling'
          steps.push({ role: 'verifier', agentId: verifier.id, verdict: 'skipped', notes: [spent] })
        } else {
          const mark = randomUUID().slice(0, 8)
          const stable = await service.promptMarkOf(channel.id)
          const checking = verifierPrompt(verifier, agent, channel, message, first.output.text, mark, stable)
          // Refused at the call itself, or its route did not answer: the draft is not lost.
          const checked = await call(verifier, 'v', checking, 'none').catch((error: unknown) => {
            if (!(error instanceof Refusal) && !(error instanceof RouteUnreachable)) throw error
            const failed = turnFailure(error, this.#log, `turn ${turn.id}: its verifier was not run`)
            notice = failed.kind === 'route-unreachable' ? 'unverified-route-unreachable' : 'unverified-ceiling'
            return { skipped: failed.reason }
          })
          if ('skipped' in checked) {
            steps.push({ role: 'verifier', agentId: verifier.id, verdict: 'skipped', notes: [checked.skipped] })
          } else {
            let verdict = parseVerdict(checked.output.text)
            const said = (answer: typeof checked, read: typeof verdict, notes?: readonly string[]) => {
              (steps ??= []).push({
                role: 'verifier', agentId: verifier.id, ...playedFields(answer), verdict: read.kind,
                ...(read.kind === 'issues' ? { notes: read.issues } : notes === undefined ? {} : { notes }),
                ...(answer.output.tokens === undefined ? {} : { tokens: answer.output.tokens }),
                ...(answer.eur === undefined ? {} : { eur: answer.eur }),
              })
            }
            if (verdict.kind === 'unreadable') {
              // Its shape alone: the operator can tell a cut answer from a prose one, never reading it.
              this.#log(`mndt: turn ${turn.id}: the verdict of @${verifier.handle} was unreadable (${verdictShape(checked.output.text)}): asked once more`)
              said(checked, verdict, [checked.output.text.length > MAX_VERDICT_CHARS ? 'verdict trop long, non relu' : 'verdict illisible, redemandé une fois'])
              // Its own ceiling again, with what this turn already paid it (C on #214).
              const ceiling = ceilingRefusal(verifier, prices,
                spentThisMonth((await service.snapshot()).messages ?? [], verifier.id, new Date().toISOString()) + (checked.eur ?? 0))
              if (ceiling !== undefined) {
                notice = 'unverified-ceiling'
                this.#log(`mndt: turn ${turn.id}: its verifier was not asked again: ${ceiling}`)
              } else if (checked.output.text.length > MAX_VERDICT_CHARS) {
                // Too long to give back whole: the verifier would rewrite a part of it. Unreadable at once.
                notice = 'unverified-unreadable'
                this.#log(`mndt: turn ${turn.id}: the verdict of @${verifier.handle} is over ${MAX_VERDICT_CHARS} chars: not asked again, the draft published unverified`)
              } else {
                // Its first answer given back to be rewritten, with the rule that any reserve is a false.
                // saidNegative is the net: a first answer with « false » or any `issues` but [] or null
                // never comes back as ok. A reserve said in prose only is the verifier's to carry over:
                // chosen on purpose (coordination, 22/12), so that a sound answer badly shaped is not
                // « verdict illisible » again, the recette's very fault.
                const negative = saidNegative(checked.output.text)
                const again = await call(verifier, 'v2', verdictRetryPrompt(checking, checked.output.text, randomUUID().slice(0, 8)), 'none')
                  .catch((error: unknown) => {
                    if (!(error instanceof Refusal) && !(error instanceof RouteUnreachable)) throw error
                    const failed = turnFailure(error, this.#log, `turn ${turn.id}: its verifier was not asked again`)
                    notice = failed.kind === 'route-unreachable' ? 'unverified-route-unreachable' : 'unverified-ceiling'
                    return undefined
                  })
                if (again !== undefined) {
                  const reread = parseVerdict(again.output.text)
                  verdict = negative && reread.kind === 'ok' ? { kind: 'unreadable' } : reread
                  said(again, verdict, negative && reread.kind === 'ok' ? ['réécrit en ok alors que la première réponse était négative : non retenu'] : undefined)
                  // Measured in the twelfth: how often an ok comes from a rewriting (never its text).
                  if (verdict.kind === 'ok') this.#log(`mndt: turn ${turn.id}: the verdict of @${verifier.handle} is ok from its rewriting`)
                  if (verdict.kind === 'unreadable') {
                    notice = 'unverified-unreadable'
                    this.#log(`mndt: turn ${turn.id}: the verdict of @${verifier.handle} was unreadable twice (${verdictShape(again.output.text)}): the draft published unverified`)
                  }
                }
              }
            } else {
              said(checked, verdict)
            }
            // The author's own ceiling, again, before it pays for a correction.
            const authorRefusal = verdict.kind === 'issues'
              ? ceilingRefusal(agent, prices,
                spentThisMonth((await service.snapshot()).messages ?? [], agent.id, new Date().toISOString()) + (authorEur ?? 0))
              : undefined
            if (verdict.kind === 'issues' && authorRefusal !== undefined) {
              notice = 'remarks-not-corrected'
              steps.push({ role: 'revision', agentId: agent.id, verdict: 'skipped', notes: [authorRefusal] })
            } else if (verdict.kind === 'issues') {
              // A second mark, drawn after the verdict: the verifier read the first one
              // and could have written it into its remarks.
              const revisionMark = randomUUID().slice(0, 8)
              const revised = await call(agent, 'r', revisionPrompt(prompt, first.output.text, verifier, verdict.issues, revisionMark))
              // Said positively: the published text is the revision, or the draft kept.
              // An empty correction keeps the draft; one identical to the draft
              // changes nothing: neither is « corrigé ».
              const revisedText = revised.output.text.trim()
              const unchanged = revisedText === first.output.text.trim()
              const replaced = revisedText !== '' && !unchanged
              steps.push({
                role: 'revision', agentId: agent.id, ...playedFields(revised), replaced,
                ...(replaced ? {} : { notes: [revisedText === '' ? 'correction vide, brouillon publié' : 'correction identique au brouillon'] }),
                ...(revised.output.tokens === undefined ? {} : { tokens: revised.output.tokens }),
                ...(revised.eur === undefined ? {} : { eur: revised.eur }),
              })
              if (replaced) output = revised.output
            }
          }
        }
      }
      const after = await this.#stale(messageId, turn.agentId)
      if (controller.signal.aborted || after.reason !== undefined) {
        await cancel(after.reason ?? 'Tour arrêté.', after.reason === undefined ? 'cancelled' : 'stale')
        return
      }
      const eur = steps === undefined
        ? (helpEur === undefined ? first.eur : (first.eur ?? 0) + helpEur)
        : sumEur(steps)
      const tokens = steps === undefined ? output.tokens : sumTokens(steps)
      // A check that did not happen or could not be read, remarks not corrected (the
      // author's ceiling): said beside the text (notice), never in it, which the next
      // turns read back. The remarks themselves are on the verifier's step.
      const published = parallel?.note !== undefined ? `${output.text}\n\n${parallel.note}` : output.text
      // A help a person closed by answering publishes nothing beside them.
      // An escalated question names the message that publishes it, in the same
      // write: a person answers it there.
      if (!helpClosed) {
        await service.reply(channel.id, messageId, { kind: 'agent', agentId: agent.id }, published, turn.id, notice)
      }
      await keepMachine()
      const doneAt = new Date().toISOString()
      const traced = await keepTrace(doneAt)
      await service.updateTurn(messageId, turn.id, {
        status: 'done',
        finishedAt: doneAt,
        ...traced,
        ...(output.sessionId === undefined
          ? {}
          : { sessionId: output.sessionId }),
        ...(tokens === undefined ? {} : { tokens }),
        ...(eur === undefined ? {} : { eur }),
        ...(steps === undefined ? {} : { steps }),
        // The model that answered a turn of one call (its agent's, or its role's).
        ...(first.model === undefined ? {} : { model: first.model }),
        ...(first.output.toolsUnavailable === undefined ? {} : { toolsUnavailable: first.output.toolsUnavailable }),
        ...refusedSoFar(),
        ...fellSoFar(),
        ...memoryFields(remembered),
      })
    } catch (error) {
      const after = await this.#stale(messageId, turn.agentId)
      if (controller.signal.aborted || after.reason !== undefined) {
        await cancel(after.reason ?? 'Tour arrêté.', after.reason === undefined ? 'cancelled' : 'stale')
        return
      }
      // The engine's or the provider's words go to the operator's log only; the
      // turn serves the host's sentence for its kind.
      const failed = turnFailure(error, this.#log, `turn ${turn.id} of @${agent.handle} failed`)
      await keepMachine()
      const failedAt = new Date().toISOString()
      const traced = await keepTrace(failedAt)
      await service.updateTurn(messageId, turn.id, {
        status: 'failed',
        reason: failed.reason,
        reasonKind: failed.kind,
        finishedAt: failedAt,
        ...traced,
        ...spentSoFar(),
        ...refusedSoFar(),
        ...fellSoFar(),
        ...memoryFields(remembered),
      })
    } finally {
      release()
      this.#running.delete(turn.id)
      liveTraceEnd(turn.id)
    }
  }
}

/** How long a turn waits for its actor's connections: past it, they are not verified, said by the agent. */
export const CONNECTIONS_WAIT_MS = 10_000

/** The waits before each try at writing a turn's end that could not be written. */
const END_RETRY_MS: readonly number[] = [0, 1000, 5000, 30_000]

/** What the agent says when its actor's connections could not be verified for the turn. */
export const CONNECTIONS_UNVERIFIED_SENTENCE = 'Je n’ai pas pu vérifier tes connexions pour cette réponse.'

/**
 * @param read - a read that may never answer. @param ms - how long it is waited for.
 * @returns its answer, or a rejection past `ms`: a turn holding its reservation never waits for ever.
 */
async function boundedRead<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error('no answer in time')) }, ms)
  })
  try {
    return await Promise.race([read, late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * @param trace - a turn's trace, when kept. @param memory - what a call's prompt read of the memory.
 * @param part - the call. A note the trace cannot name (no id) leaves what follows to the actor alone.
 */
function traceNotes(trace: TurnTrace | undefined, memory: TurnMemory | undefined, part: TracePart): void {
  if (trace === undefined || memory === undefined || 'unavailable' in memory) return
  const ids = memory.notes.slice(0, MEMORY_NOTES).map(note => note.id)
  trace.notes(ids.filter((id): id is string => id !== undefined), part)
  if (ids.some(id => id === undefined)) trace.read([{ kind: 'actor' }])
}

/** @param text - a sentence. @returns it without its final punctuation, for a list that ends it once. */
function unended(text: string): string {
  return text.trim().replace(/[.;,]+$/, '')
}

/** @param text - a sentence. @returns it ended by one mark: a point only when it has none (« ?. » and « .. » never). */
function sentence(text: string): string {
  const trimmed = text.trim()
  return /[.?!…]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

/**
 * @param text - a person's message.
 * @returns it without its @mentions: a question put back to the people names no agent.
 */
function withoutMentions(text: string): string {
  return text.replace(/(^|\s)@[a-z0-9-]+/g, '$1').replace(/\s{2,}/g, ' ').trim()
}

/** @param steps - a coordinated turn's steps. @returns their total cost, or undefined when none is priced. */
function sumEur(steps: readonly TurnStep[]): number | undefined {
  const priced = steps.filter(step => step.eur !== undefined)
  if (priced.length === 0) return undefined
  return Math.round(priced.reduce((total, step) => total + (step.eur ?? 0), 0) * 1_000_000) / 1_000_000
}

/** @param steps - a coordinated turn's steps. @returns their tokens added up, or undefined when none counted. */
function sumTokens(steps: readonly TurnStep[]): TurnStep['tokens'] {
  const counted = steps.map(step => step.tokens).filter((tokens): tokens is NonNullable<TurnStep['tokens']> => tokens !== undefined)
  if (counted.length === 0) return undefined
  return counted.reduce((total, tokens) => ({
    input: total.input + tokens.input,
    output: total.output + tokens.output,
    ...(total.cacheRead === undefined && tokens.cacheRead === undefined
      ? {}
      : { cacheRead: (total.cacheRead ?? 0) + (tokens.cacheRead ?? 0) }),
    ...(total.cacheWrite === undefined && tokens.cacheWrite === undefined
      ? {}
      : { cacheWrite: (total.cacheWrite ?? 0) + (tokens.cacheWrite ?? 0) }),
  }))
}
