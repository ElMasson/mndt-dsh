/**
 * A turn's trace: its reasoning, its tool calls, the notes it read, its compactions
 * and its sub-agents, as steps (contract « traces », 23/12).
 *
 * Kept one file per turn, `/state/traces/<channelId>/<turnId>.json` (folders 700,
 * file 600, written whole by a rename), never in state.json: the state only learns
 * how many steps a turn has (Turn.traceSteps). Bounded: 200 steps and 256 KiB a turn,
 * a cut said (`truncated`), 30 days. Each step carries its ORIGINS, labelled at the
 * capture, never guessed when served: the reasoning, a compaction, a sub-agent, and a
 * tool call's arguments read everything seen before them in the turn, so they carry
 * every origin seen before them. Served by {@link servedTrace}, with the reader's
 * rights of the moment: a step is shown when the reader may read every one of its
 * origins now, else it is masked, without its label nor content.
 *
 * Secrets are masked before anything is written (maskPastedKeys: the actor's own
 * keys, the secrets the process already holds, and key shapes); a step whose masking
 * fails keeps no content. A capture or a write that fails never fails the turn: said
 * in the operator's log, without content, and a capture cut is said (`capture`).
 *
 * The help of the peers and the council stay hidden until the turn reveals them
 * (helpRevealed, councilRevealed, read at each read): their steps, and every step that
 * saw their answers, are left out of what is served, for every reader.
 */
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { compareRoles } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import { councilRevealed, helpRevealed } from './core/index.ts'
import type { TurnCouncil, TurnHelp } from './core/index.ts'
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import { connectionEntry } from './connections/catalog.ts'
import { maskPastedKeys, MAX_MASKED_LENGTH } from './connections/mask.ts'
import { mcpServerOf } from './tool-policy.ts'

/** How many steps a turn keeps. */
export const TRACE_MAX_STEPS = 200
/** How many bytes a turn's trace may hold, serialised. */
export const TRACE_MAX_BYTES = 256 * 1024
/** How long a trace is kept, in days. */
export const TRACE_DAYS = 30
/** The longest reflection kept, in characters. */
export const REFLECTION_CHARS = 8000
/** The longest tool argument or result kept, in characters. */
export const TOOL_CHARS = 4000

/** A channel's or a turn's id, as a path may hold it: checked before any path is made. */
const TRACE_ID = /^[A-Za-z0-9_-]{1,64}$/

/** Where a step's content comes from: labelled at the capture. */
export type TraceOrigin =
  /** A connector of the turn: the space's account, or a person's own connection. */
  | { readonly kind: 'connector'; readonly server: string; readonly account: 'space' | { readonly person: string }; readonly minRole?: Role }
  /** A note of the team's memory, by its id: its text is never copied here. */
  | { readonly kind: 'memory'; readonly noteId: string; readonly minRole?: Role }
  /** A channel's context and files: its members. */
  | { readonly kind: 'channel'; readonly channelId: string; readonly minRole?: Role }
  /** A message of a channel's history, given to the turn: shown while it is not deleted. */
  | { readonly kind: 'message'; readonly channelId: string; readonly messageId: string; readonly minRole?: Role }
  /** « Mon ordinateur »: that person's own. */
  | { readonly kind: 'machine'; readonly person: string; readonly minRole?: Role }
  /** Unknown: the turn's actor alone. */
  | { readonly kind: 'actor'; readonly minRole?: Role }
  /** What the peers' help brought: left out until the turn reveals it. */
  | { readonly kind: 'help'; readonly minRole?: Role }
  /** What the council brought: left out until the turn reveals it. */
  | { readonly kind: 'council'; readonly minRole?: Role }

/** Which call of a turn a step belongs to: a code, never an agent nor a model. */
export type TracePart = 'answer' | 'worker' | 'synthesis' | 'peer' | 'reading' | 'council' | 'verifier' | 'revision'

/**
 * What a step is. `call`: one call of the engine for a part of the turn (its writing, its
 * check, its correction…), which the workflow runs as a child session; `subagent`: an agent
 * that call delegated to (a session under a call's session), under its call (`parent`).
 */
export type TraceStepType = 'memory' | 'reasoning' | 'tool-call' | 'compaction' | 'call' | 'subagent'

