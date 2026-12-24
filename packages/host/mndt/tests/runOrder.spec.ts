/**
 * pc-run-order, the bench's check of how the record passes from a stopped run to the next
 * person's: on the real record's file, watched by the bench's own watcher, it holds for the
 * runner's own gestures and bites on each fault it is there for.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearActor, publishActor } from '../src/machine-tools.ts'
// @ts-expect-error -- a plain script of the bench, without types.
import { MAX_GAP_MS, orderFaults, stepsOf, WATCHER } from '../deploy/rehearsal/run-order.mjs'

const stopped = 'arrete@example.test'
const next = 'suivant@example.test'
const quiet = { status: 'done', computer: ['stopped', 'stopped'], actions: 0 }
type Seen = { steps: string[]; gap: number; ended: boolean }
const faultsOf = orderFaults as (seen: Seen, after: typeof quiet) => string[]
let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'order-'))
  process.env.MNDT_MISSION_ACTOR_FILE = join(dir, 'mission-actor.json')
})
afterEach(() => {
  delete process.env.MNDT_MISSION_ACTOR_FILE
  rmSync(dir, { recursive: true, force: true })
})

/** @param gestures - what happens to the record once the watcher saw the stopped run's. @returns what it saw. */
async function watch(gestures: () => Promise<void>): Promise<Seen> {
  await publishActor(stopped, 'trn_stopped')
  const child = spawn(process.execPath, ['-e', WATCHER as string, join(dir, 'mission-actor.json')], { stdio: ['pipe', 'pipe', 'inherit'] })
  let text = ''
  const first = new Promise<void>((resolve) => { child.stdout.on('data', (chunk) => { text += String(chunk); resolve() }) })
  const closed = new Promise((resolve) => { child.on('close', resolve) })
  await first
  await gestures()
  await new Promise((resolve) => { setTimeout(resolve, 60) })
  child.stdin.end()
  await closed
  expect(text).not.toMatch(/token|[0-9a-f]{48}/)
  // A slow machine is the watcher's own fault to say (below), not these cases'.
  return { ...(stepsOf as (text: string, a: string, b: string) => Seen)(text, stopped, next), gap: 5 }
}

describe('pc-run-order', () => {
  it('holds when the record is removed, then the next one published', async () => {
    const seen = await watch(async () => { await clearActor(); await publishActor(next, 'trn_next'); await new Promise((resolve) => { setTimeout(resolve, 60) }); await clearActor() })
    expect(seen).toMatchObject({ steps: ['stopped', 'none', 'next', 'none'], ended: true })
    expect(faultsOf(seen, quiet)).toEqual([])
  })

  it('fails when the next actor is published before the stopped one is removed', async () => {
    const seen = await watch(async () => { await publishActor(next, 'trn_next'); await new Promise((resolve) => { setTimeout(resolve, 60) }); await clearActor() })
    expect(seen.steps).toEqual(['stopped', 'next', 'none'])
    expect(faultsOf(seen, quiet)).toContain('another record was published before the stopped run\'s was removed')
  })

  it('fails when the stopped actor is published again', async () => {
    const seen = await watch(async () => {
      await clearActor()
      await publishActor(next, 'trn_next')
      await new Promise((resolve) => { setTimeout(resolve, 60) })
      await clearActor()
      await publishActor(stopped, 'trn_stopped')
    })
    expect(faultsOf(seen, quiet)).toEqual(['the stopped run\'s record came back'])
  })

  it('fails when the tool in flight acts on the next person\'s computer, or notes an action on their turn', () => {
    const seen = { steps: ['stopped', 'none', 'next', 'none'], gap: 5, ended: true }
    expect(faultsOf(seen, { ...quiet, computer: ['stopped', 'running', 'stopped'] })).toEqual(['the next person\'s computer did not stay stopped'])
    expect(faultsOf(seen, { ...quiet, actions: 1 })).toEqual(['1 computer action(s) on the next turn'])
  })

  it('proves nothing, so fails, when the record was missed, read too rarely, cut, or never passed on', () => {
    const good = { steps: ['stopped', 'none', 'next', 'none'], gap: 5, ended: true }
    expect(faultsOf({ ...good, gap: (MAX_GAP_MS as number) + 1 }, quiet)).toHaveLength(1)
    expect(faultsOf({ ...good, ended: false }, quiet)).toHaveLength(1)
    expect(faultsOf({ ...good, steps: ['none', 'next', 'none'] }, quiet)).toHaveLength(1)
    expect(faultsOf({ ...good, steps: ['stopped'] }, quiet)).toHaveLength(2)
    expect(faultsOf(good, { ...quiet, status: 'cancelled' })).toHaveLength(1)
    expect(faultsOf(good, { ...quiet, computer: [] })).toHaveLength(1)
  })
})
