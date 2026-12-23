/** The program's side against a real relay process and a real hub, then against a space that lies. */
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import {
  PC_CLOSE, PC_PATH, PC_SUBPROTOCOL, keyId, newKeyPair, nonce, openEnvelope, privateKeyPem, publicKeyText, readEnvelope,
  relayPass, sealPayload,
} from '@deepseek-ai/dsh-host-mndt/src/pc/protocol.ts'
import type { PcPayload } from '@deepseek-ai/dsh-host-mndt/src/pc/protocol.ts'
import { startRelay, startSpace, until } from '../../../packages/host/mndt/tests/support/pcBench.ts'
import type { Relay, Space } from '../../../packages/host/mndt/tests/support/pcBench.ts'
import { ActivityLog } from '../src/activity.ts'
import { PcLink, spaceOrigin } from '../src/link.ts'
import { LinkVault } from '../src/vault.ts'
import type { LinkRecord } from '../src/vault.ts'

// Real processes and files put on disk: a busy machine makes them slow, not wrong.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const lea = 'lea@exemple.fr'
const max = 'max@exemple.fr'
const ORIGIN = 'https://equipe.exemple.fr'

/** Stands for the system's vault: what matters here is that the file does not hold the key in clear. */
const protector = (available = true) => ({
  isAvailable: () => available,
  seal: (text: string) => Buffer.from(Buffer.from(text, 'utf8').map(byte => byte ^ 0x5a)),
  open: (sealed: Buffer) => Buffer.from(sealed.map(byte => byte ^ 0x5a)).toString('utf8'),
})

interface Program {
  readonly link: PcLink
  readonly dir: string
  readonly vault: LinkVault
  readonly activity: ActivityLog
}

function program(url: string, options: { dir?: string; available?: boolean; monotonic?: () => number; version?: string } = {}): Program {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'mndt-link-'))
  const vault = new LinkVault(dir, protector(options.available))
  const activity = new ActivityLog(join(dir, 'activite.jsonl'))
  const link = new PcLink({
    vault, activity, version: options.version ?? '0.1.0', onChange: () => undefined, retryMs: 20,
    connect: (_origin, headers) => new WebSocket(`${url}${PC_PATH}`, PC_SUBPROTOCOL, { headers }), ...(options.monotonic === undefined ? {} : { monotonic: options.monotonic }),
  })
  return { link, dir, vault, activity }
}

describe('the address', () => {
  it('is a plain https one, never http nor one with a name or a password', () => {
    expect(spaceOrigin(' equipe.exemple.fr/salon?x=1 ')).toBe(ORIGIN)
    expect(spaceOrigin(ORIGIN)).toBe(ORIGIN)
    for (const bad of ['', 'http://equipe.exemple.fr', 'ws://x.fr', 'https://a:b@x.fr', 'file:///c:/x', 'pas une adresse']) expect(spaceOrigin(bad)).toBeUndefined()
  })
})

