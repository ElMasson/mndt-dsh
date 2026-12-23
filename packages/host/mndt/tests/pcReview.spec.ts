/**
 * What strangers, a role table gone wrong, and an outage do to the PCs already
 * linked: nothing that lasts.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileGrants } from '../src/grants.ts'
import { MAX_RETRY_MS, PC_CLOSE, keyId, newKeyPair, nonce, publicKeyText, relayPass, retryDelay } from '../src/pc/protocol.ts'
import { roleReading } from '../src/pc/roles.ts'
import { RawPc, askPairing, claim, connectRaw, greet, linkRaw, startRelay, startSpace, until } from './support/pcBench.ts'
import type { RawIdentity, Relay, Space } from './support/pcBench.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

const own = 'own@exemple.fr'
const lea = 'lea@exemple.fr'
const from = (address: string, more: Record<string, string> = {}): { headers: Record<string, string> } => ({ headers: { 'x-forwarded-for': address, ...more } })
const DAY = 86_400_000

describe('strangers', () => {
  let relay: Relay
  let space: Space
  afterEach(async () => { space.stop(); await relay.stop() })
  const open = async (env: Record<string, string> = {}, members = [lea]): Promise<void> => {
    relay = await startRelay({}, env)
    space = await startSpace(relay, members)
  }
  /** @returns the status an opening is answered with, 101 when it is accepted. */
  const status = (address: string, more: Record<string, string> = {}): Promise<number> => new Promise((resolve) => {
    const { socket } = new RawPc(relay.publicUrl, from(address, more))
    socket.on('unexpected-response', (_request, response) => { resolve(response.statusCode ?? 0) })
    socket.on('open', () => { resolve(101) })
  })
  /** @returns a PC written as linked, without a pairing. */
  const linked = async (member: string, name: string): Promise<RawIdentity> => {
    const keys = newKeyPair()
    const publicKey = publicKeyText(keys.publicKey)
    await space.registry.link({ id: keyId(publicKey), member, name, platform: 'windows', publicKey, linkedAt: 'x' })
    return { keys, deviceId: keyId(publicKey) }
  }

  it('fill the waiting places, and a linked PC still comes in; the proven ones are never pushed out', async () => {
    await open({ RELAY_HELLO_MS: '60000' })
    const first = await connectRaw(relay, space, await linked(lea, 'un'), 0, from('5.5.5.5'))
    const strangers: RawPc[] = []
    for (let index = 0; index < 210; index += 1) strangers.push(await new RawPc(relay.publicUrl, from(`9.9.${index}.1`)).open())
    const second = await connectRaw(relay, space, await linked(lea, 'deux'), 0, from('6.6.6.6'))
    expect(second.ready.type).toBe('ready')
    await until(() => strangers.filter(pc => pc.closed === undefined).length <= 64, 'strangers cut')
    expect(strangers[0]?.closed).toBe(PC_CLOSE.TOO_MANY)
    expect(first.pc.closed).toBeUndefined()
    for (const { socket } of strangers) socket.terminate()
  })

  it('one network that takes every place gives its own up first', async () => {
    await open({ RELAY_HELLO_MS: '60000', RELAY_MAX_UNPROVEN: '6' })
    const quiet = await new RawPc(relay.publicUrl, from('7.7.7.7')).open()
    const many: RawPc[] = []
    for (let index = 0; index < 10; index += 1) many.push(await new RawPc(relay.publicUrl, from('8.8.8.8')).open())
    await until(() => many.filter(pc => pc.closed === PC_CLOSE.TOO_MANY).length === 5, 'the oldest of the many cut')
    expect(quiet.closed).toBeUndefined()
  })

  it('a connection that says nothing is cut shortly', async () => {
    await open({ RELAY_HELLO_MS: '300' })
    const silent = await new RawPc(relay.publicUrl).open()
    const since = performance.now()
    expect(await silent.close()).toBe(PC_CLOSE.PROTOCOL)
    expect(performance.now() - since).toBeLessThan(5000)
  })

  it('a pairing under way is not cut for its silence', async () => {
    await open({ RELAY_HELLO_MS: '300', RELAY_MAX_UNPROVEN: '1' })
    const { pc, offer } = await askPairing(relay, space)
    for (let index = 0; index < 3; index += 1) await new RawPc(relay.publicUrl, from(`9.9.${index}.1`)).open()
    await new Promise((resolve) => { setTimeout(resolve, 600) })
    expect(pc.closed).toBeUndefined()
    expect((await claim(space, lea, offer.code)).state).toBe('claimed')
  })

  it('are counted by /64 in IPv6, and an IPv4 address written as IPv6 is itself', async () => {
    await open()
    for (let index = 0; index < 10; index += 1) expect(await status(`2001:db8:1:2:${index}::${index}`)).toBe(101)
    expect(await status('2001:0DB8:0001:0002:ffff::1')).toBe(429)
    expect(await status('2001:db8:1:3::1')).toBe(101)
    for (let index = 0; index < 10; index += 1) expect(await status(index % 2 === 0 ? '4.3.2.1' : '::ffff:4.3.2.1')).toBe(101)
    expect(await status('::ffff:403:201')).toBe(429)
  })

  it('a whole office comes back at once from one address', async () => {
    const members = Array.from({ length: 8 }, (_, index) => `m${index}@exemple.fr`)
    await open({}, members)
    const office: RawIdentity[] = []
    for (const member of members) for (let index = 0; index < 5; index += 1) office.push(await linked(member, `pc ${index}`))
    // One after the other, and all together with their pass.
    for (const identity of office) expect((await connectRaw(relay, space, identity, 0, from('5.5.5.5'))).ready.type).toBe('ready')
    const again = await Promise.all(office.map(identity =>
      connectRaw(relay, space, identity, 0, from('5.5.5.5', { 'x-mndt-pass': relayPass(relay.token, identity.deviceId) }))))
    expect(again.map(({ ready }) => ready.type)).toEqual(office.map(() => 'ready'))
  })

  it('who burn an address’s openings do not keep out a linked PC behind it; a false pass opens nothing', async () => {
    await open()
    const identity = await linkRaw(relay, space, lea)
    const pass = relayPass(relay.token, identity.deviceId)
    const { ready } = await connectRaw(relay, space, identity)
    expect(ready.pass).toBe(pass)
    for (let index = 0; index < 10; index += 1) await status('5.5.5.5')
    expect(await status('5.5.5.5')).toBe(429)
    for (const bad of ['x', `${identity.deviceId}.${'A'.repeat(43)}`, `${'A'.repeat(22)}.${pass.split('.')[1] ?? ''}`, relayPass('autre', identity.deviceId)]) {
      expect(await status('5.5.5.5', { 'x-mndt-pass': bad })).toBe(429)
    }
    expect((await connectRaw(relay, space, identity, 0, from('5.5.5.5', { 'x-mndt-pass': pass }))).ready.type).toBe('ready')
    // Stolen, a pass opens ten times a minute, one place at a time, and no session.
    const one = await new RawPc(relay.publicUrl, from('1.1.1.1', { 'x-mndt-pass': pass })).open()
    const two = await new RawPc(relay.publicUrl, from('1.1.1.1', { 'x-mndt-pass': pass })).open()
    expect(await one.close()).toBe(PC_CLOSE.TOO_MANY)
    two.send(JSON.stringify({ v: 1, type: 'hello', deviceId: 'A'.repeat(22), deviceNonce: nonce(), appVersion: '0.1.0' }))
    expect(await two.close()).toBe(PC_CLOSE.UNKNOWN)
    expect(space.hub.list(lea)[0]?.state).toBe('online')
  })
})

