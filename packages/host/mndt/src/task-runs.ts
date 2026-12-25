/**
 * Scheduled tasks, run (tasks PR 2).
 *
 * A pass every 30 s, in the workbench: for each active task, the slots its
 * cadence placed since the last slot it handled, in the instance's zone. The
 * latest one is run if it is less than TASK_CATCH_UP_MINUTES old; every other
 * is counted missed, never run (no catch-up after a cut). A task never runs
 * twice at once; one agent's runs go one after the other; MAX_PARALLEL_RUNS at
 * most at once.
 *
 * A run is a turn of the task's agent, outside any conversation: the agent's
 * model, prompt and skills; its connectors as the destination allows them
 * (until the personal connections); the date, then the task's instructions;
 * acting as its requester (their mailbox, their computer: never the owner's);
 * bounded by the task's euros per run and the agent's monthly ceiling. What
 * came of it is published in the destination as a system message carrying the
 * run (Message.mission, kind `scheduled`), and recorded on the task.
 *
 * A task whose agent is retired or gone from its destination, or whose
 * requester left (the role table, a viewer's role, its channel), is paused with
 * that reason, checked at each pass and just before its run. Deleted tasks are forgotten after TOMBSTONE_DAYS.
 */
import { randomUUID } from 'node:crypto'
import { ceilingRefusal, dateLine, eurOf, isLaneOf, MAX_SCHEDULE_WAIT_MS, nextRuns, priceOf, Refusal, ROUTE_UNREACHABLE, routeKey, skillsOf, turnPrompt, turnServers } from './core/index.ts'
import type { Agent, Channel, Message, ModelPrice, PriceGrid, Schedule, TurnMemory, WorkbenchService, WorkbenchState } from './core/index.ts'
import { memoryFields } from './turns.ts'
import type { GrantSource, GrantTable } from './policy.ts'
import { standingInTable } from './members/standing.ts'
import type { Standing } from './members/standing.ts'
import { turnFailure } from './public-failure.ts'
import { reservedFor, reserveWithin } from './spend-reservations.ts'
import { NO_MODEL_ROLES, playedOn } from './model-roles.ts'
import { NO_FACTS_NOTE } from './prompt-notes.ts'
import type { ModelRolesRead, Played } from './model-roles.ts'
import { settleMachineActivity } from './machine-activity.ts'
import { channelFolder, RouteUnreachable } from './turns.ts'
import type { TurnEngine } from './turns.ts'

/** How late a slot may still run; an older one is missed. */
export const TASK_CATCH_UP_MINUTES = 15
/** The most slots read in one pass for one task (a month of hourly slots). */
export const MAX_SLOTS_PER_PASS = 1000
/** How long a deleted task is kept for its journal's readers. */
export const TOMBSTONE_DAYS = 90
/** What a run that produced no text says, as the host. */
export const NO_RUN_TEXT = 'La tâche n’a produit aucun texte.'
/** What a run cut by a restart says, as the host. */
export const CUT_BY_RESTART_TEXT = 'Interrompue par un redémarrage.'

/** The slots of a pass, for one task. */
export interface TaskSlots {
  readonly run?: Date
  readonly missed: number
  readonly last?: Date
}

/**
 * @param schedule - a task.
 * @param now - the moment of the pass.
 * @param timeZone - the instance's IANA zone.
 * @returns the slot to run now (if any), how many are missed, and the last slot reached.
 */
export function slotsOf(schedule: Schedule, now: Date, timeZone: string): TaskSlots {
  const from = new Date(schedule.lastSlotAt ?? schedule.approvedAt)
  const slots = nextRuns(schedule.cadence, from, timeZone, MAX_SLOTS_PER_PASS).filter(slot => slot.getTime() <= now.getTime())
  const last = slots.at(-1)
  if (last === undefined) return { missed: 0 }
  const runnable = now.getTime() - last.getTime() < TASK_CATCH_UP_MINUTES * 60_000
  return { ...(runnable ? { run: last } : {}), missed: runnable ? slots.length - 1 : slots.length, last }
}