describe('the program and its space', () => {
  let relay: Relay
  let space: Space
  const programs: Program[] = []
  const run = (options?: Parameters<typeof program>[1]): Program => {
    const made = program(relay.publicUrl, options)
    programs.push(made)
    return made
  }
  beforeEach(async () => { relay = await startRelay(); space = await startSpace(relay, [lea, max], { requestMs: 500 }) })
  afterEach(async () => { for (const { link } of programs.splice(0)) link.stop(); space.stop(); await relay.stop() })

  /** Pair a program with a member, as two people at two screens would. */
  async function pair(made: Program, member = lea, name = 'Bureau'): Promise<string> {
    expect(made.link.pair(ORIGIN)).toBe(true)
    await until(() => made.link.view().pairing !== undefined, 'a code')
    await new Promise((resolve) => { setTimeout(resolve, 60) })
    const { code, digits } = made.link.view().pairing as { code: string; digits: string }
    const claimed = space.hub.claim(member, code)
    expect(claimed.digits).toBe(digits)
    space.hub.confirm(member, claimed.id, name)
    await until(() => made.link.view().pairing?.member === member, 'the person shown')
    await made.link.accept(member)
    await until(() => made.link.view().state === 'online', 'a linked PC')
    return space.hub.list(member).find(pc => pc.name === name)?.id as string
  }

  it('pairs, answers a ping, and comes back after a restart', async () => {
    const first = run()
    const id = await pair(first)
    expect(first.link.view()).toMatchObject({ member: lea, name: 'Bureau', origin: ORIGIN })
    expect((await space.hub.ping(lea, id)).ms).toBeLessThan(500)
    const file = join(first.dir, 'link.json')
    expect(readFileSync(file, 'utf8')).not.toMatch(/PRIVATE|lea@/)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect((await first.activity.recent()).map(entry => entry.event)).toEqual(['ping', 'connected', 'linked'])
    first.link.stop()
    await until(() => space.hub.list(lea)[0]?.state === 'offline')
    // Back after so long that its pass is worth nothing: it comes in without it, and keeps the new one.
    const old = relayPass(relay.token, id, Date.parse('2026-01-01'))
    await first.vault.write({ ...await first.vault.read() as LinkRecord, pass: old })
    const again = run({ dir: first.dir })
    await again.link.start()
    await until(() => again.link.view().state === 'online')
    await space.hub.ping(lea, id)
    await until(async () => (await again.vault.read())?.pass !== old, 'a new pass kept')
  })

  it('refused on the PC, nothing is linked and no key is kept', async () => {
    const made = run()
    made.link.pair(ORIGIN)
    await until(() => made.link.view().pairing !== undefined)
    await new Promise((resolve) => { setTimeout(resolve, 60) })
    const claimed = space.hub.claim(max, made.link.view().pairing?.code)
    space.hub.confirm(max, claimed.id, 'x')
    await until(() => made.link.view().pairing?.member === max)
    // Accepting another person than the one shown does nothing.
    await made.link.accept(lea)
    expect(existsSync(join(made.dir, 'link.json'))).toBe(false)
    made.link.cancelPairing()
    await until(() => space.hub.pairing(max, claimed.id).state === 'refused')
    expect(made.link.view()).toEqual({ state: 'unlinked' })
    expect(space.registry.all()).toEqual([])
    expect(readdirSync(made.dir)).toEqual([])
  })

  it('without the system’s vault, no code is asked and no key is written', async () => {
    const made = run({ available: false })
    made.link.pair(ORIGIN)
    expect(made.link.view()).toEqual({ state: 'unlinked', notice: 'no-vault' })
    expect(readdirSync(made.dir)).toEqual([])
  })

  it('paused by the member it answers nothing, even after a restart; a lock pauses without undoing that', async () => {
    const made = run()
    const id = await pair(made)
    made.link.lock(true)
    await until(() => space.hub.list(lea)[0]?.state === 'paused')
    await expect(space.hub.ping(lea, id)).rejects.toThrow('en pause')
    made.link.lock(false)
    await until(() => space.hub.list(lea)[0]?.state === 'online')
    await made.link.pause(true)
    made.link.lock(true)
    made.link.lock(false)
    made.link.stop()
    await until(() => space.hub.list(lea)[0]?.state === 'offline')
    const again = run({ dir: made.dir })
    await again.link.start()
    await until(() => space.hub.list(lea)[0]?.state === 'paused')
    expect(again.link.view().state).toBe('paused')
    await again.link.pause(false)
    await until(() => space.hub.list(lea)[0]?.state === 'online')
  })

  it('cut on the PC, the key goes at once and the space learns it', async () => {
    const made = run()
    await pair(made)
    await made.link.unlink()
    expect(existsSync(join(made.dir, 'link.json'))).toBe(false)
    expect(made.link.view()).toEqual({ state: 'unlinked' })
    await until(() => space.hub.list(lea).length === 0)
    await until(() => !existsSync(join(made.dir, 'unlink.json')))
  })

  it('cut on the PC without a network, the space learns it later', async () => {
    const made = run()
    await pair(made)
    const ports = [relay.publicUrl, relay.hostUrl].map(url => Number(new URL(url).port)) as [number, number]
    await relay.stop()
    await until(() => made.link.view().state === 'offline')
    await made.link.unlink()
    expect(existsSync(join(made.dir, 'link.json'))).toBe(false)
    expect(existsSync(join(made.dir, 'unlink.json'))).toBe(true)
    relay = await startRelay({ public: ports[0], host: ports[1], token: relay.token })
    await until(() => space.hub.list(lea).length === 0, 'the cut told')
    // The PC is linked again, with a new key.
    await pair(made, max)
  })

  it('cut from the space, connected or not, the PC forgets its key', async () => {
    const made = run()
    const id = await pair(made)
    await space.hub.unlink(lea, id)
    await until(() => made.link.view().state === 'unlinked')
    expect(made.link.view().notice).toBe('revoked')
    await until(() => !existsSync(join(made.dir, 'link.json')), 'the key gone')

    const other = run()
    const second = await pair(other)
    other.link.stop()
    await space.hub.unlink(lea, second)
    const again = run({ dir: other.dir })
    await again.link.start()
    await until(() => again.link.view().notice === 'revoked')
    await until(() => !existsSync(join(other.dir, 'link.json')), 'the key gone')
  })

  it('its member’s role gone, the link is suspended and kept; the role back, it works again', async () => {
    const made = run()
    const id = await pair(made)
    expect((await made.vault.read())?.pass?.startsWith(`${id}.`)).toBe(true)
    space.roles.members.delete(lea)
    await space.hub.sweepRoles()
    await until(() => made.link.view().state === 'suspended', 'a suspended PC')
    expect(made.link.view()).toMatchObject({ member: lea, name: 'Bureau' })
    expect(existsSync(join(made.dir, 'link.json'))).toBe(true)
    space.roles.members.add(lea)
    made.link.reconnect()
    await until(() => made.link.view().state === 'online', 'a PC back online')
    await space.hub.ping(lea, id)
  })

  it('the relay gone and back, the PC comes back by itself', async () => {
    const made = run()
    const id = await pair(made)
    const ports = [relay.publicUrl, relay.hostUrl].map(url => Number(new URL(url).port)) as [number, number]
    await relay.stop()
    await until(() => made.link.view().state === 'offline')
    await expect(space.hub.ping(lea, id)).rejects.toThrow('connecté')
    relay = await startRelay({ public: ports[0], host: ports[1], token: relay.token })
    await until(() => made.link.view().state === 'online', 'a PC back online')
    await space.hub.ping(lea, id)
  })
})

