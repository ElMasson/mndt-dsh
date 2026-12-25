/**
 * Which person a mission acts for, published where the machine tools read it.
 *
 * MCP connectors are mounted once for the workbench, so their environment cannot
 * carry one person. The mission runner therefore writes this record for the
 * duration of a run and removes it afterwards, and missions run one at a time so
 * that a tool call can never read another mission's actor.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { TurnToolRefusal } from './core/index.ts'

/**
 * Where the record lives; the connectors are configured from this path. In a
 * folder of its own: each connector runs under Landlock and may read that
 * folder, never the rest of /state (a grant on the file itself would not
 * survive the file's removal after each run).
 */
export const actorFilePath = (): string => process.env.MNDT_MISSION_ACTOR_FILE ?? '/state/actor/mission-actor.json'

/**
 * Publish the running run's actor, with a token of its own: a connector reads the
 * record ONCE per tool call and sends the token with each of its actions, and the
 * API serves an action only while that token is the published one. A call left in
 * flight after its run ended (its record removed, or the next run's published)
 * acts for nobody. Written whole, then renamed: a reader sees one run's record or
 * none, never two runs' fields mixed.
 * @param actor - who the running run acts for. @param missionId - the run's id.
 * @param signal - the run's: stopped during the hand-over, it publishes nothing and throws.
 */
export async function publishActor(actor: string, missionId: string, signal?: AbortSignal): Promise<void> {
  // The hand-over: a call the run before emitted just as it ended may still sit in a
  // connector's input, unread. It reads the record when it is received: for at least
  // handoverMs() after the record was removed, it finds none and acts for nobody,
  // instead of the next run's. The engine carries no host data in an MCP request
  // (no _meta), so this bounds the window, it does not close it: a connector would
  // have to leave a received line unread for that long.
  const handover = handoverMs()
  const since = Date.now() - lastCleared
  if (since < handover) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, handover - since)
      const stop = (): void => { clearTimeout(timer); resolve() }
      signal?.addEventListener('abort', stop, { once: true })
    })
  }
  // Stopped while it waited: nothing is published.
  if (signal?.aborted === true) throw new Error('turn stopped')
  const path = actorFilePath()
  await mkdir(dirname(path), { recursive: true })
  const staging = `${path}.${randomBytes(6).toString('hex')}.tmp`
  const token = randomBytes(24).toString('hex')
  await writeFile(staging, JSON.stringify({ actor, missionId, token }), { encoding: 'utf8', mode: 0o600 })
  await rename(staging, path)
  published = token
}

/** The token of the record this process published last, until it is cleared. */
let published: string | undefined
/**
 * The tokens of records this process cleared: void at once, even when the file could not be
 * removed (readActor). Bounded: a token is random, never published again.
 */
const voided = new Set<string>()
const MAX_VOIDED = 64

/** Every run that publishes an actor, missions and agent turns alike, in one line. */
let exclusiveQueue: Promise<unknown> = Promise.resolve()

/**
 * Run work that publishes an actor, after every such run before it: two runs
 * at once would let a tool read the other's actor (another person's mailbox).
 * @param work - the run.
 * @returns its result.
 */
export function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const next = exclusiveQueue.then(work, work)
  exclusiveQueue = next.catch(() => undefined)
  return next
}

/** The tools refused per run (a turn's id), kept until the turn settles and takes them. */
const refusals = new Map<string, TurnToolRefusal[]>()
/** A run that never settles (a crash) must not grow the map without end. */
const MAX_RUNS_NOTED = 200

/**
 * Note a tool refused during a run, once per server and kind.
 * @param runId - the run (a turn's id) the published actor names.
 * @param refusal - the server and the kind.
 */
export function noteToolRefusal(runId: string, refusal: TurnToolRefusal): void {
  if (runId === '') return
  const noted = refusals.get(runId) ?? []
  if (noted.some(entry => entry.server === refusal.server && entry.reasonKind === refusal.reasonKind)) return
  refusals.set(runId, [...noted, refusal])
  while (refusals.size > MAX_RUNS_NOTED) {
    const oldest = refusals.keys().next().value
    if (oldest === undefined) break
    refusals.delete(oldest)
  }
}

/** @param runId - a settling turn. @returns its refused tools, forgotten here. */
export function takeToolRefusals(runId: string): readonly TurnToolRefusal[] {
  const noted = refusals.get(runId) ?? []
  refusals.delete(runId)
  return noted
}

/** How long no record is published between two runs (MNDT_ACTOR_HANDOVER_MS, 200 by default). */
const handoverMs = (): number => Math.max(0, Number(process.env.MNDT_ACTOR_HANDOVER_MS ?? 200) || 0)
/** When the record was last removed. */
let lastCleared = 0

/**
 * Remove the record once the run settled or was stopped. Its token is void at once in this
 * process (the API's runOfToken), whatever the removal does; a removal that fails is said
 * (`warn`), the file left behind then acting for nobody here.
 * @param warn - the operator's line, when the caller has one.
 */
export async function clearActor(warn?: (line: string) => void): Promise<void> {
  if (published !== undefined) {
    voided.add(published)
    if (voided.size > MAX_VOIDED) voided.delete(voided.values().next().value as string)
    published = undefined
  }
  await unlink(actorFilePath()).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    warn?.(`mndt: the run's record could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}): its token is void all the same`)
  })
  lastCleared = Date.now()
}

/** The published record of the running run. */
export interface RunRecord {
  readonly actor: string
  readonly missionId: string
  /** Never served, never logged: compared only (runOfToken). */
  readonly token: string
}

/** @returns the published record (one read of one file), or undefined when no run runs. */
export async function readActor(): Promise<RunRecord | undefined> {
  const raw = await readFile(actorFilePath(), 'utf8').catch(() => '')
  if (raw.trim() === '') return undefined
  try {
    const record = JSON.parse(raw) as { actor?: unknown; missionId?: unknown; token?: unknown }
    if (typeof record.actor !== 'string' || record.actor === '') return undefined
    // A record this process cleared acts for nobody, the file left behind or not.
    if (typeof record.token === 'string' && voided.has(record.token)) return undefined
    return {
      actor: record.actor,
      missionId: typeof record.missionId === 'string' ? record.missionId : '',
      token: typeof record.token === 'string' ? record.token : '',
    }
  } catch {
    return undefined
  }
}

/**
 * @param given - the token a connector sent with an action (x-mndt-run-token).
 * @returns the running run's record when the token is its own, else undefined: a
 * call of a run that ended, or of no run, acts for nobody.
 */
export async function runOfToken(given: unknown): Promise<RunRecord | undefined> {
  if (typeof given !== 'string' || given === '') return undefined
  const running = await readActor()
  if (running === undefined || running.token === '') return undefined
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(running.token, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b) ? running : undefined
}
