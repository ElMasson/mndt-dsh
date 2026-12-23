/** A real relay process, a real hub and a PC driven by hand, for the tests of the members' PCs. */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { PcHub } from '../../src/pc/hub.ts'
import type { PcHubOptions } from '../../src/pc/hub.ts'
import { PcJournal } from '../../src/pc/journal.ts'
import {
  PC_PATH, PC_SUBPROTOCOL, commitment, keyId, newKeyPair, nonce, openEnvelope, publicKeyText, readEnvelope, sealPayload,
} from '../../src/pc/protocol.ts'
import type { PcPayload } from '../../src/pc/protocol.ts'
import { PcRegistry } from '../../src/pc/registry.ts'

const SERVER = fileURLToPath(new URL('../../deploy/pc-relay/server.mjs', import.meta.url))

/** @param check - what must become true. @param what - said when it does not. */
export async function until(check: () => boolean | Promise<boolean>, what = 'the expected state'): Promise<void> {
  const end = Date.now() + 20_000
  while (!await check()) {
    if (Date.now() > end) throw new Error(`never reached: ${what}`)
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
}

/** A relay, as deployed: its own process. */
export interface Relay {
  readonly publicUrl: string
  readonly hostUrl: string
  readonly token: string
  readonly output: () => string
  stop(): Promise<void>
}

/** @param ports - to come back at the same place. @param env - more settings. @returns a relay that listens. */
export async function startRelay(
  ports: { readonly public?: number; readonly host?: number; readonly token?: string } = {}, env: Record<string, string> = {},
): Promise<Relay> {
  const dir = mkdtempSync(join(tmpdir(), 'mndt-relay-'))
  const token = ports.token ?? randomBytes(32).toString('hex')
  writeFileSync(join(dir, 'token'), `${token}\n`, { mode: 0o600 })
  const child: ChildProcess = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH ?? '', RELAY_TOKEN_FILE: join(dir, 'token'), RELAY_BIND: '127.0.0.1',
      PUBLIC_PORT: String(ports.public ?? 0), HOST_PORT: String(ports.host ?? 0), ...env,
    },
  })
  let output = ''
  child.stdout?.on('data', (data: Buffer) => { output += data.toString() })
  child.stderr?.on('data', (data: Buffer) => { output += data.toString() })
  const gone = new Promise<void>((resolve) => { child.once('exit', () => { resolve() }) })
  await until(() => output.includes('listening') || child.exitCode !== null, 'a listening relay')
  const found = /public (\d+), host (\d+)/.exec(output)
  if (found === null) throw new Error(`the relay did not start: ${output}`)
  return {
    publicUrl: `ws://127.0.0.1:${found[1]}`, hostUrl: `ws://127.0.0.1:${found[2]}/host`, token, output: () => output,
    stop: async () => {
      child.kill('SIGKILL')
      await gone
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** A space: its hub, what it keeps, and who holds a role. */
export interface Space {
  readonly hub: PcHub
  readonly registry: PcRegistry
  readonly journal: PcJournal
  readonly dir: string
  readonly keys: { readonly privateKey: KeyObject; readonly publicKey: KeyObject }
  /** Who holds a role, and whether the table reads, or may be whole. */
  readonly roles: { members: Set<string>; readable: boolean; whole: boolean }
  readonly warnings: string[]
  readonly state: { generation: number }
  stop(): void
}

/** @param relay - its relay. @param members - who holds a role. @param more - other options. @returns a space connected to it. */
export async function startSpace(
  relay: Relay, members: readonly string[],
  more: Partial<PcHubOptions> & { readonly dir?: string; readonly state?: { generation: number } } = {},
): Promise<Space> {
  const { dir: given, state: held, ...options } = more
  const dir = given ?? mkdtempSync(join(tmpdir(), 'mndt-pcs-'))
  const state = held ?? { generation: 0 }
  const registry = new PcRegistry(join(dir, 'pcs.json'), {
    read: () => Promise.resolve(state.generation), write: (generation) => { state.generation = generation; return Promise.resolve() },
  })
  await registry.load()
  const journal = new PcJournal(join(dir, 'journal'))
  const roles = { members: new Set(members), readable: true, whole: true }
  const warnings: string[] = []
  const keys = options.keys ?? newKeyPair()
  const hub = new PcHub({
    relayUrl: relay.hostUrl, relayToken: relay.token, keys, registry, journal,
    roleOf: member => Promise.resolve(!roles.readable ? 'unreadable' : roles.members.has(member) ? 'held' : roles.whole ? 'absent' : 'doubtful'),
    revokeAfterMs: 7 * 86_400_000,
    warn: (line) => { warnings.push(line) }, ...options,
  })
  hub.start()
  await until(() => warnings.some(line => line.includes('connected to the relay')), 'a space connected to its relay')
  return { hub, registry, journal, dir, keys, roles, warnings, state, stop: () => { hub.stop() } }
}

/** How a PC driven by hand opens its connection. */
export interface RawPcOptions {
  readonly path?: string
  readonly headers?: Record<string, string>
  readonly protocol?: string
}

/** One connection of a PC driven by hand: it says exactly what the test wants. */
export class RawPc {
  readonly socket: WebSocket
  readonly frames: string[] = []
  closed: number | undefined
  #read = 0

  constructor(url: string, options: RawPcOptions = {}) {
    this.socket = new WebSocket(`${url}${options.path ?? PC_PATH}`, options.protocol ?? PC_SUBPROTOCOL, { headers: options.headers ?? {} })
    this.socket.on('message', (data) => { this.frames.push((data as Buffer).toString()) })
    this.socket.on('close', (code) => { this.closed = code })
    this.socket.on('error', () => undefined)
  }

  /** Wait for the connection. */
  async open(): Promise<this> {
    await until(() => this.socket.readyState === WebSocket.OPEN || this.closed !== undefined, 'an open connection')
    return this
  }

  send(frame: string): void {
    this.socket.send(frame)
  }

  /** @returns the next message of the host, proven by its key. */
  async next(host: KeyObject): Promise<PcPayload> {
    await until(() => this.frames.length > this.#read, 'a message of the host')
    const envelope = readEnvelope(this.frames[this.#read] as string)
    this.#read += 1
    const payload = envelope === undefined || envelope === 'version' ? undefined : openEnvelope(envelope, 'host', host)
    if (payload === undefined) throw new Error('not signed by the host')
    return payload
  }

  /** @returns the code the connection was closed with. */
  async close(): Promise<number> {
    await until(() => this.closed !== undefined, 'a closed connection')
    return this.closed as number
  }
}

/** A linked PC's identity. */
export interface RawIdentity {
  readonly keys: ReturnType<typeof newKeyPair>
  readonly deviceId: string
}

/** @returns a pairing asked by a PC driven by hand, its code and digits ready to be claimed. */
export async function askPairing(relay: Relay, space: Space, name = 'PC de test'): Promise<{ pc: RawPc; keys: RawIdentity['keys']; offer: PcPayload; secret: string }> {
  const keys = newKeyPair()
  const secret = nonce()
  const pc = await new RawPc(relay.publicUrl).open()
  pc.send(sealPayload('device', keys.privateKey, {
    type: 'pair.start', publicKey: publicKeyText(keys.publicKey), name, platform: 'windows', appVersion: '0.1.0', commit: commitment(secret),
  }))
  const offer = await pc.next(space.keys.publicKey)
  pc.send(sealPayload('device', keys.privateKey, { type: 'pair.reveal', instance: offer.instance, pairingId: offer.pairingId, nonce: secret }))
  return { pc, keys, offer, secret }
}

/** Claim a code once the PC revealed its nonce. */
export async function claim(space: Space, member: string, code: unknown): Promise<ReturnType<PcHub['claim']>> {
  // The reveal travels: before it, the code opens nothing, which costs a try. Wait for it.
  await new Promise((resolve) => { setTimeout(resolve, 60) })
  return space.hub.claim(member, code)
}

/** @returns a PC linked to a member, its connection ended. */
export async function linkRaw(relay: Relay, space: Space, member: string, name = 'PC de test'): Promise<RawIdentity> {
  const { pc, keys, offer } = await askPairing(relay, space, name)
  const claimed = await claim(space, member, offer.code)
  space.hub.confirm(member, claimed.id, name)
  const shown = await pc.next(space.keys.publicKey)
  pc.send(sealPayload('device', keys.privateKey, { type: 'pair.accept', instance: shown.instance, pairingId: shown.pairingId, member: shown.member }))
  const done = await pc.next(space.keys.publicKey)
  await pc.close()
  return { keys, deviceId: done.deviceId as string }
}

/** A session proven by hand. */
export interface RawSession {
  readonly pc: RawPc
  readonly challenge: PcPayload
  readonly auth: string
  readonly ready: PcPayload
  /** @param payload - what the PC says. @param seq - its number. */
  say(payload: PcPayload, seq: number): void
}

/** @returns the hello of a PC, and what it proves itself with. */
export async function greet(
  relay: Relay, space: Space, identity: RawIdentity, generation = 0, options: RawPcOptions = {},
): Promise<{ pc: RawPc; challenge: PcPayload; auth: string }> {
  const pc = await new RawPc(relay.publicUrl, options).open()
  const deviceNonce = nonce()
  pc.send(JSON.stringify({ v: 1, type: 'hello', deviceId: identity.deviceId, deviceNonce, appVersion: '0.1.0' }))
  const challenge = await pc.next(space.keys.publicKey)
  const auth = sealPayload('device', identity.keys.privateKey, {
    type: 'auth', instance: challenge.instance, deviceId: identity.deviceId, sessionId: challenge.sessionId, deviceNonce,
    hostNonce: challenge.hostNonce, state: 'online', generation,
  })
  return { pc, challenge, auth }
}

/** @returns a PC connected by hand. */
export async function connectRaw(
  relay: Relay, space: Space, identity: RawIdentity, generation = 0, options: RawPcOptions = {},
): Promise<RawSession> {
  const { pc, challenge, auth } = await greet(relay, space, identity, generation, options)
  pc.send(auth)
  const ready = await pc.next(space.keys.publicKey)
  return {
    pc, challenge, auth, ready,
    say: (payload, seq) => {
      pc.send(sealPayload('device', identity.keys.privateKey, {
        ...payload, instance: keyId(publicKeyText(space.keys.publicKey)), deviceId: identity.deviceId, sessionId: challenge.sessionId, seq,
      }))
    },
  }
}