/** One step as kept on the disk: never served as such. */
export interface StoredStep {
  readonly id: string
  readonly part: TracePart
  readonly type: TraceStepType
  readonly at: string
  durationMs?: number
  /** The step this one runs under (a sub-agent's steps). */
  readonly parent?: string
  readonly origins: readonly TraceOrigin[]
  text?: string
  textTruncated?: true
  server?: string
  tool?: string
  arguments?: string
  argumentsTruncated?: true
  result?: string
  resultTruncated?: true
  isError?: boolean
  /** Its masking failed: kept without content, masked for every reader. */
  secretCheck?: 'failed'
  /** A tool call still waiting for its result (live only). */
  pending?: true
}

/** A turn's trace as kept on the disk. */
export interface StoredTrace {
  readonly v: 1
  readonly turnId: string
  readonly channelId: string
  readonly actor: string
  readonly startedAt: string
  finishedAt?: string
  truncated?: 'steps' | 'bytes' | 'capture'
  readonly steps: StoredStep[]
}

/** A sub-session's or the turn's own event, as the runner hands it on. */
export interface TraceEvent {
  readonly type: string
  readonly data?: unknown
}

/** What the runner calls on each event of a call's sessions. */
export type TraceListener = (event: TraceEvent, session: TraceSession) => void

/**
 * Which session an event is of: the turn's own, a call's (`child`, a session under the
 * turn's), or an agent a call delegated to (`parent`: the session it runs under).
 */
export interface TraceSession {
  readonly id: string
  readonly child: boolean
  readonly parent?: string
}

/** @param suffix - a call's suffix in the turn (turns.ts). @returns its part. */
export function partOf(suffix: string): TracePart {
  if (suffix === '') return 'answer'
  if (/^w\d+$/.test(suffix)) return 'worker'
  if (suffix === 's') return 'synthesis'
  if (suffix.startsWith('hr')) return 'reading'
  if (suffix.startsWith('h')) return 'peer'
  if (/^v\d*$/.test(suffix)) return 'verifier'
  if (suffix === 'r') return 'revision'
  return 'council'
}

/** @param origins - some origins. @returns them once each, in their first order. */
function distinct(origins: readonly TraceOrigin[]): TraceOrigin[] {
  const seen = new Set<string>()
  const kept: TraceOrigin[] = []
  for (const origin of origins) {
    const key = JSON.stringify(origin)
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(origin)
  }
  return kept
}

/**
 * The tools of the approvals server whose card every member of the turn's channel reads
 * (api.ts files it in the running turn's channel; visibility.ts canReadApproval). Any other
 * of its tools, a future one too, is the actor's alone: a connection, a personal note, a
 * note moved, a task that may aim at a person's lane, a list or a card read from elsewhere.
 */
export const SHARED_APPROVAL_TOOLS: ReadonlySet<string> = new Set(['request_approval', 'propose_agent', 'propose_context', 'ask_peers'])

/**
 * @param server - a tool's server. @param servers - the servers the call was given.
 * @param actor - who the turn acts for. @param spaceServer - whether a server is the space's.
 * @param tool - the tool's name on its server. @returns the origin of what its tools bring.
 * A server the call was not given, or a tool of no server: the actor's alone.
 */
export function connectorOrigin(
  server: string | undefined, servers: readonly string[], actor: string,
  spaceServer: (server: string) => boolean = () => false, tool?: string,
): TraceOrigin {
  if (server === undefined || !servers.includes(server)) return { kind: 'actor' }
  // The approvals server, by exact tool: closed for any tool not known as a shared card's.
  if (server === 'approvals') {
    return tool !== undefined && SHARED_APPROVAL_TOOLS.has(tool) && spaceServer(server)
      ? { kind: 'connector', server, account: 'space' }
      : { kind: 'actor' }
  }
  if (server === 'machine') return { kind: 'machine', person: actor }
  // A catalog connection is the actor's own (the turn leaves it out when they lack it).
  if (connectionEntry(server) !== undefined) return { kind: 'connector', server, account: { person: actor } }
  // Closed by default: the space's account only for a server known as the space's.
  return spaceServer(server) ? { kind: 'connector', server, account: 'space' } : { kind: 'actor' }
}

/**
 * @param stream - an assistant message's timed stream (its records).
 * @returns how long its reflection ran, from its first chunk to its last, or undefined
 * when the stream carries none.
 */
function reflectionMs(stream: unknown): number | undefined {
  if (!Array.isArray(stream)) return undefined
  let first: number | undefined
  let last: number | undefined
  for (const record of stream) {
    const run = record as { type?: unknown; time0?: unknown; dt?: unknown }
    if (run.type !== 'reasoning-chunks' || typeof run.time0 !== 'number' || !Array.isArray(run.dt)) continue
    const gaps = run.dt.filter((gap): gap is number => typeof gap === 'number' && Number.isFinite(gap))
    const end = run.time0 + gaps.reduce((total, gap) => total + gap, 0)
    first = first === undefined ? run.time0 : Math.min(first, run.time0)
    last = last === undefined ? end : Math.max(last, end)
  }
  return first === undefined || last === undefined ? undefined : Math.max(0, last - first)
}

