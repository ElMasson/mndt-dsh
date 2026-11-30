/**
 * What a turn did on its actor's computer (« Mon ordinateur »), noted by the API
 * as each action answers and taken once when the turn settles, as the refused
 * tools are (machine-tools.ts). The capture is the last one only, by sobriety.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MachineActivityEntry } from './core/index.ts'

/** The entries a turn keeps, the last ones. */
export const MAX_MACHINE_ACTIVITY = 20
/** The longest command kept on an entry. */
export const MAX_ACTIVITY_COMMAND = 200
/** A run that never settles (a crash) must not grow the map without end. */
const MAX_RUNS_NOTED = 200
/**
 * The runs whose capture is held in memory (several MB each): one run acts at a
 * time (machine-tools.ts exclusive), the steps of a few turns may interleave;
 * a mission or a scheduled run never takes its own.
 */
const MAX_CAPTURES_HELD = 8
/** How long a capture is kept on the disk: it can show its person's mailbox or files (coordination, 30/11). */
export const CAPTURE_DAYS = 7
/** The most a space may set (MNDT_CAPTURE_DAYS in its model.env). */
export const MAX_CAPTURE_DAYS = 30

/**
 * @param raw - the space's MNDT_CAPTURE_DAYS.
 * @param warn - told when it is not usable.
 * @returns the days a capture is kept: 1 to MAX_CAPTURE_DAYS, CAPTURE_DAYS when unset or unusable.
 */
export function captureDays(raw: string | undefined, warn: (line: string) => void): number {
  const value = (raw ?? '').trim()
  if (value === '') return CAPTURE_DAYS
  const days = Number(value)
  if (Number.isInteger(days) && days >= 1 && days <= MAX_CAPTURE_DAYS) return days
  warn(`mndt: MNDT_CAPTURE_DAYS is not a whole number of days from 1 to ${MAX_CAPTURE_DAYS}: captures are kept ${CAPTURE_DAYS} days`)
  return CAPTURE_DAYS
}
const CAPTURE_NAME = /^[A-Za-z0-9_-]{1,80}$/

interface Noted {
  entries: MachineActivityEntry[]
  /** The last capture, base64 PNG. */
  png?: string
}

const noted = new Map<string, Noted>()

/** @param runId - the run (a turn's id). @returns its record, created at the first note. */
function recordOf(runId: string): Noted {
  let record = noted.get(runId)
  if (record === undefined) {
    record = { entries: [] }
    noted.set(runId, record)
    while (noted.size > MAX_RUNS_NOTED) {
      const oldest = noted.keys().next().value
      if (oldest === undefined) break
      noted.delete(oldest)
    }
  }
  return record
}

/** @param url - an address as served (servedAction). @returns its host, or undefined. */
function hostOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

/**
 * Note one action that answered, from its operation and its served answer.
 * Reading the page (text, screenshot) adds no entry, unless it shows a page
 * other than the last one noted (a click that navigated); its capture becomes
 * the turn's. The text typed is never kept: it can be a password.
 * @param runId - the turn.
 * @param kind - browser, desktop or terminal.
 * @param operation - what was asked (op, url, command…).
 * @param served - the answer as served (url and title already filtered by servedAction).
 * @param at - when.
 */