/** At most this many runs at once, whatever the agents: the model server is shared. */
export const MAX_PARALLEL_RUNS = 2
/** The roles that may start a turn: a viewer only reads. */
const WRITING_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'operator'])

/** What the tasks' scheduler needs. */
export interface TaskSchedulerOptions {
  readonly service: WorkbenchService
  readonly engine: TurnEngine
  readonly prices: PriceGrid
  /** The role table: a requester gone from it, or now a viewer, no longer acts. */
  readonly grants: GrantSource
  /**
   * A requester's standing, read again at each check (members/standing.ts): the raw
   * table when the space keeps one. Absent: read on `grants`.
   */
  readonly standing?: (subject: string) => Promise<Standing>
  /** Where each channel's folder lives (the run's working directory). */
  /** How many days a computer's capture is kept (machine-activity.ts). */
  readonly captureDays?: number
  readonly dataDir: string
  readonly timeZone: string
  /** The operator's line. */
  readonly warn: (line: string) => void
  /** The clock (tests). */
  readonly now?: () => Date
  /** The space's models by role (model-roles.ts): a run takes the « scheduled » role's. Absent: its agent's model. */
  readonly modelRoles?: () => Promise<ModelRolesRead>
  /** By server, the reading tools of the mounted connectors (briefing-task.ts): all a briefing may call. */
  readonly readingTools?: () => ReadonlyMap<string, readonly string[]>
  /** The team's memory a run reads, as its channel's reader (memory PR 2; turns.ts). Absent: no memory base. */
  readonly memory?: (who: Agent, channel: Channel, asked: Message) => Promise<TurnMemory>
}

/**
 * @param schedule - a task.
 * @param state - the state.
 * @param table - the role table.
 * @returns why its requester may no longer act through it, or undefined when they may:
 * gone from the role table, now a viewer, or no longer a member of its channel.
 */
export function requesterGone(schedule: Schedule, state: WorkbenchState, table: GrantTable): string | undefined {
  if (!table.ok) return undefined
  const who = schedule.requestedBy.toLowerCase()
  const grant = table.grants.find(candidate => candidate.subject.toLowerCase() === who)
  if (grant === undefined) return 'no longer in the role table'
  if (!WRITING_ROLES.has(grant.role)) return `now ${grant.role}`
  if (schedule.destination.kind === 'channel') {
    const channelId = schedule.destination.channelId
    const channel = (state.channels ?? []).find(candidate => candidate.id === channelId)
    if (channel === undefined || !channel.members.some(member => member.toLowerCase() === who)) return 'no longer a member of its channel'
  }
  return undefined
}

/**
 * @param schedule - a task.
 * @param state - the state.
 * @returns why its agent may no longer run it, or undefined: retired, or gone from its destination (its channel, or its requester's lane).
 */
export function agentGone(schedule: Schedule, state: WorkbenchState): { readonly reason: 'agent-retired' | 'agent-left'; readonly agent?: Agent } | { readonly agent: Agent } {
  const agent = (state.agents ?? []).find(candidate => candidate.id === schedule.agentId)
  if (agent === undefined || agent.retiredAt !== undefined) return { reason: 'agent-retired' }
  const destination = destinationOf(schedule, state)
  if (destination === undefined || !destination.agents.includes(agent.id)) return { reason: 'agent-left', agent }
  return { agent }
}

/** @param schedule - a task. @param state - the state. @returns its destination channel (a lane found without case), if it exists. */
function destinationOf(schedule: Schedule, state: WorkbenchState): Channel | undefined {
  const destination = schedule.destination
  return destination.kind === 'channel'
    ? (state.channels ?? []).find(candidate => candidate.id === destination.channelId)
    : (state.channels ?? []).find(candidate => isLaneOf(candidate, destination.member))
}

/** Why a task was not launched by hand, as a code. */
export type LaunchRefusal = 'gone' | 'schedule-running' | 'agent-busy' | 'agent-retired' | 'agent-left' | 'requester-left' | 'ceiling-reached' | 'in-flight'
  | 'grants-unreadable' | 'route-unreachable' | 'policy-unreadable'

