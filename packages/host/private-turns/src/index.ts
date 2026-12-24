/**
 * Private turns: a turn that reads a member's own PC leaves nothing written by
 * the engine. This plugin takes the place of four rows of the composition
 * (sessions, projections, oversized results, images), hands every ordinary
 * session to the very same code, and keeps a private one in memory.
 *
 * Only the code of a turn marks a session, through `ctx.privateTurns.run`:
 * no tool, no prompt and no setting of a model reaches it. Not mounted, or with
 * one of the four rows still answered by another provider, `ready` is false and
 * the turn is refused by its runner.
 * @module @deepseek-ai/dsh-host-private-turns
 */
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import type { Config as AttachmentConfig } from '@deepseek-ai/dsh-attachment-local'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionProjectionCache } from '@deepseek-ai/dsh-session-projection-cache'
import type { Config as ProjectionConfig } from '@deepseek-ai/dsh-session-projection-cache'
import { SpillLocator } from '@deepseek-ai/dsh-spill'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import { LocalSpillStore } from '@deepseek-ai/dsh-spill-local'
import type { Config as SpillConfig } from '@deepseek-ai/dsh-spill-local'
import { mountSessions } from './persistence.ts'
import { PrivateScope, SCOPE } from './scope.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    privateTurns: PrivateTurns
  }
}

/** The settings of the rows this plugin takes the place of, as they were. */
export interface Config {
  readonly sessions: jsonl.Config
  readonly projections: ProjectionConfig
  readonly spill?: SpillConfig
  readonly attachments?: AttachmentConfig
}

/** The services that would write a session, a view of it, an oversized result or an image. */
const SERVICES = ['sessionPersistence', 'sessionProjectionCache', 'spillStore', 'attachments'] as const

/** What a turn's runner asks. */
export class PrivateTurns extends Service {
  // TypeScript's `private`: a service is read through a proxy, which has no `#` field.
  private readonly scope: PrivateScope

  /** @param ctx - where it is provided. @param scope - which sessions are private. */
  constructor(ctx: Context, scope: PrivateScope) {
    super(ctx, 'privateTurns')
    this.scope = scope
  }

  /** @returns whether nothing of a private turn would be written: the four services in place are this plugin's. */
  get ready(): boolean {
    return SERVICES.every(name => (this.ctx.get(name) as { [SCOPE]?: PrivateScope } | undefined)?.[SCOPE] === this.scope)
  }

  /**
   * Run a private turn.
   * @param id - the session it creates. @param work - the whole turn.
   * @returns what it returns. Refused when anything could be written.
   */
  run<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (!this.ready) return Promise.reject(new Error('private turns are not active'))
    return this.scope.run(id, work)
  }
}

export const name = 'private-turns'

export const Config: z<Config> = z.object({
  sessions: jsonl.Config,
  projections: SessionProjectionCache.Config,
  spill: LocalSpillStore.Config,
  attachments: LocalAttachmentStore.Config,
})

/**
 * Mount the four services and the gate.
 * @param ctx - the plugin's context.
 * @param config - the settings of the rows replaced.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const scope = new PrivateScope()

  await mountSessions(ctx, jsonl, config.sessions, scope)

  ctx.plugin(class PrivateProjectionCache extends SessionProjectionCache {
    readonly [SCOPE] = scope
    override write(session: Session): Promise<void> {
      return scope.has(session.id) ? Promise.resolve() : super.write(session)
    }

    /** A cold read writes its row back: there is none to make of a private session. */
    override coldSnapshot(...input: Parameters<SessionProjectionCache['coldSnapshot']>): ReturnType<SessionProjectionCache['coldSnapshot']> {
      const [meta, inherited, events] = input
      if (!scope.has(meta.id)) return super.coldSnapshot(...input)
      return this.ctx.sessionProjections.restore({}, events, SessionLogOffset(0), meta, inherited).snapshot
    }
  }, config.projections)

  ctx.plugin(class PrivateSpillStore extends LocalSpillStore {
    readonly [SCOPE] = scope
    /** Nothing is kept past what the model is shown: it is told so, and asks for less. */
    override saveText(input: SaveTextSpill): Promise<SpillRef> {
      if (!scope.has(input.owner.sessionId) && !scope.running) return super.saveText(input)
      return Promise.resolve({
        locator: SpillLocator('(not kept)'), bytes: Buffer.byteLength(input.content),
        retrievalHint: 'The rest was not kept. Ask the tool again for a smaller part.',
      })
    }
  }, config.spill ?? {})

  ctx.plugin(class PrivateAttachmentStore extends LocalAttachmentStore {
    readonly [SCOPE] = scope
    private refuse(): void {
      if (scope.running) throw new Error('an image or a file is not kept in a private turn')
    }

    override async saveImages(...input: Parameters<LocalAttachmentStore['saveImages']>): ReturnType<LocalAttachmentStore['saveImages']> {
      this.refuse()
      return super.saveImages(...input)
    }

    override async saveImage(...input: Parameters<LocalAttachmentStore['saveImage']>): ReturnType<LocalAttachmentStore['saveImage']> {
      this.refuse()
      return super.saveImage(...input)
    }

    override async saveFile(...input: Parameters<LocalAttachmentStore['saveFile']>): ReturnType<LocalAttachmentStore['saveFile']> {
      this.refuse()
      return super.saveFile(...input)
    }

    override async saveFileStream(...input: Parameters<LocalAttachmentStore['saveFileStream']>): ReturnType<LocalAttachmentStore['saveFileStream']> {
      this.refuse()
      return super.saveFileStream(...input)
    }
  }, config.attachments ?? {})

  ctx.plugin({ name: 'private-turns-gate', apply(own: Context) { new PrivateTurns(own, scope) } })
}