export function noteMachineAction(
  runId: string,
  kind: string,
  operation: Readonly<Record<string, unknown>>,
  served: Readonly<Record<string, unknown>>,
  at: string,
): void {
  if (runId === '') return
  const record = recordOf(runId)
  const op = typeof operation.op === 'string' ? operation.op : undefined
  const url = typeof served.url === 'string' ? served.url : undefined
  const title = typeof served.title === 'string' ? served.title : undefined
  const host = hostOf(url)
  const onHost = host === undefined ? {} : { host }
  const page = (): MachineActivityEntry =>
    ({ at, kind: 'page', ...(url === undefined ? {} : { url }), ...onHost, ...(title === undefined ? {} : { title }) })
  let entry: MachineActivityEntry | undefined
  if (kind === 'terminal') {
    const command = typeof operation.command === 'string' ? [...operation.command].slice(0, MAX_ACTIVITY_COMMAND).join('') : undefined
    entry = { at, kind: 'command', ...(command === undefined || command === '' ? {} : { command }) }
  } else if (op === 'goto' || op === 'open') {
    entry = page()
  } else if (op === 'click') {
    entry = { at, kind: 'click', ...onHost }
  } else if (op === 'fill' || op === 'type' || op === 'key') {
    entry = { at, kind: 'type', ...onHost }
  } else if ((op === 'text' || op === 'screenshot') && url !== undefined) {
    const last = [...record.entries].reverse().find(candidate => candidate.url !== undefined)
    if (last?.url !== url) entry = page()
  }
  if (entry !== undefined) {
    record.entries.push(entry)
    if (record.entries.length > MAX_MACHINE_ACTIVITY) record.entries.splice(0, record.entries.length - MAX_MACHINE_ACTIVITY)
  }
  if (typeof served.png === 'string' && served.png !== '') {
    record.png = served.png
    const holding = [...noted.entries()].filter(([, other]) => other !== record && other.png !== undefined)
    for (const [, other] of holding.slice(0, Math.max(0, holding.length - (MAX_CAPTURES_HELD - 1)))) {
      delete other.png
      other.entries = other.entries.map(({ capture: _capture, ...rest }) => rest)
    }
    // The capture belongs to the last entry: the flag moves with it.
    record.entries = record.entries.map(({ capture: _capture, ...rest }) => rest)
    const lastIndex = record.entries.length - 1
    if (lastIndex >= 0) record.entries[lastIndex] = { ...record.entries[lastIndex] as MachineActivityEntry, capture: true }
  }
}

/** @param runId - a settling turn. @returns what it did and its last capture, forgotten here. */
export function takeMachineActivity(runId: string): { readonly entries: readonly MachineActivityEntry[]; readonly png?: string } {
  const record = noted.get(runId)
  noted.delete(runId)
  if (record === undefined) return { entries: [] }
  // A capture with no entry to carry it (reads only): the capture is not kept.
  const carried = record.entries.some(entry => entry.capture === true)
  return { entries: record.entries, ...(carried && record.png !== undefined ? { png: record.png } : {}) }
}

/** @param dataDir - the space's data root. @returns its captures' folder: outside every channel's files. */
export const capturesFolder = (dataDir: string): string => join(dataDir, 'machine-captures')

/**
 * Keep a turn's capture on the disk, and drop those past their retention.
 * @param folder - the captures' folder. @param turnId - the turn. @param png - base64.
 * @param now - the moment. @param days - how long one is kept.
 * @returns how many old captures were dropped.
 */
export async function keepCapture(folder: string, turnId: string, png: string, now: Date, days = CAPTURE_DAYS): Promise<number> {
  if (!CAPTURE_NAME.test(turnId)) throw new Error('a capture is named after its turn')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await writeFile(join(folder, `${turnId}.png`), Buffer.from(png, 'base64'), { mode: 0o600 })
  return purgeCaptures(folder, now, days)
}

/**
 * Drop the captures past their retention: at each new one, and once a day
 * (gateway.ts), so that a space whose computers are no longer used keeps none.
 * @param folder - the captures' folder. @param now - the moment. @param days - how long one is kept.
 * @returns how many were dropped.
 */
export async function purgeCaptures(folder: string, now: Date, days: number): Promise<number> {
  const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  let dropped = 0
  for (const name of names) {
    const file = join(folder, name)
    if (!name.endsWith('.png') || now.getTime() - (await stat(file)).mtimeMs <= days * 24 * 3_600_000) continue
    await rm(file, { force: true })
    dropped += 1
  }
  return dropped
}

/** @param folder - the captures' folder. @param turnId - the turn. @returns its capture, or undefined when none is kept. */
export async function readCapture(folder: string, turnId: string): Promise<Buffer | undefined> {
  if (!CAPTURE_NAME.test(turnId)) return undefined
  return readFile(join(folder, `${turnId}.png`)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
}

/** @param folder - the captures' folder. @param turnIds - the turns of a deleted message. */
export async function dropCaptures(folder: string, turnIds: readonly string[]): Promise<void> {
  for (const id of turnIds) if (CAPTURE_NAME.test(id)) await rm(join(folder, `${id}.png`), { force: true })
}