/** @returns a step's id: random, it says neither its rank nor how many steps there are. */
const stepId = (): string => randomBytes(4).toString('hex')

/**
 * @param text - what to keep. @param known - the actor's keys. @param limit - the longest kept.
 * @returns it masked then cut, or undefined when the masking failed.
 */
function masked(text: string, known: readonly string[], limit: number): { text: string; truncated: boolean } | undefined {
  try {
    const bounded = text.length > MAX_MASKED_LENGTH ? text.slice(0, MAX_MASKED_LENGTH) : text
    const out = maskPastedKeys(bounded, known).text
    return out.length > limit ? { text: out.slice(0, limit), truncated: true } : { text: out, truncated: text.length > bounded.length }
  } catch {
    return undefined
  }
}

/** @param blocks - a message's content. @param type - the blocks' type. @returns their texts joined. */
function textsOf(blocks: unknown, type: string): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block): block is { type: string; text: string } => typeof block === 'object' && block !== null
      && (block as { type?: unknown }).type === type && typeof (block as { text?: unknown }).text === 'string')
    .map(block => block.text)
    .join('')
}

/**
 * A turn's trace while it runs: fed by the runner's listener of each call, kept in
 * memory (the route reads it there while the turn runs), written once at its end.
 */
export class TurnTrace {
  readonly #trace: StoredTrace
  readonly #known: readonly string[] | undefined
  readonly #now: () => Date
  readonly #spaceServer: (server: string) => boolean
  /** A capture threw: nothing more is kept. */
  #broken = false
  /** Everything seen so far in the turn: what the next reasoning, compaction, sub-agent or tool arguments may carry. */
  #seen: TraceOrigin[] = []
  #bytes = 0
  /** A tool call waiting for its result, by its call id. */
  readonly #open = new Map<string, StoredStep>()
  /** A sub-session's step, by the sub-session's id. */
  readonly #children = new Map<string, StoredStep>()
  /** A compaction under way, by its id. */
  readonly #compactions = new Map<string, StoredStep>()
  /**
   * @param meta - the turn, its channel, its actor, its start.
   * @param known - the secrets to mask (the actor's keys, the process's own); undefined when
   * they could not be read (every step then keeps no content). @param now - the clock.
   * @param spaceServer - whether a server is known as the space's own account (closed by default).
   */
  constructor(
    meta: { readonly turnId: string; readonly channelId: string; readonly actor: string; readonly startedAt: string },
    known: readonly string[] | undefined,
    now: () => Date = () => new Date(),
    spaceServer: (server: string) => boolean = () => false,
  ) {
    this.#trace = { v: 1, ...meta, steps: [] }
    this.#known = known
    this.#now = now
    this.#spaceServer = spaceServer
    this.#bytes = JSON.stringify(this.#trace).length
  }

  /** @returns how many steps are kept. */
  get steps(): number {
    return this.#trace.steps.length
  }

  /** @param origins - what the next calls read (the prompt's history, its channel, its notes). */
  read(origins: readonly TraceOrigin[]): void {
    this.#seen = distinct([...this.#seen, ...origins])
  }

  /**
   * @param noteIds - the notes a call's prompt carries: one memory step each, and their
   * origins added to everything seen.
   * @param part - the call.
   */
  notes(noteIds: readonly string[], part: TracePart): void {
    for (const noteId of noteIds) {
      const origin: TraceOrigin = { kind: 'memory', noteId }
      this.read([origin])
      this.#add({ part, type: 'memory', origins: [origin] })
    }
  }

