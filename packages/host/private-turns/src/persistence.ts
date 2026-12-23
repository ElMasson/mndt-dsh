/**
 * The engine's session storage, with the private sessions held aside: those
 * live in memory, serve the turn while it runs, and are gone with it. Every
 * other session goes to the storage below, untouched.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionHandleClosedError, SessionPersistence, SessionPersistenceNotFoundError,
  SessionPersistenceRevision, SessionReadOnlyError, assertContiguous, materializeAppendBatch, materializeCreateHeader,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess, SessionHandle, SessionHandleReadResult, SessionPersistenceCreateOptions, SessionPersistenceListOptions,
  SessionPersistenceOpenOptions, SessionPersistenceSnapshot, SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'
import { SCOPE } from './scope.ts'
import type { PrivateScope } from './scope.ts'

/** One private session, in memory. */
interface Held {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionHandle['inheritedEventCount']
  readonly events: SessionEvent[]
  writer: boolean
}

/** A handle on a private session. */
class MemoryHandle implements SessionHandle {
  readonly #held: Held
  readonly #release: () => void
  #closed = false
  readonly access: SessionAccess

  constructor(held: Held, access: SessionAccess, release: () => void) {
    this.#held = held
    this.access = access
    this.#release = release
  }

  get id(): SessionId { return this.#held.header.id }
  get header(): SessionHeader { return this.#held.header }
  get inheritedEventCount(): SessionHandle['inheritedEventCount'] { return this.#held.inheritedEventCount }

  #check(operation: string, writes = false): void {
    if (this.#closed) throw new SessionHandleClosedError(this.id, operation)
    if (writes && this.access !== 'write') throw new SessionReadOnlyError(this.id, operation)
  }

  read(offset = 0, length?: number): Promise<SessionHandleReadResult> {
    return this.#promise(() => {
      this.#check('read')
      const events = this.#held.events.slice(offset, length === undefined ? undefined : offset + length)
      return { eventState: 'detached', events: structuredClone(events) }
    })
  }

  append(events: readonly SessionEvent[]): Promise<void> {
    return this.#promise(() => {
      this.#check('append', true)
      const batch = materializeAppendBatch(events)
      assertContiguous(this.id, batch, this.#held.events.length)
      this.#held.events.push(...batch)
    })
  }

  /** Nothing is ever durable here: that is the point. */
  flush(): Promise<void> {
    return this.#promise(() => { this.#check('flush', true) })
  }

  close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true
      this.#release()
    }
    return Promise.resolve()
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  #promise<T>(work: () => T): Promise<T> {
    return new Promise((resolve) => { resolve(work()) })
  }
}

/** The storage the engine sees. TypeScript's `private`: the engine calls a service through a proxy, which has no `#` field. */
export class PrivateSessionPersistence extends SessionPersistence {
  private readonly below: SessionPersistence
  private readonly scope: PrivateScope
  private readonly held = new Map<string, Held>()

  /** @param ctx - where it is provided. @param below - the storage of every other session. @param scope - which are private. */
  constructor(ctx: Context, below: SessionPersistence, scope: PrivateScope) {
    super(ctx)
    this.below = below
    this.scope = scope
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const held = this.held.get(session.id)
      // The seed was appended before the session was announced: only what follows is new.
      if (held !== undefined && event.seq === held.events.length) held.events.push(event)
    })
  }

  create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    if (!this.scope.claims(header)) return this.below.create(header, options)
    options?.signal?.throwIfAborted()
    if (this.held.has(header.id)) return Promise.reject(new SessionAlreadyExistsError(header.id))
    const snapshot = materializeCreateHeader(header)
    const held: Held = {
      header: snapshot, inheritedEventCount: options?.inheritedEventCount ?? (0 as SessionHandle['inheritedEventCount']), events: [], writer: true,
    }
    this.held.set(header.id, held)
    // The writer gone, the session is over: nothing of it stays, in memory either.
    return Promise.resolve(new MemoryHandle(held, 'write', () => { this.held.delete(header.id) }))
  }

  open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    const held = this.held.get(id)
    if (held !== undefined) {
      if (access === 'write') return Promise.reject(new SessionAlreadyOwnedError(id))
      return Promise.resolve(new MemoryHandle(held, 'read', () => undefined))
    }
    return this.scope.has(id) ? Promise.reject(new SessionPersistenceNotFoundError(id)) : this.below.open(id, access, options)
  }

  flush(): Promise<void> {
    return this.below.flush()
  }

  stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    const held = this.held.get(id)
    if (held === undefined) return this.scope.has(id) ? Promise.resolve(undefined) : this.below.stat(id, options)
    return Promise.resolve({
      header: held.header, revision: SessionPersistenceRevision(`private:${held.events.length}`), eventCount: held.events.length,
    })
  }

  /** The private ones are listed to no one. */
  list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    return this.below.list(options)
  }
}

/** The ordinary storage's plugin, as the engine ships it. */
export interface StoragePlugin<C> {
  readonly name: string
  apply(ctx: Context, config: C): Promise<void>
}

/**
 * Mount the ordinary storage under a name of its own, and above it, under the
 * name the engine reads, the one that holds the private sessions aside.
 * @param ctx - where the engine reads its storage. @param plugin - the ordinary storage.
 * @param config - its settings, unchanged. @param scope - which sessions are private.
 * @returns once both are ready.
 */
export async function mountSessions<C>(ctx: Context, plugin: StoragePlugin<C>, config: C, scope: PrivateScope): Promise<void> {
  const below = ctx.isolate('sessionPersistence')
  await below.plugin(plugin as never, config as never)
  const storage = below.get('sessionPersistence')
  if (storage === undefined) throw new Error(`${plugin.name} gave no storage`)
  await ctx.plugin({
    name: 'private-turns-sessions',
    apply(own: Context) {
      Object.assign(new PrivateSessionPersistence(own, storage, scope), { [SCOPE]: scope })
    },
  })
}
