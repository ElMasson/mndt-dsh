/**
 * What happened on each member's PCs (contract §12), for that member alone: one
 * file per member, beside the registry. Never a content, nor a text searched.
 *
 * An action is written before it is asked of the PC, then its end: an action
 * that cannot be written is not asked. Full, the oldest lines go.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { memberOf } from './registry.ts'

/** How long a line is kept, and the most one member's file holds. */
export const JOURNAL_DAYS = 90
export const JOURNAL_BYTES = 1024 * 1024
/** The file is cut to this once it passes JOURNAL_BYTES, so that it is not rewritten at each line. */
const JOURNAL_CUT_BYTES = 768 * 1024

/** What a line tells. */
export type PcEvent = 'linked' | 'unlinked' | 'revoked' | 'suspended' | 'restored' | 'connected' | 'disconnected' | 'paused' | 'resumed' | 'ping' | 'refused'

/** One line, as the member reads it. */
export interface PcJournalEntry {
  readonly id: string
  readonly at: string
  readonly pcId: string
  /** The PC's name when it happened: it may be cut or renamed since. */
  readonly pcName: string
  readonly event: PcEvent
  /** « started »: asked, its end never written (the service stopped meanwhile). */
  readonly outcome: string
  readonly ms?: number
}

/** The journals. */
export class PcJournal {
  readonly #dir: string
  readonly #now: () => Date
  readonly #bytes: number
  #chain: Promise<unknown> = Promise.resolve()

  /** @param dir - their folder. @param now - the clock. @param bytes - the most one file holds. */
  constructor(dir: string, now: () => Date = () => new Date(), bytes: number = JOURNAL_BYTES) {
    this.#dir = dir
    this.#now = now
    this.#bytes = bytes
  }

  /** @param member - a person. @returns their file: a digest, so that no address reaches a path. */
  #file(member: string): string {
    return join(this.#dir, `${createHash('sha256').update(memberOf(member)).digest('hex').slice(0, 32)}.jsonl`)
  }

  /**
   * Write one line. Rejects when it cannot be written.
   * @param member - whose PC. @param entry - what happened. @returns the line's identifier.
   */
  async note(member: string, entry: Omit<PcJournalEntry, 'id' | 'at'> & { readonly id?: string }): Promise<string> {
    const line: PcJournalEntry = { ...entry, id: entry.id ?? randomUUID(), at: this.#now().toISOString() }
    const path = this.#file(member)
    const work = async (): Promise<string> => {
      await mkdir(this.#dir, { recursive: true, mode: 0o700 })
      const handle = await open(path, 'a', 0o600)
      let size: number
      try {
        await handle.appendFile(`${JSON.stringify(line)}\n`, 'utf8')
        size = (await handle.stat()).size
      } finally {
        await handle.close()
      }
      // The line is kept: shortening the file is upkeep, and its failure refuses nothing.
      if (size > this.#bytes) await this.#shorten(path).catch(() => undefined)
      return line.id
    }
    const next = this.#chain.then(work, work)
    this.#chain = next.catch(() => undefined)
    return next
  }

  /** Drop the oldest lines, and those past their days. */
  async #shorten(path: string): Promise<void> {
    const since = new Date(this.#now().getTime() - JOURNAL_DAYS * 86_400_000).toISOString()
    const room = Math.min(JOURNAL_CUT_BYTES, Math.floor(this.#bytes * 0.75))
    const kept: string[] = []
    let size = 0
    for (const line of (await readFile(path, 'utf8')).split('\n').reverse()) {
      const entry = entryOf(line)
      if (entry === undefined) continue
      size += Buffer.byteLength(line) + 1
      if (entry.at < since || size > room) break
      kept.push(line)
    }
    if (kept.length === 0) {
      await unlink(path)
      return
    }
    const handle = await open(`${path}.tmp`, 'w', 0o600)
    try {
      await handle.writeFile(`${kept.reverse().join('\n')}\n`, 'utf8')
    } finally {
      await handle.close()
    }
    await rename(`${path}.tmp`, path)
  }

  /** Drop the lines past their days, in every file: at start, then once a day. */
  async sweep(): Promise<void> {
    const work = async (): Promise<void> => {
      const files = await readdir(this.#dir).catch(() => [] as string[])
      for (const file of files) if (file.endsWith('.jsonl')) await this.#shorten(join(this.#dir, file)).catch(() => undefined)
    }
    const next = this.#chain.then(work, work)
    this.#chain = next
    return next
  }

  /**
   * @param member - who reads, their own lines alone.
   * @param page - before: the last line of the page before; limit: 1 to 200.
   * @returns the lines, newest first, and where the next page starts.
   */
  async read(
    member: string, page: { readonly before?: string; readonly limit?: number } = {},
  ): Promise<{ entries: PcJournalEntry[]; nextBefore?: string }> {
    const text = await readFile(this.#file(member), 'utf8').catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 'ENOENT') return ''
      throw error
    })
    const since = new Date(this.#now().getTime() - JOURNAL_DAYS * 86_400_000).toISOString()
    // An action's end replaces its start, at its start's place.
    const byId = new Map<string, PcJournalEntry>()
    for (const line of text.split('\n')) {
      const entry = entryOf(line)
      if (entry === undefined || entry.at < since) continue
      byId.set(entry.id, { ...entry, at: byId.get(entry.id)?.at ?? entry.at })
    }
    const all = [...byId.values()].reverse()
    const from = page.before === undefined ? 0 : all.findIndex(entry => entry.id === page.before) + 1
    if (page.before !== undefined && from === 0) return { entries: [] }
    const limit = Math.min(200, Math.max(1, Math.trunc(page.limit ?? 50)))
    const entries = all.slice(from, from + limit)
    const last = entries.at(-1)
    return { entries, ...(last !== undefined && from + limit < all.length ? { nextBefore: last.id } : {}) }
  }
}

/** @param line - a line of a file. @returns it, or undefined when it is none (a line cut by a stop). */
function entryOf(line: string): PcJournalEntry | undefined {
  if (line === '') return undefined
  try {
    const entry = JSON.parse(line) as Partial<PcJournalEntry> | null
    return typeof entry?.id === 'string' && typeof entry.at === 'string' && typeof entry.event === 'string' ? entry as PcJournalEntry : undefined
  } catch {
    return undefined
  }
}