/** Said when what blocks a run is another request of its agent in flight, not what it spent. */
export const IN_FLIGHT_SENTENCE = 'Une autre demande de cet agent est en cours et peut atteindre son plafond.'

/**
 * @param over - whether a spend leaves no room for the run. @param published - what its agent spent, published.
 * @param inFlight - what its turns and runs in flight reserved.
 * @returns why it cannot run: its spend alone, or what is in flight (it may run once that ends); undefined when it can.
 */
function ceilingOf(over: (spent: number) => boolean, published: number, inFlight: number): 'ceiling-reached' | 'in-flight' | undefined {
  if (over(published)) return 'ceiling-reached'
  return over(published + inFlight) ? 'in-flight' : undefined
}

/**
 * The tasks' scheduler: call `tick()` every 30 s. One pass at a time; the
 * runs of one agent one after the other (its ceiling is read before each),
 * different agents' side by side, MAX_PARALLEL_RUNS at most.
 */
export class TaskScheduler {
  readonly #options: TaskSchedulerOptions
  /** Running, by task. */
  readonly #running = new Map<string, Promise<void>>()
  /** The agents with a run going on. */
  readonly #busyAgents = new Set<string>()
  /** The runs at their engine, by task: whose they are, and how to stop them. */
  readonly #engines = new Map<string, { readonly requester: string; readonly controller: AbortController; readonly at: number }>()
  #ticking = false
  #purgedOn: string | undefined
  /** The reasons said today: once a day each. */
  readonly #said = new Set<string>()

  /** @param options - what it needs. */
  constructor(options: TaskSchedulerOptions) {
    this.#options = options
  }

