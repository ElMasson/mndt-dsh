/**
 * Which sessions are private: the one a turn's code marks, and every session
 * born of it. Also known by the running call, for the stores that are not told
 * which session writes (an image).
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** Marks a service as one that keeps nothing of a private session, and by which scope it knows them. */
export const SCOPE = Symbol('mndt.privateScope')

/** The private sessions of this process. */
export class PrivateScope {
  /** Never emptied: a late write of an ended turn is still a private one. A few bytes each. */
  readonly #ids = new Set<string>()
  readonly #running = new AsyncLocalStorage<string>()

  /**
   * Run a turn whose session is private.
   * @param id - the session the turn is about to create. @param work - the turn, whole.
   * @returns what it returns.
   */
  run<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.#ids.add(id)
    return this.#running.run(id, work)
  }

  /** @param id - a session. @returns whether it is private. */
  has(id: string): boolean {
    return this.#ids.has(id)
  }

  /** @returns whether the running call belongs to a private turn. */
  get running(): boolean {
    return this.#running.getStore() !== undefined
  }

  /**
   * A session is about to be stored.
   * @param header - its header.
   * @returns whether it is private: marked, born of a private one, or created inside a private turn.
   */
  claims(header: { readonly id: string; readonly parentSession?: string | undefined }): boolean {
    const mine = this.#ids.has(header.id) || this.running || (header.parentSession !== undefined && this.#ids.has(header.parentSession))
    if (mine) this.#ids.add(header.id)
    return mine
  }
}
