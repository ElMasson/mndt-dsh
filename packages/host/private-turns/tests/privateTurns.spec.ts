import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { afterEach, describe, expect, it } from 'vitest'
import { meta, oneTurnLog } from '../../../session/session-persistence/tests/contract.ts'
import { PrivateTurns } from '../src/index.ts'
import { mountSessions } from '../src/persistence.ts'
import { PrivateScope, SCOPE } from '../src/scope.ts'

const closing: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of closing.splice(0).reverse()) await close() })

async function bench(): Promise<{ ctx: Context; scope: PrivateScope; files: () => Promise<string[]>; written: () => Promise<string> }> {
  const root = await mkdtemp(join(tmpdir(), 'private-turns-'))
  const ctx = new Context()
  const scope = new PrivateScope()
  closing.push(() => rm(root, { recursive: true, force: true }), async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionStore)
  await mountSessions(ctx, jsonl, { root, compression: 'none', listConcurrency: 1 }, scope)
  const files = async (): Promise<string[]> => (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
  return { ctx, scope, files, written: async () => (await Promise.all((await files()).map(file => readFile(file, 'utf8')))).join('') }
}

describe('a private session', () => {
  it('serves its turn from memory, writes no file, and is gone with its writer', async () => {
    const { ctx, scope, files } = await bench()
    await scope.run('turn', async () => {
      const handle = await ctx.sessionPersistence.create(meta('turn'))
      await handle.append(oneTurnLog())
      await handle.flush()
      expect((await handle.read()).events).toEqual(oneTurnLog())
      expect((await ctx.sessionPersistence.stat(SessionId('turn')))?.eventCount).toBe(6)
      await ctx.sessionPersistence.flush()
      expect(await ctx.sessionPersistence.list()).toEqual([])
      await handle.close()
    })
    expect(await files()).toEqual([])
    expect(await ctx.sessionPersistence.stat(SessionId('turn'))).toBeUndefined()
    await expect(ctx.sessionPersistence.open(SessionId('turn'), 'read')).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
  })

  it('takes the sessions born of it, even outside the call that began it, and the live events', async () => {
    const { ctx, scope, files } = await bench()
    await scope.run('turn', () => Promise.resolve())
    const child = await ctx.sessionPersistence.create({ ...meta('child'), parentSession: SessionId('turn') })
    const grandchild = await ctx.sessionPersistence.create({ ...meta('grandchild'), parentSession: SessionId('child') })
    expect([scope.has('child'), scope.has('grandchild')]).toEqual([true, true])
    await child.flush()
    await grandchild.flush()
    const session = ctx.sessions.create(SessionId('live'), { meta: { parentSession: SessionId('turn') } })
    const handle = await ctx.sessionPersistence.create(session.header)
    session.append('turn/start', { turn: 1 })
    expect((await handle.read()).events.map(event => event.type)).toEqual(['turn/start'])
    expect(await files()).toEqual([])
  })

  it('leaves an ordinary one to the storage below, also while a private turn runs', async () => {
    const { ctx, scope, written } = await bench()
    const ordinary = await ctx.sessionPersistence.create(meta('ordinary'))
    await scope.run('turn', async () => {
      const mine = await ctx.sessionPersistence.create(meta('turn'))
      await mine.append(oneTurnLog())
    })
    await ordinary.append(oneTurnLog())
    await ordinary.flush()
    expect(await written()).toContain('"ordinary"')
    expect(await written()).not.toContain('"turn","createdAt"')
    expect(scope.has('ordinary')).toBe(false)
  })
})

describe('the gate', () => {
  it('refuses the turn, unrun, while one of the four services is not this package’s', async () => {
    const { ctx, scope } = await bench()
    await ctx.plugin({ name: 'gate', apply(own: Context) { new PrivateTurns(own, scope) } })
    let ran = 0
    const turn = (): Promise<number> => Promise.resolve(ran += 1)
    expect(ctx.privateTurns.ready).toBe(false)
    await expect(ctx.privateTurns.run('turn', turn)).rejects.toThrow('not active')
    for (const name of ['sessionProjectionCache', 'spillStore', 'attachments']) {
      expect(ctx.privateTurns.ready).toBe(false)
      ctx.provide(name, { [SCOPE]: scope } as never)
    }
    expect(ctx.privateTurns.ready).toBe(true)
    await expect(ctx.privateTurns.run('turn', turn)).resolves.toBe(1)
    expect(ran).toBe(1)
  })
})