  /** One pass. */
  async tick(): Promise<void> {
    if (this.#ticking) return
    this.#ticking = true
    try {
      const { service, timeZone, warn } = this.#options
      const now = this.#now()
      await this.#purge(now)
      const table = await this.#options.grants.grants()
      if (!table.ok) this.#sayDaily(now, 'grants', 'mndt: scheduled tasks wait: the role table cannot be read')
      const state = await service.snapshot()
      for (const schedule of state.schedules ?? []) {
        if (schedule.deletedAt !== undefined || this.#running.has(schedule.id)) continue
        // Started and never published, and not running here: a restart cut it. Said, not counted a failure.
        if (schedule.runningSince !== undefined) {
          await service.publishScheduleRun(schedule.id, {
            runId: newRunId(), text: CUT_BY_RESTART_TEXT, status: 'failed',
            startedAt: schedule.runningSince, reasonKind: 'restart', counts: false,
          })
          warn(`mndt: task ${schedule.id}: its run started at ${schedule.runningSince} was cut by a restart`)
          continue
        }
        if (schedule.state !== 'active') continue
        const gone = agentGone(schedule, state)
        if ('reason' in gone) {
          await service.pauseScheduleBecause(schedule.id, gone.reason)
          warn(`mndt: task ${schedule.id} paused: ${gone.reason}`)
          continue
        }
        // Roles that cannot be read: nothing paused, nothing started; a run due now waits,
        // written on the task once (a restart keeps it, the screen says it).
        const standing = await this.#standingOf(schedule.requestedBy, table)
        if (standing.kind === 'unsure') {
          const due = slotsOf(schedule, now, timeZone).run
          if (due !== undefined && schedule.waiting?.reason !== 'roles-unreadable') {
            await service.waitScheduleRun(schedule.id, due.toISOString(), 'roles-unreadable')
          }
          this.#sayDaily(now, `unsure-${schedule.id}`, `mndt: task ${schedule.id} waits: the roles cannot be read (${standing.reason}); a run due runs once they can`)
          continue
        }
        const left = standing.kind === 'gone' ? 'no longer in the role table' : requesterGone(schedule, state, table)
        if (left !== undefined) {
          await service.pauseScheduleBecause(schedule.id, 'requester-left')
          warn(`mndt: task ${schedule.id} paused: its requester is ${left}`)
          continue
        }
        const slots = slotsOf(schedule, now, timeZone)
        let { run, missed } = slots
        let { last } = slots
        // A slot's run waiting (written on the task): run once, whatever its window, once its
        // reason is gone; several slots due make one catch-up. Past its bound, or once a later
        // slot came and went, it is not run, said on the task.
        const waiting = schedule.waiting
        if (waiting !== undefined && run === undefined) {
          const slot = new Date(waiting.slotAt)
          if (now.getTime() - slot.getTime() >= MAX_SCHEDULE_WAIT_MS || (last !== undefined && last.getTime() > slot.getTime())) {
            await service.endScheduleWait(schedule.id)
            warn(`mndt: task ${schedule.id}: the run of ${waiting.slotAt} waited past its bound (${waiting.reason}), never run`)
            // That slot is counted once, by the end of its wait.
            if (last !== undefined && last.getTime() === slot.getTime()) missed = Math.max(0, missed - 1)
          } else {
            // Still blocked by a request in flight: nothing written, it waits for a later pass.
            if (waiting.reason === 'in-flight') {
              const pre = await this.#played(schedule, gone.agent).catch(() => undefined)
              if (pre?.over === 'in-flight') continue
            }
            last ??= schedule.lastSlotAt === undefined ? undefined : new Date(schedule.lastSlotAt)
            run = last
            missed = Math.max(0, missed - 1)
          }
        }
        if (last === undefined) continue
        // Its agent already running, or every place taken: the slot waits for a
        // later pass (it stays due within its window), never reserved for nothing.
        if (run !== undefined && (this.#busyAgents.has(gone.agent.id) || this.#running.size >= MAX_PARALLEL_RUNS)) continue
        // The slot is reserved in one write: another pass that moved it wins, never two runs.
        const reserved = await service.reserveScheduleSlot(schedule.id, schedule.lastSlotAt, last.toISOString(), missed, run !== undefined)
        if (reserved === undefined) continue
        if (missed > 0) warn(`mndt: task ${schedule.id}: ${missed} slot(s) missed, never run`)
        if (run === undefined) continue
        const agentId = gone.agent.id
        this.#busyAgents.add(agentId)
        const work = this.#run(reserved.id)
          .catch((error: unknown) => { warn(`mndt: task ${schedule.id} could not be recorded: ${error instanceof Error ? error.name : 'error'}`) })
          .finally(() => {
            this.#running.delete(schedule.id)
            this.#busyAgents.delete(agentId)
          })
        this.#running.set(schedule.id, work)
      }
    } finally {
      this.#ticking = false
    }
  }

  /**
   * Run a task now, by hand, as a scheduled run would: as its requester, within
   * the same bounds. Its slot is neither consumed nor moved; a paused task stays
   * paused. Who may is the caller's to check.
   * @param id - the task. @param by - who launches it.
   * @returns the run started, or why none was.
   */
  async launch(id: string, by: string): Promise<{ readonly runId: string } | { readonly refused: LaunchRefusal }> {
    const { service } = this.#options
    const state = await service.snapshot()
    const table = await this.#options.grants.grants()
    const schedule = (state.schedules ?? []).find(candidate => candidate.id === id && candidate.deletedAt === undefined)
    if (schedule === undefined) return { refused: 'gone' }
    const standing = await this.#standingOf(schedule.requestedBy, table)
    if (standing.kind === 'unsure') return { refused: 'grants-unreadable' }
    const gone = agentGone(schedule, state)
    if ('reason' in gone) return { refused: gone.reason }
    if (standing.kind === 'gone' || requesterGone(schedule, state, table) !== undefined) return { refused: 'requester-left' }
    const played = await this.#played(schedule, gone.agent).catch((error: unknown) => {
      if (!(error instanceof Refusal)) throw error
      return error.message === ROUTE_UNREACHABLE ? 'route-unreachable' as const : 'policy-unreadable' as const
    })
    if (typeof played === 'string') return { refused: played }
    if (played.price === undefined) return { refused: 'ceiling-reached' }
    if (played.over !== undefined) return { refused: played.over }
    // From here to the mark, nothing is awaited: two launches, or a launch and a
    // pass, meet on this map, then on the write.
    if (this.#running.has(id)) return { refused: 'schedule-running' }
    if (this.#busyAgents.has(gone.agent.id) || this.#running.size >= MAX_PARALLEL_RUNS) return { refused: 'agent-busy' }
    const agentId = gone.agent.id
    const runId = newRunId()
    let started: (value: boolean) => void = () => undefined
    const mark = new Promise<boolean>((resolve) => { started = resolve })
    this.#busyAgents.add(agentId)
    const work: Promise<void> = (async () => {
      const marked = await service.startScheduleByHand(id, by).catch(() => undefined)
      started(marked !== undefined)
      if (marked !== undefined) await this.#run(id, { runId, by })
    })()
      .catch((error: unknown) => { this.#options.warn(`mndt: task ${id} could not be recorded: ${error instanceof Error ? error.name : 'error'}`) })
      .finally(() => {
        if (this.#running.get(id) === work) this.#running.delete(id)
        this.#busyAgents.delete(agentId)
      })
    this.#running.set(id, work)
    if (await mark) return { runId }
    const now = (await service.snapshot()).schedules?.find(candidate => candidate.id === id && candidate.deletedAt === undefined)
    return { refused: now === undefined ? 'gone' : 'schedule-running' }
  }

  /**
   * @param subject - a requester. @param table - the role table read for this pass.
   * @returns their standing, read again (the raw table when the space keeps one).
   */
  async #standingOf(subject: string, table: GrantTable): Promise<Standing> {
    return this.#options.standing === undefined ? standingInTable(table, subject) : await this.#options.standing(subject)
  }

  /**
   * A person left the space: their tasks' runs at their engine stop now (each is
   * published as stopped, its spend counted), and their active tasks not running
   * are paused (« requester-left »); one that was running is paused by the next
   * pass, as any task whose requester is gone.
   * @param subject - the person.
   * @returns how many runs were stopped and tasks paused.
   */
  async stopRequester(subject: string, before?: number): Promise<{ readonly stopped: number; readonly paused: number }> {
    const who = subject.toLowerCase()
    let stopped = 0
    for (const run of this.#engines.values()) {
      // Only what started before the role table was read (before): a person put back since keeps their new runs.
      if (run.requester !== who || (before !== undefined && run.at >= before)) continue
      run.controller.abort()
      stopped += 1
    }
    const { service } = this.#options
    let paused = 0
    for (const schedule of (await service.snapshot()).schedules ?? []) {
      if (schedule.deletedAt !== undefined || schedule.state !== 'active' || schedule.requestedBy.toLowerCase() !== who) continue
      if (this.#running.has(schedule.id)) continue
      if (await service.pauseScheduleBecause(schedule.id, 'requester-left') !== undefined) paused += 1
    }
    return { stopped, paused }
  }

  /**
   * @param schedule - a task. @param agent - its agent.
   * @returns where its run is played, at what price, and whether its agent's
   * ceiling leaves room for it: what was spent, plus what its turns and runs in
   * flight reserved, plus this run's bound. A model without a price never runs.
   * @throws when the policy does not read, or the route has no way round.
   */
  async #played(
    schedule: Schedule, agent: Agent,
  ): Promise<{
    readonly player: Agent
    readonly chosen: Played
    readonly price: ModelPrice | undefined
    readonly over: 'ceiling-reached' | 'in-flight' | undefined
  }> {
    const { service, prices } = this.#options
    await service.snapshot()
    // The model the task's role takes (roles.json): a policy that does not read refuses the run, said.
    const roles = this.#options.modelRoles === undefined ? undefined : await this.#options.modelRoles()
    if (roles !== undefined && !roles.ok) throw new Refusal(`la politique des modèles de l’espace ne se lit pas : ${roles.reason}`)
    const marks = await service.unreachableRoutes()
    const chosen = playedOn(roles?.policy ?? NO_MODEL_ROLES, schedule.kind === 'briefing' ? 'briefing' : 'scheduled', agent, candidate => marks.has(routeKey(candidate)))
    if (chosen.unreachable === true) throw new Refusal(ROUTE_UNREACHABLE)
    const player: Agent = { ...agent, provider: chosen.provider, model: chosen.model }
    // The ceiling is its agent's, the price its played model's (C on #178).
    // Read after the last await, in one step: the published spend and what is in flight together.
    const published = service.publishedSpendNow(agent.id, this.#now().toISOString())
    const over = ceilingOf(this.#overFor(schedule, agent, player), published, reservedFor(agent.id))
    return { player, chosen, price: priceOf(prices, player), over }
  }

  /** @returns whether a spend leaves no room for this task's run on its played model. */
  #overFor(schedule: Schedule, agent: Agent, player: Agent): (spent: number) => boolean {
    return spent => ceilingRefusal(player, this.#options.prices, spent) !== undefined || spent + schedule.eurPerRun > agent.eurPerMonth
  }

  /** @returns once every run started has settled (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.#running.size > 0) await Promise.all([...this.#running.values()])
  }

  /** @returns now, by the clock given. */
  #now(): Date {
    return (this.#options.now ?? (() => new Date()))()
  }

  /** @param now - when. @param key - the reason. @param line - what to say, once a day. */
  #sayDaily(now: Date, key: string, line: string): void {
    const day = now.toISOString().slice(0, 10)
    const said = `${day}|${key}|${line}`
    if (this.#said.has(said)) return
    for (const entry of this.#said) if (!entry.startsWith(`${day}|`)) this.#said.delete(entry)
    this.#said.add(said)
    this.#options.warn(line)
  }

  /** Once a day: the tasks deleted more than TOMBSTONE_DAYS ago are forgotten (their journal lines stay). */
  async #purge(now: Date): Promise<void> {
    const day = now.toISOString().slice(0, 10)
    if (this.#purgedOn === day) return
    this.#purgedOn = day
    const gone = await this.#options.service.purgeDeletedSchedules(new Date(now.getTime() - (TOMBSTONE_DAYS * 86_400_000)).toISOString())
    if (gone > 0) this.#options.warn(`mndt: ${gone} deleted task(s) older than ${TOMBSTONE_DAYS} days forgotten`)
  }

  /**
   * One run of a task, as its requester, published in its destination. Every
   * step is under one try: whatever fails, the run is published as a failure
   * (counted), and its mark of a run never outlives it.
   * @param id - the task, its slot reserved (or marked running, by hand).
   * @param byHand - for a run launched by hand: its id, and who launched it.
   */
  async #run(id: string, byHand?: { readonly runId: string; readonly by: string }): Promise<void> {
    const { service, engine, dataDir, timeZone, warn } = this.#options
    const runId = byHand?.runId ?? newRunId()
    const launched = byHand === undefined ? {} : { launchedBy: byHand.by, counts: false }
    const started = this.#now()
    const startedAt = started.toISOString()
    let release = (): void => undefined
    // The route the run played on, once known.
    let route: string | undefined
    // Whose computer its tools act on, once it runs.
    let ran: { readonly actor: string; readonly channelId: string } | undefined
    // What the run read of the memory (counts on its published run, never texts).
    let remembered: TurnMemory | undefined
    const keepMachine = async (): Promise<void> => {
      if (ran === undefined) return
      await settleMachineActivity(service, dataDir, { id: runId, ...ran }, { now: this.#now(), days: this.#options.captureDays, log: warn })
    }
    try {
      // Read again under a write: still active, not deleted. Otherwise nothing runs.
      const schedule = await service.confirmScheduleRun(id, byHand !== undefined)
      if (schedule === undefined) return
      // Checked again just before it starts: its agent and its requester, now.
      const state = await service.snapshot()
      const table = await this.#options.grants.grants()
      // The roles read again cannot say: nothing new starts, nothing is paused, and a
      // slot's run is owed: it runs once they can (tick).
      const standing = await this.#standingOf(schedule.requestedBy, table)
      if (standing.kind === 'unsure') {
        // A slot's run waits, written on the task (a restart keeps it); a run by hand just does not start.
        if (byHand === undefined) await service.waitScheduleRun(id, schedule.lastSlotAt ?? startedAt, 'roles-unreadable')
        else await service.clearScheduleRun(id)
        warn(`mndt: task ${id} not started: the roles cannot be read (${standing.reason})`)
        return
      }
      const gone = agentGone(schedule, state)
      const left = standing.kind === 'gone' ? 'no longer in the role table' : requesterGone(schedule, state, table)
      if ('reason' in gone || left !== undefined) {
        await service.pauseScheduleBecause(id, 'reason' in gone ? gone.reason : 'requester-left')
        // Already paused, by hand: nothing to pause, its mark goes.
        await service.clearScheduleRun(id)
        warn(`mndt: task ${id} paused just before its run: ${'reason' in gone ? gone.reason : `its requester is ${left ?? ''}`}`)
        return
      }
      const agent = gone.agent
      const channel = destinationOf(schedule, state)
      if (channel === undefined) throw new Error('its destination is gone')
      // Its agent's ceiling, and its played model's price. A refusal is not a failure:
      // the task runs again by itself next month.
      const { player, chosen, price } = await this.#played(schedule, agent)
      route = routeKey(player)
      if (chosen.fallbackFrom !== undefined) {
        this.#sayDaily(started, `fallback-${chosen.fallbackFrom}`, `mndt: the route « ${chosen.fallbackFrom} » is unreachable: task ${id} is played on ${route}, at its price`)
      }
      // Its bound reserved in the same step as the ceiling is read (spend-reservations.ts reserveWithin):
      // a conversation's turn of the same agent never passes on the same reading.
      const over = this.#overFor(schedule, agent, player)
      const held = price === undefined
        ? undefined
        : reserveWithin(agent.id, () => service.publishedSpendNow(agent.id, this.#now().toISOString()), (spent) => {
          // In the same step: what is in flight is `spent` less what was published.
          const why = ceilingOf(over, spent - reservedFor(agent.id), reservedFor(agent.id))
          return why === undefined ? { eur: schedule.eurPerRun } : { refused: why }
        })
      // Another request of its agent in flight, not its spend: a slot's run is owed and runs at a
      // later pass once that request ended (never lost); a run by hand is refused, said.
      if (held !== undefined && 'refused' in held && held.refused === 'in-flight') {
        // One write: its mark goes and its wait is written on the task (a restart keeps it).
        if (byHand === undefined) await service.waitScheduleRun(id, schedule.lastSlotAt ?? startedAt, 'in-flight')
        else await service.recordScheduleRefusal(id, startedAt, false)
        this.#sayDaily(started, `in-flight-${id}`, `mndt: task ${id} ${byHand === undefined ? 'waits' : 'not run'}: ${IN_FLIGHT_SENTENCE}`)
        return
      }
      if (held === undefined || 'refused' in held || price === undefined) {
        await service.recordScheduleRefusal(id, startedAt, byHand === undefined)
        this.#sayDaily(started, `refused-${id}`, `mndt: task ${id} not run: its agent's ceiling is reached, or its model has no price`)
        return
      }
      // Held for as long as it runs, released in the `finally` once the run is published.
      release = held.release
      // The task's instructions, as its requester's message to the agent, with no conversation around it.
      const asked: Message = {
        id: runId,
        channelId: channel.id,
        author: { kind: 'human', email: schedule.requestedBy },
        text: schedule.instructions,
        mentions: [agent.id],
        createdAt: startedAt,
      }
      const skills = skillsOf(agent, state.skills ?? []).kept
      // The space's preamble first, the channel's stable mark, the date at the end (the prefix cache).
      const mark = await service.promptMarkOf(channel.id)
      // The briefing reads its agent's connectors that are mounted, and the facts when
      // the space has them, by their reading tools only.
      const mounted = schedule.kind === 'briefing' ? (this.#options.readingTools?.() ?? new Map<string, readonly string[]>()) : undefined
      const read = mounted === undefined
        ? undefined
        : new Map([...mounted].filter(([server]) => server === 'workbench_facts' || agent.connectors.includes(server)))
      const note = read === undefined || read.has('workbench_facts') ? '' : `\n\n${NO_FACTS_NOTE}`
      // The team's memory, as the reader of its channel (its requester's lane, or no one in a team channel).
      if (this.#options.memory !== undefined) {
        remembered = await this.#options.memory(agent, channel, asked).catch((error: unknown) => {
          warn(`mndt memory: task ${id} could not read the memory (${error instanceof Error ? error.name : 'error'})`)
          return { unavailable: true as const }
        })
      }
      const prompt = `${turnPrompt(agent, channel, [], asked, state.agents ?? [], mark, skills, [], remembered)}${note}\n\n${dateLine(started, timeZone)}`
      ran = { actor: schedule.requestedBy, channelId: channel.id }
      // Stoppable while it runs: its requester leaving the space stops it (stopRequester).
      const controller = new AbortController()
      this.#engines.set(id, { requester: schedule.requestedBy.toLowerCase(), controller, at: performance.now() })
      const output = await engine.run({
        turnId: runId,
        runId,
        measureKey: await service.promptMeasureKey(),
        agent: player,
        channel,
        // As its requester: their connections, their computer; never the owner's.
        actor: schedule.requestedBy,
        prompt,
        cwd: channelFolder(dataDir, channel.id),
        // In a channel, the agent's that the channel allows; in its requester's
        // lane (private to them), the agent's own. The requester's personal
        // connections narrow this with connectors, phase 1.
        ...(read === undefined ? {} : { read }),
        servers: read !== undefined ? [...read.keys()].sort() : schedule.destination.kind === 'lane' ? [...agent.connectors].sort() : turnServers(agent, channel),
        budget: { eur: schedule.eurPerRun, price },
        signal: controller.signal,
      }).finally(() => { if (this.#engines.get(id)?.controller === controller) this.#engines.delete(id) })
      // The route it played on answered: its mark, if any, is lifted (turns.ts).
      await service.clearRouteUnreachable(route)
      const eur = output.tokens === undefined ? undefined : eurOf(output.tokens, price)
      const text = output.text.trim()
      await keepMachine()
      await service.publishScheduleRun(id, {
        runId,
        ...launched,
        ...memoryFields(remembered),
        text: text === '' ? NO_RUN_TEXT : text,
        status: text === '' ? 'failed' : 'done',
        startedAt,
        ...(eur === undefined ? {} : { eur }),
        ...(text === '' ? { reasonKind: 'no-answer' as const } : {}),
        model: route,
        ...(chosen.fallbackFrom === undefined ? {} : { fallbackFrom: chosen.fallbackFrom }),
        ...((output.toolsUnavailable ?? []).length === 0 && note === ''
          ? {}
          : { toolsUnavailable: [...(output.toolsUnavailable ?? []), ...(note === '' ? [] : ['workbench_facts'])] }),
      })
    } catch (error) {
      // The route it played on could not be reached: marked, as after a turn.
      if (error instanceof RouteUnreachable && route !== undefined) await service.noteRouteFailure(route)
      // The engine's or a provider's words go to the operator's log; the destination reads the host's sentence.
      const failed = turnFailure(error, warn, `task ${id} (run ${runId})`)
      await keepMachine()
      await service.publishScheduleRun(id, { runId, ...launched, ...memoryFields(remembered), text: failed.reason, status: 'failed', startedAt, reasonKind: failed.kind })
    } finally {
      release()
    }
  }
}

/** @returns a new run's id. */
function newRunId(): string {
  return `run_${randomUUID().replaceAll('-', '').slice(0, 20)}`
}