describe('a role that is missing', () => {
  let relay: Relay
  let space: Space
  let dir: string
  let clock: number
  const table = (text: string): void => { writeFileSync(join(dir, 'grants.json'), text) }
  const whole = JSON.stringify({ grants: [{ subject: own, role: 'owner' }, { subject: 'Lea@exemple.fr', role: 'viewer' }] })
  /** Valid, and cut short. */
  const short = JSON.stringify({ grants: [{ subject: own, role: 'owner' }] })
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mndt-roles-'))
    clock = Date.parse('2026-12-23T08:00:00Z')
    table(whole)
    const grants = fileGrants(join(dir, 'grants.json'))
    relay = await startRelay()
    space = await startSpace(relay, [], {
      now: () => new Date(clock), requestMs: 2000, roleOf: async member => roleReading(await grants.grants(), member),
    })
  })
  afterEach(async () => { space.stop(); await relay.stop(); rmSync(dir, { recursive: true, force: true }) })
  const states = (): string[] => space.hub.list(lea).map(pc => pc.state)
  /** The roles read as they are every ten hours. */
  const pass = async (days: number): Promise<void> => {
    for (let hours = 0; hours < days * 24; hours += 10) { clock += 10 * 3_600_000; await space.hub.sweepRoles() }
  }

  it.each([
    ['an empty table', JSON.stringify({ grants: [] })],
    ['a table cut short', short],
    ['a table whose row does not read', JSON.stringify({ grants: [{ subject: own, role: 'owner' }, { subject: lea, role: 'viewr' }] })],
  ])('%s suspends at once, and the role back restores the link', async (_what, text) => {
    const identity = await linkRaw(relay, space, lea)
    const session = await connectRaw(relay, space, identity)
    table(text)
    // The request itself is refused, before any sweep.
    await expect(space.hub.ping(lea, identity.deviceId)).rejects.toMatchObject({ code: 'pc-suspended', status: 403 })
    expect(await session.pc.close()).toBe(PC_CLOSE.SUSPENDED)
    expect(states()).toEqual(['suspended'])
    expect(space.hub.summary()).toEqual([{ member: lea, pcs: 1, suspended: true }])
    const refused = await greet(relay, space, identity)
    refused.pc.send(refused.auth)
    expect(await refused.pc.close()).toBe(PC_CLOSE.SUSPENDED)
    table(whole)
    expect((await connectRaw(relay, space, identity)).ready.type).toBe('ready')
    expect(states()).toEqual(['online'])
    await until(async () => (await space.hub.journal(lea, {})).entries.length >= 6, 'the journal')
    const events = (await space.hub.journal(lea, {})).entries.map(entry => entry.event)
    expect(events.filter(event => event === 'suspended' || event === 'restored')).toEqual(['restored', 'suspended'])
    expect(events).not.toContain('revoked')
  })

  it('a table that does not read suspends nothing, serves nothing', async () => {
    const identity = await linkRaw(relay, space, lea)
    const session = await connectRaw(relay, space, identity)
    for (const text of ['', whole.slice(0, 40), '{}', 'null']) {
      table(text)
      await space.hub.sweepRoles()
      await expect(space.hub.ping(lea, identity.deviceId)).rejects.toMatchObject({ code: 'pc-unavailable' })
    }
    await pass(30)
    expect(session.pc.closed).toBeUndefined()
    expect(states()).toEqual(['online'])
  })

  it('cuts for good after seven days without a break, not before', async () => {
    const identity = await linkRaw(relay, space, lea)
    table(short)
    await space.hub.sweepRoles()
    await pass(6)
    expect(states()).toEqual(['suspended'])
    // Back for a moment: it starts again.
    table(whole)
    await space.hub.sweepRoles()
    table(short)
    await pass(6)
    expect(states()).toEqual(['suspended'])
    await pass(2)
    expect(states()).toEqual([])
    const back = await greet(relay, space, identity)
    expect(back.challenge.type).toBe('revoked')
  })

  it('days not seen, or read from a doubtful table, count for nothing', async () => {
    await linkRaw(relay, space, lea)
    table(JSON.stringify({ grants: [] }))
    await pass(30)
    expect(states()).toEqual(['suspended'])
    table(short)
    await space.hub.sweepRoles()
    // The space was stopped, or the table unreadable, for a month.
    clock += 30 * DAY
    await space.hub.sweepRoles()
    expect(states()).toEqual(['suspended'])
    await pass(8)
    expect(states()).toEqual([])
  })

  it('an administrator still cuts at once, whatever the role', async () => {
    await linkRaw(relay, space, lea)
    table(short)
    await space.hub.sweepRoles()
    expect(await space.hub.revokeAll(lea)).toBe(1)
    expect(states()).toEqual([])
  })
})

describe('trying again', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('waits longer each time, up to five minutes, never the same for all', () => {
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(1)
    expect([0, 1, 2, 8, 9, 5000].map(attempt => retryDelay(attempt))).toEqual([1000, 2000, 4000, 256_000, MAX_RETRY_MS, MAX_RETRY_MS])
    random.mockReturnValue(0)
    expect([0, 9].map(attempt => retryDelay(attempt))).toEqual([500, MAX_RETRY_MS / 2])
    expect(MAX_RETRY_MS).toBe(300_000)
  })

  it('the space does so when its relay is gone', async () => {
    const relay = await startRelay()
    const space = await startSpace(relay, [lea])
    try {
      vi.spyOn(Math, 'random').mockReturnValue(0)
      const waits = vi.spyOn(globalThis, 'setTimeout')
      await relay.stop()
      const half = (ms: number): boolean => waits.mock.calls.some(call => call[1] === ms)
      await until(() => half(500) && half(1000), 'two tries, half a wait each')
    } finally {
      space.stop()
    }
  })
})
