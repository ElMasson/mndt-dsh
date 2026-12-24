/** What happened on this PC, kept on this PC: never a content. The member erases it when they want. */
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** One line. */
export interface ActivityEntry {
  readonly at: string
  readonly event: 'linked' | 'unlinked' | 'revoked' | 'connected' | 'disconnected' | 'paused' | 'resumed' | 'ping' | 'refused'
  readonly outcome?: string
}

/** The most the file holds: beyond, its older half goes. */
const MAX_BYTES = 512 * 1024

/** The journal of this PC. */
export class ActivityLog {
  readonly #path: string
  #chain: Promise<unknown> = Promise.resolve()

  /** @param path - its file. */
  constructor(path: string) {
    this.#path = path
  }

  /** @param event - what happened. @param outcome - how it ended. */
  note(event: ActivityEntry['event'], outcome?: string): Promise<void> {
    return this.#serial(async () => {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 })
      await appendFile(this.#path, `${JSON.stringify({ at: new Date().toISOString(), event, ...(outcome === undefined ? {} : { outcome }) })}\n`, { mode: 0o600 })
      if ((await stat(this.#path)).size <= MAX_BYTES) return
      const lines = (await readFile(this.#path, 'utf8')).split('\n').filter(line => line !== '')
      await writeFile(`${this.#path}.tmp`, `${lines.slice(Math.ceil(lines.length / 2)).join('\n')}\n`, { mode: 0o600 })
      await rename(`${this.#path}.tmp`, this.#path)
    })
  }

  /** @returns the last hundred lines, newest first. */
  async recent(): Promise<ActivityEntry[]> {
    await this.#chain
    const text = await readFile(this.#path, 'utf8').catch(() => '')
    return text.split('\n').slice(-101).flatMap((line) => {
      try {
        return line === '' ? [] : [JSON.parse(line) as ActivityEntry]
      } catch {
        return []
      }
    }).reverse()
  }

  /** Erase it. */
  clear(): Promise<void> {
    return this.#serial(() => rm(this.#path, { force: true }))
  }

  #serial(work: () => Promise<void>): Promise<void> {
    const next = this.#chain.then(work, work)
    this.#chain = next.catch(() => undefined)
    return next
  }
}