  /** @param step - a new step, without its id and time. @returns it as kept, or undefined when the trace is full. */
  #add(step: Omit<StoredStep, 'id' | 'at'>): StoredStep | undefined {
    if (this.#trace.truncated !== undefined) return undefined
    if (this.#trace.steps.length >= TRACE_MAX_STEPS) {
      this.#trace.truncated = 'steps'
      return undefined
    }
    const kept: StoredStep = { id: stepId(), at: this.#now().toISOString(), ...step }
    const size = JSON.stringify(kept).length + 1
    if (this.#bytes + size > TRACE_MAX_BYTES) {
      this.#trace.truncated = 'bytes'
      return undefined
    }
    this.#bytes += size
    this.#trace.steps.push(kept)
    return kept
  }

  /** @param step - a kept step that ended now. @param since - when it began, in ms. */
  #ended(step: StoredStep, since: number): void {
    const before = JSON.stringify(step).length
    step.durationMs = Math.max(0, this.#now().getTime() - since)
    if (!this.#grew(step, before)) delete step.durationMs
  }

  /** @param step - a kept step that grew. @param before - its size before. @returns whether it still fits. */
  #grew(step: StoredStep, before: number): boolean {
    const after = JSON.stringify(step).length
    if (this.#bytes - before + after <= TRACE_MAX_BYTES) {
      this.#bytes += after - before
      return true
    }
    return false
  }

  /** @param text - a text to keep. @param limit - its bound. @returns it masked and cut, or undefined when unmasked. */
  #mask(text: string, limit: number): { text: string; truncated: boolean } | undefined {
    if (this.#known === undefined) return undefined
    return masked(text, this.#known, limit)
  }

  /**
   * @param part - the call. @param servers - the servers it was given.
   * @returns the listener its runner calls with each event of its sessions.
   */
  listener(part: TracePart, servers: readonly string[]): TraceListener {
    // What the peers or the council bring stays hidden until revealed: their own steps, and
    // everything seen after them, carry it.
    const hiddenBy: TraceOrigin | undefined = part === 'peer' || part === 'reading'
      ? { kind: 'help' }
      : part === 'council' ? { kind: 'council' } : undefined
    return (event, session) => {
      // A capture cut: nothing more is kept, and the cut is said, unless one was said before.
      if (this.#broken) return
      try {
        if (hiddenBy !== undefined) this.read([hiddenBy])
        this.#capture(part, servers, event, session)
      } catch (error) {
        this.#broken = true
        this.#trace.truncated ??= 'capture'
        throw error
      }
    }
  }

  /** @param part - the call. @param servers - its servers. @param event - an event of its sessions. @param session - which. */
  #capture(part: TracePart, servers: readonly string[], event: TraceEvent, session: TraceSession): void {
    const child = session.child ? this.#child(session.id, part, session.parent) : undefined
    if (session.child && child === undefined) return
    const under = child === undefined ? {} : { parent: child.id }
    if (event.type === 'assistant/message') {
      const data = event.data as { message?: { content?: unknown }; stream?: unknown } | undefined
      const content = data?.message?.content
      const thought = textsOf(content, 'reasoning')
      if (thought.trim() !== '') {
        const cut = this.#mask(thought, REFLECTION_CHARS)
        const lasted = reflectionMs(data?.stream)
        this.#add({
          part, type: 'reasoning', ...under, origins: [...this.#seen],
          ...(lasted === undefined ? {} : { durationMs: lasted }),
          ...(cut === undefined ? { secretCheck: 'failed' as const } : { text: cut.text, ...(cut.truncated ? { textTruncated: true as const } : {}) }),
        })
      }
      for (const block of Array.isArray(content) ? content : []) {
        const call = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }
        if (call.type !== 'tool-call' || typeof call.name !== 'string') continue
        const server = mcpServerOf(call.name)
        const tool = server === undefined ? call.name : call.name.slice(`mcp__${server}__`.length)
        const own = connectorOrigin(server, servers, this.#trace.actor, this.#spaceServer, tool)
        const args = this.#mask(typeof call.arguments === 'string' ? call.arguments : '', TOOL_CHARS)
        // Its arguments read everything seen before it; its result brings its own connector.
        const step = this.#add({
          part, type: 'tool-call', ...under, origins: distinct([...this.#seen, own]), pending: true,
          ...(server === undefined ? {} : { server }), tool,
          ...(args === undefined ? { secretCheck: 'failed' as const } : { arguments: args.text, ...(args.truncated ? { argumentsTruncated: true as const } : {}) }),
        })
        this.read([own])
        if (step !== undefined && typeof call.id === 'string') this.#open.set(call.id, step)
      }
      this.#lasted(child)
      return
    }
    if (event.type === 'tool/result') {
      const data = event.data as { message?: { toolCallId?: unknown; content?: unknown; isError?: unknown } } | undefined
      const id = data?.message?.toolCallId
      const step = typeof id === 'string' ? this.#open.get(id) : undefined
      if (step === undefined || typeof id !== 'string') return
      this.#open.delete(id)
      const before = JSON.stringify(step).length
      delete step.pending
      step.durationMs = Math.max(0, this.#now().getTime() - Date.parse(step.at))
      step.isError = data?.message?.isError === true
      if (step.secretCheck === undefined) {
        const result = this.#mask(textsOf(data?.message?.content, 'text'), TOOL_CHARS)
        if (result === undefined) {
          delete step.arguments
          delete step.argumentsTruncated
          step.secretCheck = 'failed'
        } else {
          step.result = result.text
          if (result.truncated) step.resultTruncated = true
        }
      }
      if (!this.#grew(step, before)) {
        // Over the bound: the result goes, said.
        delete step.result
        delete step.resultTruncated
        step.resultTruncated = true
        this.#grew(step, before)
        this.#trace.truncated = 'bytes'
      }
      this.#lasted(child)
      return
    }
    const compactionId = (event.data as { compactionId?: unknown } | undefined)?.compactionId
    if (event.type === 'compaction/start') {
      const step = this.#add({ part, type: 'compaction', ...under, origins: [...this.#seen] })
      if (step !== undefined && typeof compactionId === 'string') this.#compactions.set(compactionId, step)
    } else if (event.type === 'compaction/end' && typeof compactionId === 'string') {
      const step = this.#compactions.get(compactionId)
      this.#compactions.delete(compactionId)
      if (step !== undefined) this.#ended(step, Date.parse(step.at))
    }
    this.#lasted(child)
  }

  /** @param child - a sub-agent's step, when the event was its: it lasts until now. */
  #lasted(child: StoredStep | undefined): void {
    if (child !== undefined) this.#ended(child, Date.parse(child.at))
  }

  /**
   * @param session - a sub-session's id. @param part - its call.
   * @param parent - the session it runs under, when it is not the turn's own: a delegated agent.
   * @returns the step its steps run under: the engine's call, or the sub-agent under its call.
   */
  #child(session: string, part: TracePart, parent?: string): StoredStep | undefined {
    const known = this.#children.get(session)
    if (known !== undefined) return known
    const under = parent === undefined ? undefined : this.#children.get(parent)
    // A delegated agent whose call was not kept (the bound reached): nothing to hang it under.
    if (parent !== undefined && under === undefined) return undefined
    const step = this.#add(under === undefined
      ? { part, type: 'call', origins: [...this.#seen] }
      : { part, type: 'subagent', parent: under.id, origins: [...this.#seen] })
    if (step === undefined) return undefined
    this.#children.set(session, step)
    return step
  }

  /** @returns the trace as it stands (a copy). */
  snapshot(): StoredTrace {
    return structuredClone(this.#trace)
  }

  /** @param at - when the turn ended. @returns the trace to keep, every call answered or not. */
  finish(at: string): StoredTrace {
    this.#trace.finishedAt = at
    for (const step of this.#open.values()) delete step.pending
    this.#open.clear()
    return this.snapshot()
  }
}

/** The turns running now, by id: the route reads their trace here. */
const LIVE = new Map<string, TurnTrace>()

/** @param turnId - a turn. @param trace - its trace, while it runs. */
export function liveTraceStart(turnId: string, trace: TurnTrace): void {
  LIVE.set(turnId, trace)
}

/** @param turnId - a turn that ended. */
export function liveTraceEnd(turnId: string): void {
  LIVE.delete(turnId)
}

/** @param turnId - a turn. @returns its trace while it runs. */
export function liveTrace(turnId: string): StoredTrace | undefined {
  return LIVE.get(turnId)?.snapshot()
}

/** @param dataDir - the space's data root (/state). @returns the traces' folder. */
export const tracesFolder = (dataDir: string): string => join(dataDir, 'traces')

/** @param folder - a folder of the traces. @throws when it is not a real folder. */
async function ownFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  if (!(await lstat(folder)).isDirectory()) throw new Error('a traces folder is not a folder')
  await chmod(folder, 0o700)
}

/**
 * Keep a turn's trace: a new file in its channel's folder, renamed over the old one.
 * @param folder - the traces' folder. @param trace - the trace.
 * @throws when an id is not one, or the disk refuses.
 */
export async function writeTrace(folder: string, trace: StoredTrace): Promise<void> {
  if (!TRACE_ID.test(trace.channelId) || !TRACE_ID.test(trace.turnId)) throw new Error('a trace is named after its channel and its turn')
  await ownFolder(folder)
  const channel = join(folder, trace.channelId)
  await ownFolder(channel)
  const temporary = join(channel, `.${trace.turnId}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(trace), { mode: 0o600, flag: 'wx' })
    await rename(temporary, join(channel, `${trace.turnId}.json`))
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/** @param folder - the traces' folder. @param channelId - its channel. @param turnId - the turn. @returns its trace, or undefined. */
export async function readTrace(folder: string, channelId: string, turnId: string): Promise<StoredTrace | undefined> {
  if (!TRACE_ID.test(channelId) || !TRACE_ID.test(turnId)) return undefined
  const file = await open(join(folder, channelId, `${turnId}.json`), constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ELOOP' || error.code === 'ENOTDIR') return undefined
    throw error
  })
  if (file === undefined) return undefined
  try {
    const trace = JSON.parse(await file.readFile('utf8')) as StoredTrace
    return trace.v === 1 && trace.turnId === turnId && trace.channelId === channelId && Array.isArray(trace.steps) ? trace : undefined
  } finally {
    await file.close()
  }
}

/** @param folder - the traces' folder. @param channelId - a channel. @param turnIds - the turns of a deleted message. */
export async function dropTraces(folder: string, channelId: string, turnIds: readonly string[]): Promise<void> {
  if (!TRACE_ID.test(channelId)) return
  for (const id of turnIds) if (TRACE_ID.test(id)) await rm(join(folder, channelId, `${id}.json`), { force: true })
}

/**
 * Drop the traces past their retention, in the traces' folder only: at start, then once a day.
 * @param folder - the traces' folder. @param now - the moment. @param days - how long one is kept.
 * @returns the files counted before and after, and how many were dropped.
 */
export async function purgeTraces(
  folder: string, now: Date, days = TRACE_DAYS,
): Promise<{ before: number; after: number; dropped: number }> {
  const list = async (dir: string): Promise<string[]> => readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  })
  let before = 0
  let dropped = 0
  const found = await lstat(folder).catch(() => undefined)
  if (found === undefined || !found.isDirectory()) return { before: 0, after: 0, dropped: 0 }
  for (const channel of await list(folder)) {
    if (!TRACE_ID.test(channel)) continue
    const dir = join(folder, channel)
    const kind = await lstat(dir).catch(() => undefined)
    // Never through a link: only the folder's own sub-folders are read.
    if (kind === undefined || !kind.isDirectory()) continue
    for (const name of await list(dir)) {
      const file = join(dir, name)
      const entry = await lstat(file).catch(() => undefined)
      if (entry === undefined || !entry.isFile()) continue
      before += 1
      // By the turn's end, else the file's time (no end, or unreadable).
      const ended = await endOf(file)
      if (now.getTime() - (ended ?? entry.mtimeMs) <= days * 24 * 3_600_000) continue
      await rm(file, { force: true })
      dropped += 1
    }
    // An emptied channel folder goes too.
    if ((await list(dir)).length === 0) await rmdir(dir).catch(() => undefined)
  }
  return { before, after: before - dropped, dropped }
}

/**
 * @param step - a kept step. @returns whether it came of the peers' help, of the council:
 * their own steps, and every step that saw them.
 */
export function hiddenBy(step: Pick<StoredStep, 'part' | 'origins'>): { readonly help: boolean; readonly council: boolean } {
  return {
    help: step.part === 'peer' || step.part === 'reading' || step.origins.some(origin => origin.kind === 'help'),
    council: step.part === 'council' || step.origins.some(origin => origin.kind === 'council'),
  }
}

/** @param trace - a kept trace. @returns how many of its steps came of the help only, of the council only, of both. */
export function hiddenCounts(trace: StoredTrace): { help: number; council: number; both: number } {
  const counts = { help: 0, council: 0, both: 0 }
  for (const step of trace.steps) {
    const by = hiddenBy(step)
    if (by.help && by.council) counts.both += 1
    else if (by.help) counts.help += 1
    else if (by.council) counts.council += 1
  }
  return counts
}

/**
 * @param trace - a kept trace.
 * @returns where its reasoning steps came from, once each: « plain » (none of the help nor of
 * the council), « help », « council », « both »; empty when it holds no reasoning step.
 */
export function reasoningKinds(trace: StoredTrace): ('plain' | 'help' | 'council' | 'both')[] {
  const kinds = new Set<'plain' | 'help' | 'council' | 'both'>()
  for (const step of trace.steps) {
    if (step.type !== 'reasoning') continue
    const by = hiddenBy(step)
    kinds.add(by.help && by.council ? 'both' : by.help ? 'help' : by.council ? 'council' : 'plain')
  }
  return [...kinds].sort()
}

/** @param file - a trace's file. @returns its turn's end, in ms, when it holds one (never through a link). */
async function endOf(file: string): Promise<number | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const finishedAt = (JSON.parse(await handle.readFile('utf8')) as { finishedAt?: unknown }).finishedAt
      const ended = typeof finishedAt === 'string' ? Date.parse(finishedAt) : Number.NaN
      return Number.isFinite(ended) ? ended : undefined
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

/** @param file - a path. @returns whether it exists (for the tests). */
export async function exists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false)
}

/** What the reader may read now: the route builds it from the rights of the moment. */
export interface TraceAccess {
  /** The reader. */
  readonly reader: string
  /** Their role now, when they hold one. */
  readonly role: Role | undefined
  /** @returns whether the reader is a member of that channel now. */
  readonly member: (channelId: string) => boolean
  /** @returns whether that message is still there (not deleted). */
  readonly messageKept: (channelId: string, messageId: string) => boolean
  /** The notes this reader reads now, by id (valid, not moved, not erased); absent: unreadable or gone. */
  readonly notes: ReadonlyMap<string, { readonly kind: string; readonly scope: string; readonly text: string }>
  /** The connectors' labels (the catalog's). */
  readonly label?: (server: string) => string | undefined
}

/**
 * A step as served. `type` tells an engine call (`call`, its `code` « call-<part> »:
 * Rédaction, Vérification, Correction…) from a delegated agent (`subagent`, under its call by
 * `parent`). A trace kept before the fourteenth stored every call as `subagent`: one without
 * `parent` is served as the call it was.
 */
export type ServedStep =
  | ({
    readonly id: string
    readonly part: TracePart
    readonly type: TraceStepType
    readonly at: string
    readonly durationMs?: number
    readonly parent?: string
    readonly code: string
    readonly label: string
  } & Record<string, unknown>)
  | { readonly id: string; readonly masked: true; readonly code: 'step-restricted' | 'step-unchecked' }

/** A trace as served. */
export interface ServedTrace {
  readonly turnId: string
  readonly status: string
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly kept: boolean
  readonly code?: 'trace-none' | 'trace-expired'
  readonly truncated?: 'steps' | 'bytes' | 'capture'
  readonly steps: readonly ServedStep[]
  readonly current?: Record<string, unknown>
}

/**
 * @param origin - a step's origin. @param trace - its trace. @param access - the reader's rights now.
 * @returns whether the reader may read it now.
 */
export function readable(origin: TraceOrigin, trace: Pick<StoredTrace, 'channelId' | 'actor'>, access: TraceAccess): boolean {
  const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()
  // The role asked: the reader's at least equal to it; no role, no step that asks one.
  if (origin.minRole !== undefined && (access.role === undefined || compareRoles(access.role, origin.minRole) < 0)) return false
  switch (origin.kind) {
    case 'connector':
      return origin.account === 'space' ? access.member(trace.channelId) : same(origin.account.person, access.reader)
    case 'memory':
      return access.notes.has(origin.noteId)
    case 'channel':
      return access.member(origin.channelId)
    case 'message':
      return access.member(origin.channelId) && access.messageKept(origin.channelId, origin.messageId)
    case 'machine':
      return same(origin.person, access.reader)
    case 'actor':
      return trace.actor !== '' && same(trace.actor, access.reader)
    // Not a right: what the peers or the council brought is left out until revealed (servedTrace).
    case 'help':
    case 'council':
      return true
    default:
      return false
  }
}

/** What each part's call is called on the screen. */
export const CALL_LABELS: Readonly<Record<TracePart, string>> = {
  answer: 'Rédaction',
  verifier: 'Vérification',
  revision: 'Correction',
  worker: 'Recherche',
  synthesis: 'Synthèse',
  peer: 'Avis d’un pair',
  reading: 'Lecture de l’aide',
  council: 'Conseil',
}

/** @param step - a kept step. @returns its type as served: a call kept as `subagent` before the fourteenth is a call. */
function servedType(step: StoredStep): TraceStepType {
  return step.type === 'subagent' && step.parent === undefined ? 'call' : step.type
}

/** @param step - a kept step. @param access - for the labels. @returns its code and label, in the core's words. */
function labelOf(step: StoredStep, access: TraceAccess): { code: string; label: string } {
  switch (step.type) {
    case 'reasoning': return { code: 'reasoning', label: 'Réflexion' }
    case 'memory': return { code: 'memory-note', label: 'Note de mémoire lue' }
    case 'compaction': return { code: 'compaction', label: 'Contexte résumé' }
    case 'call': return { code: `call-${step.part}`, label: CALL_LABELS[step.part] }
    case 'subagent': return step.parent === undefined
      ? { code: `call-${step.part}`, label: CALL_LABELS[step.part] }
      : { code: 'subagent', label: 'Sous-agent' }
    default: {
      const connector = step.server === undefined ? 'Outil' : access.label?.(step.server) ?? step.server
      return { code: 'tool', label: `${connector} : ${step.tool ?? ''}` }
    }
  }
}

/**
 * A trace as one reader may get it now (a pure function: the route gathers the rights).
 * @param trace - the kept trace, or undefined when none is kept.
 * @param turn - the turn as the message holds it.
 * @param access - the reader's rights of the moment.
 * @param now - the moment (for `current`). @param days - the retention.
 * @returns what is served.
 */
export function servedTrace(
  trace: StoredTrace | undefined,
  turn: {
    readonly id: string
    readonly status: string
    readonly startedAt?: string
    readonly finishedAt?: string
    readonly traceSteps?: number
    readonly help?: TurnHelp
    readonly council?: TurnCouncil
  },
  access: TraceAccess,
  now: Date = new Date(),
  days = TRACE_DAYS,
): ServedTrace {
  const head = {
    turnId: turn.id, status: turn.status,
    ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
    ...(turn.finishedAt === undefined ? {} : { finishedAt: turn.finishedAt }),
  }
  if (trace === undefined) {
    // Kept once (its count in the state), and its days past: purged; else never kept.
    const ended = turn.finishedAt === undefined ? undefined : Date.parse(turn.finishedAt)
    const expired = (turn.traceSteps ?? 0) > 0 && ended !== undefined && now.getTime() - ended > days * 24 * 3_600_000
    return { ...head, kept: false, code: expired ? 'trace-expired' : 'trace-none', steps: [] }
  }
  // The peers' help and the council, read in the turn as it stands now: until revealed, their
  // steps and every step that saw them are left out (not masked), for every reader.
  const helpShown = turn.help !== undefined && helpRevealed(turn.help)
  const councilShown = turn.council !== undefined && councilRevealed(turn.council)
  const present = (step: StoredStep): boolean => {
    const by = hiddenBy(step)
    return (helpShown || !by.help) && (councilShown || !by.council)
  }
  const kept = trace.steps.filter(present)
  const shown = (step: StoredStep): boolean => step.origins.every(origin => readable(origin, trace, access))
  const steps = kept.map((step): ServedStep => {
    const base = {
      id: step.id, part: step.part, type: servedType(step), at: step.at,
      ...(step.durationMs === undefined ? {} : { durationMs: step.durationMs }),
    }
    // Masked: its id, and why; nothing else of it.
    if (step.secretCheck === 'failed') return { id: step.id, masked: true, code: 'step-unchecked' }
    if (!shown(step)) return { id: step.id, masked: true, code: 'step-restricted' }
    const { code, label } = labelOf(step, access)
    const content: Record<string, unknown> = {}
    if (step.type === 'reasoning') {
      content.text = step.text ?? ''
      if (step.textTruncated === true) content.textTruncated = true
    } else if (step.type === 'memory') {
      const origin = step.origins.find(candidate => candidate.kind === 'memory')
      const note = origin?.kind === 'memory' ? access.notes.get(origin.noteId) : undefined
      if (note !== undefined) content.note = { kind: note.kind, scope: note.scope, text: note.text }
    } else if (step.type === 'tool-call') {
      content.tool = { connector: step.server ?? '', name: step.tool ?? '' }
      content.arguments = step.arguments ?? ''
      if (step.argumentsTruncated === true) content.argumentsTruncated = true
      if (step.pending !== true) {
        content.result = step.result ?? ''
        content.isError = step.isError === true
        if (step.resultTruncated === true) content.resultTruncated = true
      }
    }
    return { ...base, ...(step.parent === undefined ? {} : { parent: step.parent }), code, label, ...content }
  })
  const open = turn.status === 'running' ? [...kept].reverse().find(step => step.pending === true) : undefined
  const served = open === undefined ? undefined : steps.find(step => step.id === open.id)
  const current = open === undefined || served === undefined
    ? undefined
    : 'masked' in served
      ? { masked: true, code: served.code }
      : {
        type: servedType(open), sinceMs: Math.max(0, now.getTime() - Date.parse(open.at)), code: served.code, label: served.label,
        ...(served.tool === undefined ? {} : { tool: served.tool }),
      }
  return {
    ...head, kept: true,
    ...(trace.truncated === undefined ? {} : { truncated: trace.truncated }),
    steps,
    ...(current === undefined ? {} : { current }),
  }
}