/** A space whose every word the test chooses. */
class LyingSpace {
  readonly keys = newKeyPair()
  readonly pc = newKeyPair()
  readonly deviceId = keyId(publicKeyText(this.pc.publicKey))
  readonly instance = keyId(publicKeyText(this.keys.publicKey))
  readonly heard: PcPayload[] = []
  readonly closes: number[] = []
  readonly sessionId = 'session-1'
  #server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  #socket: WebSocket | undefined
  greet: (hello: PcPayload) => void = () => undefined

  async url(): Promise<string> {
    if (this.#server.address() === null) await new Promise((resolve) => { this.#server.once('listening', resolve) })
    this.#server.on('connection', (socket) => {
      this.#socket = socket
      socket.on('close', (code) => { this.closes.push(code) })
      socket.on('message', (data) => {
        const text = (data as Buffer).toString()
        const envelope = readEnvelope(text)
        const payload = envelope === undefined || envelope === 'version'
          ? JSON.parse(text) as PcPayload
          : openEnvelope(envelope, 'device', this.pc.publicKey) as PcPayload
        this.heard.push(payload)
        if (payload.type === 'hello') this.greet(payload)
      })
    })
    return `ws://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }

  say(payload: PcPayload, key = this.keys.privateKey, speaker: 'host' | 'device' = 'host'): void {
    this.#socket?.send(sealPayload(speaker, key, { instance: this.instance, deviceId: this.deviceId, ...payload }))
  }

  challenge(hello: PcPayload, change: Partial<PcPayload> = {}): void {
    this.say({ type: 'challenge', sessionId: this.sessionId, deviceNonce: hello.deviceNonce, hostNonce: nonce(), now: Date.now(), ...change })
  }

  ready(change: Partial<PcPayload> = {}): void {
    this.say({ type: 'ready', sessionId: this.sessionId, member: lea, minVersion: '0.1.0', generation: 3, ...change })
  }

  request(change: Partial<PcPayload> = {}): void {
    this.say({ type: 'request', sessionId: this.sessionId, seq: 1, requestId: 'r1', member: lea, op: 'ping', args: {}, expiresAt: Date.now() + 10_000, ...change })
  }

  close(): void {
    this.#server.close()
    for (const client of this.#server.clients) client.terminate()
  }
}

describe('a space that lies', () => {
  let lying: LyingSpace
  let made: Program
  beforeEach(async () => {
    lying = new LyingSpace()
    made = program(await lying.url())
    await made.vault.write({
      origin: ORIGIN, privateKey: privateKeyPem(lying.pc.privateKey), deviceId: lying.deviceId,
      instanceKey: publicKeyText(lying.keys.publicKey),
      member: lea, name: 'Bureau', confirmed: true, generation: 2, paused: false,
    })
  })
  afterEach(() => { made.link.stop(); lying.close() })

  const refusedWith = async (greet: (hello: PcPayload) => void): Promise<void> => {
    lying.greet = greet
    await made.link.start()
    await until(() => lying.closes.length > 0, 'a line the PC cut')
    expect(lying.closes[0]).toBe(PC_CLOSE.PROTOCOL)
    expect(await made.vault.read()).toMatchObject({ member: lea })
  }

  it('signed by another key, played back from a PC’s side, or for another PC', async () => {
    const other = newKeyPair().privateKey
    await refusedWith((hello) => { lying.say({ type: 'challenge', sessionId: 'x', deviceNonce: hello.deviceNonce, hostNonce: nonce(), now: Date.now() }, other) })
    expect(lying.heard.map(message => message.type)).not.toContain('auth')
  })

  it.each([
    ['in the PC’s direction', (space: LyingSpace, hello: PcPayload) => { space.say({ type: 'challenge', sessionId: 'x', deviceNonce: hello.deviceNonce, hostNonce: nonce(), now: Date.now() }, space.keys.privateKey, 'device') }],
    ['for another PC', (space: LyingSpace, hello: PcPayload) => { space.challenge(hello, { deviceId: 'A'.repeat(22) }) }],
    ['with an old nonce', (space: LyingSpace, hello: PcPayload) => { space.challenge(hello, { deviceNonce: nonce() }) }],
    ['a cut with an old nonce', (space: LyingSpace) => { space.say({ type: 'revoked', deviceNonce: nonce() }) }],
    ['for another person', (space: LyingSpace, hello: PcPayload) => { space.challenge(hello); space.ready({ member: max }) }],
  ])('%s: the PC cuts the line and keeps its link', async (_what, greet) => {
    await refusedWith((hello) => { greet(lying, hello) })
  })

  const answered = async (change: Partial<PcPayload>): Promise<PcPayload | undefined> => {
    lying.greet = (hello) => { lying.challenge(hello); lying.ready(); lying.request(change) }
    await made.link.start()
    await until(() => lying.closes.length > 0 || lying.heard.some(message => message.type === 'result'), 'an answer')
    return lying.heard.find(message => message.type === 'result')
  }

  it.each([
    ['for another person', { member: max }, 'pc-refused'],
    ['an operation it does not have', { op: 'read' }, 'pc-refused'],
    ['an argument', { args: { path: 'C:\\' } }, 'pc-refused'],
    ['a field unknown', { extra: 1 }, 'pc-refused'],
    ['too late', { expiresAt: Date.now() - 1 }, 'pc-expired'],
    ['a deadline too far', { expiresAt: Date.now() + 3_600_000 }, 'pc-expired'],
    ['no deadline', { expiresAt: undefined }, 'pc-expired'],
  ])('a request %s is refused', async (_what, change, code) => {
    expect(await answered(change)).toMatchObject({ ok: false, code, requestId: 'r1' })
  })

  it('a request skipped, or of another session, is not answered', async () => {
    expect(await answered({ seq: 2 })).toBeUndefined()
    expect(lying.closes[0]).toBe(PC_CLOSE.PROTOCOL)
  })

  it('a request played again is not answered twice', async () => {
    lying.greet = (hello) => { lying.challenge(hello); lying.ready(); lying.request(); lying.request() }
    await made.link.start()
    await until(() => lying.closes.length > 0)
    expect(lying.heard.filter(message => message.type === 'result')).toHaveLength(1)
  })

  it('a wrong clock on the PC changes nothing: the space’s is followed', async () => {
    made.link.stop()
    const shifted = program(await lying.url(), { dir: made.dir, monotonic: () => performance.now() + 9e9 })
    lying.greet = (hello) => { lying.challenge(hello); lying.ready(); lying.request() }
    await shifted.link.start()
    await until(() => lying.heard.some(message => message.type === 'result'))
    expect(lying.heard.find(message => message.type === 'result')).toMatchObject({ ok: true })
    shifted.link.stop()
  })

  it('says the latest registry it saw, and that it must be updated', async () => {
    lying.greet = (hello) => { lying.challenge(hello); lying.ready({ minVersion: '0.2.0' }) }
    await made.link.start()
    await until(() => made.link.view().state === 'outdated')
    await until(() => lying.heard.length > 1, 'the proof heard')
    expect(lying.heard[1]).toMatchObject({ type: 'auth', generation: 2 })
    await until(async () => (await made.vault.read())?.generation === 3)
  })
})
