/**
 * The members' PCs, on the host's side (contract « relier le PC d'un membre »,
 * v2, §1 to §5 and §11): who each connected PC is, the pairings under way, and
 * the requests a PC is asked.
 *
 * The host opens the connection to the relay; the relay only carries frames
 * between it and the PCs, each named by a connection number. Every proof is made
 * here: a PC's by its key, the host's by the instance's key, which the relay
 * never holds. This first lot asks one thing of a PC, « ping »: no operation
 * reaches a file.
 */
import { randomUUID } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { WebSocket } from 'ws'
import {
  HANDSHAKE_MS, MAX_FRAME_BYTES, PAIRING_MS, PC_CLOSE, REQUEST_START_MS, commitment, isNonce, isVersion, keyId, newPairingCode, nonce,
  normalCode, olderThan, openEnvelope, pairingDigits, pcName, publicKeyFrom, publicKeyText, readEnvelope, relayPass, retryDelay,
  sealPayload, unprovenPayload,
} from './protocol.ts'
import type { PcEnvelope, PcPayload, PcPresence } from './protocol.ts'
import { MAX_PCS, memberOf, nameTaken } from './registry.ts'
import type { LinkedPc, PcRegistry } from './registry.ts'
import type { PcEvent, PcJournal } from './journal.ts'
import type { RoleReading } from './roles.ts'
import { Refusal } from '../core/index.ts'

/** Why a PC, or a pairing, does not do what was asked: its code, status and sentence (contract §10). */
export const PC_REFUSALS = {
  'pc-disabled': [503, 'la liaison avec les PC n’est pas activée sur cet espace'],
  'pc-files-disabled': [503, 'la lecture de dossiers n’est pas activée sur cet espace'],
  'pc-registry-stale': [503, 'la liaison avec les PC est fermée après une restauration ; préviens un administrateur'],
  'pc-unavailable': [503, 'la liaison avec les PC est indisponible pour le moment'],
  'pc-not-found': [404, 'ce PC n’est pas relié à ton compte'],
  'pc-offline': [409, 'ton PC « {nom} » n’est pas connecté'],
  'pc-suspended': [403, 'ton accès à cet espace est suspendu : tes PC ne répondent plus aux agents'],
  'pc-paused': [409, 'ton PC « {nom} » est en pause'],
  'pc-busy': [409, 'ton PC « {nom} » répond déjà à une demande'],
  'pc-update-required': [409, 'mets à jour mndt sur ton PC « {nom} »'],
  'pc-too-many': [409, 'tu as déjà 5 PC reliés ; coupes-en un d’abord'],
  'pc-name-invalid': [400, 'ce nom n’est pas valide ou sert déjà'],
  'pc-code-invalid': [400, 'ce code n’est pas valide ou a expiré'],
  'pc-too-many-tries': [429, 'trop d’essais ; attends quelques minutes'],
  'pc-timeout': [504, 'ton PC n’a pas répondu à temps'],
} as const satisfies Record<string, readonly [number, string]>

/** A refusal's code. */
export type PcRefusalCode = keyof typeof PC_REFUSALS

/** A refusal, in the host's own words. */
export class PcRefusal extends Refusal {
  readonly code: PcRefusalCode
  readonly status: number
  constructor(code: PcRefusalCode, name = '') {
    super(PC_REFUSALS[code][1].replace('{nom}', () => name))
    this.name = 'PcRefusal'
    this.code = code
    this.status = PC_REFUSALS[code][0]
  }
}

/** The oldest program accepted. */
const MIN_VERSION = '0.1.0'
/** Pairings at once: for the space, and from one network address. */
const MAX_PAIRINGS = 20
const MAX_PAIRINGS_PER_ADDRESS = 3
/** Wrong codes a member may type, and over how long. */
const MAX_WRONG_CODES = 5
const WRONG_CODES_MS = 10 * 60_000
/** Every member's role is read again this often. */
const ROLES_EVERY_MS = 60_000
/** A connection to the relay that lasted this long was a good one. */
const STEADY_MS = 60_000
/** Frames of one PC waiting to be read: beyond, it is closed. */
const MAX_WAITING_FRAMES = 32
/** How long a finished pairing's result is still told to its page. */
const PAIRING_RESULT_MS = 10 * 60_000

/** What the page reads of a pairing. */
export type PairingState = 'claimed' | 'waiting-pc' | 'linked' | 'refused' | 'expired'

interface Pairing {
  readonly id: string
  readonly code: string
  readonly deviceKey: string
  readonly platform: 'windows'
  readonly appVersion: string
  readonly commit: string
  readonly expiresAt: number
  readonly timer: ReturnType<typeof setTimeout>
  name: string
  /** The six digits, once the PC revealed its nonce: before that, its code opens nothing. */
  digits?: string
  member?: string
  state: 'offered' | PairingState
  connection?: Connection | undefined
}

/** The first word of a linked PC, proving nothing yet. */
interface Hello {
  readonly deviceId: string
  readonly deviceNonce: string
  readonly appVersion: string
}

/** One PC's connection, as the relay names it. */
interface Connection {
  readonly id: number
  readonly address: string
  phase: 'first' | 'proving' | 'live' | 'pairing' | 'closed'
  waiting: number
  chain: Promise<void>
  timer?: ReturnType<typeof setTimeout> | undefined
  proving?: Hello & { readonly pc: LinkedPc; readonly key: KeyObject; readonly sessionId: string; readonly hostNonce: string }
  pairing?: Pairing
}

/** What a request came back with. */
interface Answer {
  readonly ok: boolean
  readonly code?: string
}

/** One authenticated PC. */
interface Session {
  readonly pc: LinkedPc
  readonly key: KeyObject
  readonly id: string
  readonly connection: Connection
  readonly appVersion: string
  presence: PcPresence
  sent: number
  received: number
  pending?: { readonly requestId: string; readonly settle: (answer: Answer | PcRefusal) => void } | undefined
}

/** What the hub needs. */
export interface PcHubOptions {
  /** The relay's inside address (`ws://…`), and the token it knows the host by. */
  readonly relayUrl: string
  readonly relayToken: string
  /** The instance's key pair. */
  readonly keys: { readonly privateKey: KeyObject; readonly publicKey: KeyObject }
  readonly registry: PcRegistry
  readonly journal: PcJournal
  /** @returns what the space's role table says of a person now. */
  readonly roleOf: (member: string) => Promise<RoleReading>
  /** How long a role is missing, without a break, before the member's PCs are cut for good. */
  readonly revokeAfterMs: number
  /** The operator's log: never an address, a PC's name nor a path. */
  readonly warn: (line: string) => void
  readonly now?: () => Date
  readonly minVersion?: string
  /** For the tests: how long a PC has to answer. */
  readonly requestMs?: number
  readonly rolesEveryMs?: number
}

/** The state a page shows of one PC. */
export interface PcView {
  readonly id: string
  readonly name: string
  readonly platform: 'windows'
  /** « suspended »: the member's role is missing; the link comes back with it. */
  readonly state: 'online' | 'paused' | 'offline' | 'suspended'
  readonly linkedAt: string
  readonly lastSeenAt?: string
  readonly appVersion?: string
  readonly updateRequired?: true
}

/** The members' PCs. */
export class PcHub {
  readonly #options: PcHubOptions
  readonly #instanceKey: string
  readonly #instance: string
  readonly #now: () => Date
  readonly #minVersion: string
  readonly #connections = new Map<number, Connection>()
  readonly #sessions = new Map<string, Session>()
  readonly #pairings = new Map<string, Pairing>()
  readonly #wrongCodes = new Map<string, number[]>()
  #relay: WebSocket | undefined
  #retry: ReturnType<typeof setTimeout> | undefined
  #roles: ReturnType<typeof setInterval> | undefined
  #attempt = 0
  #stopped = false

  /** @param options - what it needs. */
  constructor(options: PcHubOptions) {
    this.#options = options
    this.#instanceKey = publicKeyText(options.keys.publicKey)
    this.#instance = keyId(this.#instanceKey)
    this.#now = options.now ?? (() => new Date())
    this.#minVersion = options.minVersion ?? MIN_VERSION
  }

  /** Open the connection to the relay, and keep it open. */
  start(): void {
    this.#dial()
    this.#roles = setInterval(() => { void this.sweepRoles() }, this.#options.rolesEveryMs ?? ROLES_EVERY_MS)
    this.#roles.unref()
  }

  /** Close everything. */
  stop(): void {
    this.#stopped = true
    clearTimeout(this.#retry)
    clearInterval(this.#roles)
    for (const pairing of this.#pairings.values()) clearTimeout(pairing.timer)
    this.#pairings.clear()
    this.#dropAll()
    this.#relay?.terminate()
  }

  // ------------------------------------------------------------- the relay

  #dial(): void {
    if (this.#stopped) return
    const relay = new WebSocket(this.#options.relayUrl, {
      headers: { authorization: `Bearer ${this.#options.relayToken}` },
      // The relay wraps a PC's frame in one of its own, as a JSON string.
      maxPayload: 2 * MAX_FRAME_BYTES + 1024,
      perMessageDeflate: false,
      followRedirects: false,
      handshakeTimeout: 10_000,
    })
    this.#relay = relay
    let alive = true
    const beat = setInterval(() => {
      if (!alive) { relay.terminate(); return }
      alive = false
      if (relay.readyState === WebSocket.OPEN) relay.ping()
    }, 25_000)
    beat.unref()
    relay.on('pong', () => { alive = true })
    let opened: number | undefined
    relay.on('open', () => {
      opened = performance.now()
      this.#options.warn('mndt: pc: connected to the relay')
    })
    relay.on('message', (data, binary) => {
      alive = true
      if (!binary) this.#fromRelay(data as Buffer)
    })
    // « close » follows: said once there, with no detail of the network.
    relay.on('error', () => undefined)
    relay.on('close', () => {
      clearInterval(beat)
      if (this.#relay !== relay) return
      this.#relay = undefined
      this.#dropAll()
      if (this.#stopped) return
      // One that did not last is a failed try: two hosts that push each other out slow down.
      if (opened !== undefined && performance.now() - opened > STEADY_MS) this.#attempt = 0
      if (opened !== undefined || this.#attempt === 0) this.#options.warn('mndt: pc: the relay is not connected; trying again')
      this.#retry = setTimeout(() => { this.#dial() }, retryDelay(this.#attempt))
      this.#attempt += 1
      this.#retry.unref()
    })
  }

  /** The relay is gone: every PC with it. */
  #dropAll(): void {
    for (const connection of [...this.#connections.values()]) this.#gone(connection)
  }

  #fromRelay(data: Buffer): void {
    let frame: { k?: unknown; c?: unknown; d?: unknown; a?: unknown; p?: unknown }
    try {
      frame = JSON.parse(data.toString('utf8')) as typeof frame
    } catch {
      return
    }
    const id = frame.c
    if (typeof id !== 'number') return
    if (frame.k === 'open') {
      const connection: Connection = { id, address: typeof frame.a === 'string' ? frame.a : '', phase: 'first', waiting: 0, chain: Promise.resolve() }
      connection.timer = this.#later(HANDSHAKE_MS, () => { this.#close(connection, PC_CLOSE.PROTOCOL) })
      this.#connections.set(id, connection)
      if (typeof frame.p === 'string' && !this.#mayPass(frame.p)) this.#toRelay({ k: 'stranger', c: id })
      return
    }
    const connection = this.#connections.get(id)
    if (connection === undefined) return
    if (frame.k === 'close') { this.#gone(connection); return }
    if (frame.k !== 'data' || typeof frame.d !== 'string') return
    const text = frame.d
    connection.waiting += 1
    if (connection.waiting > MAX_WAITING_FRAMES) { this.#close(connection, PC_CLOSE.TOO_MANY); return }
    // One frame at a time: a proof is judged before what follows it.
    connection.chain = connection.chain.then(async () => {
      connection.waiting -= 1
      if (connection.phase !== 'closed') await this.#fromPc(connection, text)
    }).catch((error: unknown) => {
      this.#options.warn(`mndt: pc: a connection was closed on an internal error (${error instanceof Error ? error.name : 'unknown'})`)
      this.#close(connection, PC_CLOSE.PROTOCOL)
    })
  }

  #toRelay(frame: Record<string, unknown>): void {
    if (this.#relay?.readyState === WebSocket.OPEN) this.#relay.send(JSON.stringify(frame))
  }

  #send(connection: Connection, payload: PcPayload): void {
    if (connection.phase !== 'closed') this.#toRelay({ k: 'data', c: connection.id, d: sealPayload('host', this.#options.keys.privateKey, payload) })
  }

  #close(connection: Connection, code: number): void {
    if (connection.phase === 'closed') return
    this.#toRelay({ k: 'close', c: connection.id, code })
    this.#gone(connection)
  }

  #later(ms: number, work: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(work, ms)
    timer.unref()
    return timer
  }

  /** A connection ended, whoever ended it. */
  #gone(connection: Connection): void {
    if (connection.phase === 'closed') return
    connection.phase = 'closed'
    clearTimeout(connection.timer)
    this.#connections.delete(connection.id)
    const pairing = connection.pairing
    if (pairing !== undefined) {
      pairing.connection = undefined
      this.#endPairing(pairing, 'refused')
    }
    for (const session of this.#sessions.values()) if (session.connection === connection) this.#endSession(session)
  }

  #endSession(session: Session): void {
    if (this.#sessions.get(session.pc.id) === session) this.#sessions.delete(session.pc.id)
    session.pending?.settle(new PcRefusal('pc-offline', this.#nameOf(session.pc)))
    if (this.#registryServes() && this.#options.registry.get(session.pc.id) !== undefined) {
      void this.#options.registry.seen(session.pc.id, { at: this.#now().toISOString() }).catch(() => undefined)
      this.#note(session.pc, 'disconnected')
    }
  }

  #registryServes(): boolean {
    return this.#options.registry.closed === undefined
  }

  /** @returns a PC's name as it is now. */
  #nameOf(pc: LinkedPc): string {
    return (this.#registryServes() ? this.#options.registry.get(pc.id)?.name : undefined) ?? pc.name
  }

  /** A line of the member's journal that decides nothing: its failure is said to the operator. */
  #note(pc: LinkedPc, event: PcEvent, outcome = 'ok'): void {
    void this.#options.journal.note(pc.member, { pcId: pc.id, pcName: this.#nameOf(pc), event, outcome }).catch(() => {
      this.#options.warn(`mndt: pc: a journal line could not be written (${event})`)
    })
  }

  // ---------------------------------------------------------- a PC's frames

  async #fromPc(connection: Connection, text: string): Promise<void> {
    if (connection.phase === 'first') { await this.#first(connection, text); return }
    const envelope = readEnvelope(text)
    if (envelope === 'version') { this.#close(connection, PC_CLOSE.VERSION); return }
    if (envelope === undefined) { this.#close(connection, PC_CLOSE.PROTOCOL); return }
    if (connection.phase === 'proving') { await this.#prove(connection, envelope); return }
    if (connection.phase === 'pairing') { await this.#pairingFrame(connection, envelope); return }
    this.#sessionFrame(connection, envelope)
  }

  /** The first frame: « hello » in clear, or a signed « pair.start » or « unlink ». */
  async #first(connection: Connection, text: string): Promise<void> {
    if (!this.#registryServes()) { this.#close(connection, PC_CLOSE.NO_HOST); return }
    const hello = helloOf(text)
    if (hello !== undefined) { this.#challenge(connection, hello); return }
    const envelope = readEnvelope(text)
    if (envelope === 'version') { this.#close(connection, PC_CLOSE.VERSION); return }
    const claims = envelope === undefined ? undefined : unprovenPayload(envelope)
    if (envelope !== undefined && claims?.type === 'pair.start') { this.#startPairing(connection, envelope, claims); return }
    if (envelope !== undefined && claims?.type === 'unlink' && typeof claims.deviceId === 'string') {
      const pc = this.#options.registry.get(claims.deviceId)
      const key = publicKeyFrom(pc?.publicKey)
      const proven = key === undefined ? undefined : openEnvelope(envelope, 'device', key)
      if (pc !== undefined && proven?.type === 'unlink' && proven.instance === this.#instance) {
        await this.#cut([pc], 'unlinked')
      }
      // Cut now or before: its program may forget its notice either way.
      this.#close(connection, PC_CLOSE.REVOKED)
      return
    }
    this.#close(connection, PC_CLOSE.PROTOCOL)
  }

  #challenge(connection: Connection, hello: Hello): void {
    const { registry } = this.#options
    const pc = registry.get(hello.deviceId)
    if (pc === undefined) {
      if (registry.wasRevoked(hello.deviceId)) {
        this.#send(connection, { type: 'revoked', instance: this.#instance, deviceId: hello.deviceId, deviceNonce: hello.deviceNonce })
        this.#close(connection, PC_CLOSE.REVOKED)
      } else this.#close(connection, PC_CLOSE.UNKNOWN)
      return
    }
    const key = publicKeyFrom(pc.publicKey) as KeyObject
    const proving = { ...hello, pc, key, sessionId: randomUUID(), hostNonce: nonce() }
    connection.proving = proving
    connection.phase = 'proving'
    this.#send(connection, {
      type: 'challenge', instance: this.#instance, deviceId: pc.id, sessionId: proving.sessionId,
      deviceNonce: proving.deviceNonce, hostNonce: proving.hostNonce, now: this.#now().getTime(),
    })
  }

  async #prove(connection: Connection, envelope: PcEnvelope): Promise<void> {
    const proving = connection.proving
    const auth = proving === undefined ? undefined : openEnvelope(envelope, 'device', proving.key)
    if (proving === undefined || auth?.type !== 'auth' || auth.instance !== this.#instance || auth.deviceId !== proving.pc.id
      || auth.sessionId !== proving.sessionId || auth.deviceNonce !== proving.deviceNonce || auth.hostNonce !== proving.hostNonce
      || (auth.state !== 'online' && auth.state !== 'paused') || !Number.isSafeInteger(auth.generation)) {
      this.#close(connection, PC_CLOSE.PROTOCOL)
      return
    }
    const { registry } = this.#options
    // It has seen a later registry than this one: this one was restored from an older copy.
    if ((auth.generation as number) > registry.generation) {
      this.#options.warn('mndt: pc: a PC knows a later registry than this one: was an older copy restored? It is refused')
      this.#close(connection, PC_CLOSE.UNKNOWN)
      return
    }
    // The roles cannot be read: nothing is served, nothing is suspended.
    const role = await this.#checkRole(proving.pc.member)
    if (role === 'unreadable') { this.#close(connection, PC_CLOSE.NO_HOST); return }
    // Tried again by the PC: it comes back with the role.
    if (role !== 'held' && registry.get(proving.pc.id) !== undefined) { this.#close(connection, PC_CLOSE.SUSPENDED); return }
    // Cut while its role was read, or the connection ended.
    if (connection.phase !== 'proving' || registry.get(proving.pc.id) === undefined) { this.#close(connection, PC_CLOSE.REVOKED); return }
    clearTimeout(connection.timer)
    const before = this.#sessions.get(proving.pc.id)
    if (before !== undefined) this.#close(before.connection, PC_CLOSE.REPLACED)
    connection.phase = 'live'
    const session: Session = {
      pc: proving.pc, key: proving.key, id: proving.sessionId, connection, appVersion: proving.appVersion, presence: auth.state,
      sent: 0, received: 0,
    }
    this.#sessions.set(proving.pc.id, session)
    this.#toRelay({ k: 'authed', c: connection.id })
    this.#send(connection, {
      type: 'ready', instance: this.#instance, deviceId: proving.pc.id, sessionId: session.id,
      member: proving.pc.member, minVersion: this.#minVersion, generation: registry.generation, pass: this.#passOf(proving.pc.id),
    })
    void registry.seen(proving.pc.id, { at: this.#now().toISOString(), appVersion: proving.appVersion }).catch(() => undefined)
    this.#note(proving.pc, 'connected')
  }

  #sessionFrame(connection: Connection, envelope: PcEnvelope): void {
    const session = [...this.#sessions.values()].find(candidate => candidate.connection === connection)
    const message = session === undefined ? undefined : openEnvelope(envelope, 'device', session.key)
    if (session === undefined || message === undefined || message.instance !== this.#instance || message.deviceId !== session.pc.id
      || message.sessionId !== session.id || message.seq !== session.received + 1) {
      this.#close(connection, PC_CLOSE.PROTOCOL)
      return
    }
    session.received += 1
    if (message.type === 'state' && (message.state === 'online' || message.state === 'paused')) {
      if (message.state === session.presence) return
      session.presence = message.state
      this.#note(session.pc, message.state === 'paused' ? 'paused' : 'resumed')
      return
    }
    if (message.type === 'result' && typeof message.ok === 'boolean') {
      // Another request's answer, after its end: dropped.
      if (session.pending?.requestId !== message.requestId) return
      session.pending?.settle({ ok: message.ok, ...(typeof message.code === 'string' ? { code: message.code } : {}) })
      return
    }
    this.#close(connection, PC_CLOSE.PROTOCOL)
  }

  // --------------------------------------------------------------- pairing

  #startPairing(connection: Connection, envelope: PcEnvelope, claims: PcPayload): void {
    const key = publicKeyFrom(claims.publicKey)
    const start = key === undefined ? undefined : openEnvelope(envelope, 'device', key)
    const name = pcName(start?.name)
    if (start === undefined || name === undefined || start.platform !== 'windows' || !isVersion(start.appVersion) || !isNonce(start.commit)) {
      this.#close(connection, PC_CLOSE.PROTOCOL)
      return
    }
    if (olderThan(start.appVersion, this.#minVersion)) { this.#close(connection, PC_CLOSE.VERSION); return }
    const under = [...this.#pairings.values()].filter(pairing => pairing.connection !== undefined)
    if (under.length >= MAX_PAIRINGS
      || under.filter(pairing => pairing.connection?.address === connection.address).length >= MAX_PAIRINGS_PER_ADDRESS) {
      this.#close(connection, PC_CLOSE.TOO_MANY)
      return
    }
    clearTimeout(connection.timer)
    this.#toRelay({ k: 'pairing', c: connection.id })
    let code = newPairingCode()
    while ([...this.#pairings.values()].some(pairing => pairing.code === code)) code = newPairingCode()
    const pairing: Pairing = {
      id: randomUUID(), code, deviceKey: start.publicKey as string, platform: 'windows', appVersion: start.appVersion, commit: start.commit,
      expiresAt: this.#now().getTime() + PAIRING_MS, timer: this.#later(PAIRING_MS, () => { this.#endPairing(pairing, 'expired') }),
      name, state: 'offered', connection,
    }
    connection.phase = 'pairing'
    connection.pairing = pairing
    this.#pairings.set(pairing.id, pairing)
    this.#send(connection, {
      type: 'pair.offer', instance: this.#instance, instanceKey: this.#instanceKey, deviceKey: pairing.deviceKey,
      pairingId: pairing.id, code, validMs: PAIRING_MS,
    })
  }

  async #pairingFrame(connection: Connection, envelope: PcEnvelope): Promise<void> {
    const pairing = connection.pairing
    const key = publicKeyFrom(pairing?.deviceKey)
    const message = pairing === undefined || key === undefined ? undefined : openEnvelope(envelope, 'device', key)
    if (pairing === undefined || message === undefined || message.pairingId !== pairing.id || message.instance !== this.#instance) {
      this.#close(connection, PC_CLOSE.PROTOCOL)
      return
    }
    if (message.type === 'pair.reveal' && pairing.digits === undefined && isNonce(message.nonce) && commitment(message.nonce) === pairing.commit) {
      pairing.digits = pairingDigits({
        deviceKey: pairing.deviceKey, instanceKey: this.#instanceKey, pairingId: pairing.id, nonce: message.nonce,
      })
      return
    }
    if (message.type === 'pair.refuse') {
      this.#endPairing(pairing, 'refused')
      return
    }
    // Accepted for the very person the PC showed, and only once that person confirmed.
    if (message.type === 'pair.accept' && pairing.state === 'waiting-pc' && message.member === pairing.member) {
      await this.#acceptPairing(connection, pairing)
      return
    }
    this.#close(connection, PC_CLOSE.PROTOCOL)
  }

  async #acceptPairing(connection: Connection, pairing: Pairing): Promise<void> {
    const member = pairing.member as string
    if (await this.#checkRole(member) !== 'held' || connection.phase !== 'pairing' || pairing.state !== 'waiting-pc') {
      this.#endPairing(pairing, 'refused')
      return
    }
    const pc: LinkedPc = {
      id: keyId(pairing.deviceKey), member, name: pairing.name, platform: pairing.platform, publicKey: pairing.deviceKey,
      linkedAt: this.#now().toISOString(), appVersion: pairing.appVersion,
    }
    const refused = await this.#options.registry.link(pc)
    if (refused !== undefined) { this.#endPairing(pairing, 'refused'); return }
    this.#note(pc, 'linked')
    this.#send(connection, { type: 'pair.done', instance: this.#instance, pairingId: pairing.id, deviceId: pc.id, member, name: pc.name, pass: this.#passOf(pc.id) })
    this.#endPairing(pairing, 'linked')
  }

  /** A pairing is over: its code opens nothing, its PC's connection ends, its result is kept a while for the page. */
  #endPairing(pairing: Pairing, state: 'linked' | 'refused' | 'expired'): void {
    if (pairing.state === 'linked' || pairing.state === 'refused' || pairing.state === 'expired') return
    pairing.state = state
    clearTimeout(pairing.timer)
    const connection = pairing.connection
    pairing.connection = undefined
    if (connection !== undefined) {
      if (state !== 'linked') this.#send(connection, { type: 'pair.end', instance: this.#instance, pairingId: pairing.id, reason: state })
      this.#close(connection, 1000)
    }
    if (pairing.member === undefined) this.#pairings.delete(pairing.id)
    else this.#later(PAIRING_RESULT_MS, () => { this.#pairings.delete(pairing.id) })
  }

  /**
   * A member types the code their PC shows.
   * @param member - who. @param typed - the code.
   * @returns the PC's name and the six digits to compare.
   */
  claim(member: string, typed: unknown): { id: string; name: string; platform: 'windows'; digits: string; expiresAt: string; state: 'claimed' } {
    this.#serving()
    const me = memberOf(member)
    const now = this.#now().getTime()
    const wrong = (this.#wrongCodes.get(me) ?? []).filter(at => at > now - WRONG_CODES_MS)
    if (wrong.length >= MAX_WRONG_CODES) throw new PcRefusal('pc-too-many-tries')
    const code = normalCode(typed)
    const pairing = [...this.#pairings.values()].find(candidate => candidate.code === code && candidate.state === 'offered')
    if (code === undefined || pairing?.digits === undefined || pairing.expiresAt <= now) {
      // Counted only for a code that could be one: a slip of the keyboard costs nothing.
      if (code !== undefined) this.#wrongCodes.set(me, [...wrong, now])
      throw new PcRefusal('pc-code-invalid')
    }
    this.#wrongCodes.delete(me)
    if (this.#options.registry.of(me).length >= MAX_PCS) throw new PcRefusal('pc-too-many')
    pairing.member = me
    pairing.state = 'claimed'
    return { id: pairing.id, name: pairing.name, platform: pairing.platform, digits: pairing.digits, expiresAt: new Date(pairing.expiresAt).toISOString(), state: 'claimed' }
  }

  /** @param member - who. @param id - a pairing. @returns it, when theirs. */
  #pairingOf(member: string, id: string): Pairing {
    this.#serving()
    const pairing = this.#pairings.get(id)
    if (pairing === undefined || pairing.member !== memberOf(member)) throw new PcRefusal('pc-code-invalid')
    return pairing
  }

  /** @param member - who. @param id - their pairing. @returns where it is. */
  pairing(member: string, id: string): { id: string; state: PairingState } {
    const pairing = this.#pairingOf(member, id)
    return { id: pairing.id, state: pairing.state as PairingState }
  }

  /**
   * The member saw the same digits on both screens: the PC now shows who asks.
   * @param member - who. @param id - their pairing. @param wanted - the PC's name.
   * @returns where it is.
   */
  confirm(member: string, id: string, wanted: unknown): { id: string; state: PairingState } {
    const pairing = this.#pairingOf(member, id)
    if (pairing.state !== 'claimed' || pairing.connection === undefined) throw new PcRefusal('pc-code-invalid')
    const name = pcName(wanted)
    if (name === undefined || nameTaken(this.#options.registry.of(member), name)) throw new PcRefusal('pc-name-invalid')
    pairing.name = name
    pairing.state = 'waiting-pc'
    this.#send(pairing.connection, { type: 'pair.claimed', instance: this.#instance, pairingId: pairing.id, member: pairing.member, name })
    return { id: pairing.id, state: 'waiting-pc' }
  }

  /** @param member - who. @param id - their pairing, given up. */
  cancel(member: string, id: string): void {
    this.#endPairing(this.#pairingOf(member, id), 'refused')
  }

  // ------------------------------------------------------ the member's PCs

  #serving(): void {
    const closed = this.#options.registry.closed
    if (closed !== undefined) throw new PcRefusal(closed === 'stale' ? 'pc-registry-stale' : 'pc-unavailable')
  }

  /** @returns what the role table says of a member. */
  async #role(member: string): Promise<RoleReading> {
    return this.#options.roleOf(member).catch(() => 'unreadable' as const)
  }

  /** Read a member's role, and suspend or restore their PCs by it. @returns what was read. */
  async #checkRole(member: string): Promise<RoleReading> {
    const { registry } = this.#options
    const role = await this.#role(member)
    if (role === 'unreadable' || !this.#registryServes()) return role
    if (role === 'held') {
      if (registry.suspended(member) && await registry.present(member)) for (const pc of registry.of(member)) this.#note(pc, 'restored')
      return role
    }
    // Closed first: a suspension is decided again at each reading, its record only dates it.
    for (const pairing of this.#pairings.values()) if (pairing.member === memberOf(member)) this.#endPairing(pairing, 'refused')
    const pcs = registry.of(member)
    for (const pc of pcs) {
      const session = this.#sessions.get(pc.id)
      if (session !== undefined) this.#close(session.connection, PC_CLOSE.SUSPENDED)
    }
    if (pcs.length === 0) return role
    const now = this.#now()
    const absence = await registry.absent(member, now.toISOString(), role === 'absent')
    if (absence.added) for (const pc of pcs) this.#note(pc, 'suspended')
    if (role === 'absent' && absence.since !== undefined && now.getTime() - Date.parse(absence.since) >= this.#options.revokeAfterMs) {
      await this.#cut(registry.of(member), 'revoked')
      this.#options.warn('mndt: pc: a member without a role for the days set had their PCs cut')
    }
    return role
  }

  /** @returns whether a PC's pass is still worth something: not once it is cut or suspended, whatever its date. */
  #mayPass(id: string): boolean {
    if (!this.#registryServes()) return false
    const pc = this.#options.registry.get(id)
    return pc !== undefined && !this.#options.registry.suspended(pc.member)
  }

  /** @returns what this PC passes the relay's limits on strangers with. */
  #passOf(id: string): string {
    return relayPass(this.#options.relayToken, id, this.#now().getTime())
  }

  #view(pc: LinkedPc): PcView {
    const session = this.#sessions.get(pc.id)
    const version = session?.appVersion ?? pc.appVersion
    const state = this.#options.registry.suspended(pc.member) ? 'suspended' : session?.presence ?? 'offline'
    return {
      id: pc.id, name: pc.name, platform: pc.platform, state, linkedAt: pc.linkedAt,
      ...(pc.lastSeenAt === undefined ? {} : { lastSeenAt: pc.lastSeenAt }),
      ...(version === undefined ? {} : { appVersion: version }),
      ...(version !== undefined && olderThan(version, this.#minVersion) ? { updateRequired: true as const } : {}),
    }
  }

  /** @param member - who. @returns their PCs. */
  list(member: string): PcView[] {
    this.#serving()
    return this.#options.registry.of(member).map(pc => this.#view(pc))
  }

  /** @param member - who. @param id - a PC. @returns it, when theirs: another's reads as none. */
  #own(member: string, id: string): LinkedPc {
    this.#serving()
    const pc = this.#options.registry.get(id)
    if (pc === undefined || pc.member !== memberOf(member)) throw new PcRefusal('pc-not-found')
    return pc
  }

  /** @param member - who. @param id - their PC. @param wanted - its new name. @returns it. */
  async rename(member: string, id: string, wanted: unknown): Promise<PcView> {
    this.#own(member, id)
    const name = pcName(wanted)
    if (name === undefined) throw new PcRefusal('pc-name-invalid')
    const renamed = await this.#options.registry.rename(id, member, name)
    if (renamed === 'not-found') throw new PcRefusal('pc-not-found')
    if (renamed === 'name-taken') throw new PcRefusal('pc-name-invalid')
    return this.#view(renamed)
  }

  /** @param member - who. @param id - their PC, cut. One already cut is one cut. */
  async unlink(member: string, id: string): Promise<void> {
    this.#serving()
    const pc = this.#options.registry.get(id)
    if (pc !== undefined && pc.member === memberOf(member)) await this.#cut([pc], 'revoked')
  }

  /** @param member - whose PCs are all cut. @returns how many. */
  async revokeAll(member: string): Promise<number> {
    this.#serving()
    for (const pairing of this.#pairings.values()) if (pairing.member === memberOf(member)) this.#endPairing(pairing, 'refused')
    return (await this.#cut(this.#options.registry.of(member), 'revoked')).length
  }

  /** The revocation is written, then the connection ends and what it was asked with it. */
  async #cut(pcs: readonly LinkedPc[], event: 'revoked' | 'unlinked'): Promise<readonly LinkedPc[]> {
    const cut = await this.#options.registry.revoke(pcs.map(pc => pc.id), this.#now().toISOString())
    for (const pc of cut) {
      this.#note(pc, event)
      const session = this.#sessions.get(pc.id)
      if (session === undefined) continue
      session.sent += 1
      this.#send(session.connection, { type: 'revoked', instance: this.#instance, deviceId: pc.id, sessionId: session.id, seq: session.sent })
      this.#close(session.connection, PC_CLOSE.REVOKED)
    }
    return cut
  }

  /** Every linked PC's member still holds a role, or their PCs are suspended. A role table that cannot be read changes nothing. */
  async sweepRoles(): Promise<void> {
    if (!this.#registryServes()) return
    try {
      for (const member of new Set(this.#options.registry.all().map(pc => pc.member))) {
        await this.#checkRole(member)
      }
    } catch (error) {
      this.#options.warn(`mndt: pc: the roles were not checked (${error instanceof Error ? error.name : 'unknown'})`)
    }
  }

  /** @returns how many PCs each member linked, and whose are suspended. */
  summary(): { member: string; pcs: number; suspended?: true }[] {
    this.#serving()
    const counts = new Map<string, number>()
    for (const pc of this.#options.registry.all()) counts.set(pc.member, (counts.get(pc.member) ?? 0) + 1)
    const { registry } = this.#options
    return [...counts]
      .map(([member, pcs]) => ({ member, pcs, ...(registry.suspended(member) ? { suspended: true as const } : {}) }))
      .sort((a, b) => a.member.localeCompare(b.member))
  }

  /** @returns whether the registry was closed, and is now empty and open. */
  async reset(): Promise<boolean> {
    return this.#options.registry.reset(this.#now().toISOString())
  }

  /**
   * Ask a PC whether it answers.
   * @param member - who. @param id - their PC.
   * @returns how long it took.
   */
  async ping(member: string, id: string): Promise<{ ms: number }> {
    const pc = this.#own(member, id)
    const role = await this.#checkRole(pc.member)
    if (role === 'unreadable') throw new PcRefusal('pc-unavailable')
    if (role !== 'held') throw new PcRefusal('pc-suspended')
    const session = this.#sessions.get(this.#own(member, id).id)
    if (session === undefined) throw new PcRefusal('pc-offline', pc.name)
    if (olderThan(session.appVersion, this.#minVersion)) throw new PcRefusal('pc-update-required', pc.name)
    if (session.presence === 'paused') throw new PcRefusal('pc-paused', pc.name)
    if (session.pending !== undefined) throw new PcRefusal('pc-busy', pc.name)
    const requestId = randomUUID()
    const asked = Date.now()
    const wait = this.#options.requestMs ?? REQUEST_START_MS
    // Taken before the journal is written: a second request meanwhile is told the PC is busy.
    const answered = new Promise<Answer | PcRefusal>((resolve) => { session.pending = { requestId, settle: resolve } })
    let answer: Answer | PcRefusal
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      try {
        await this.#options.journal.note(pc.member, { id: requestId, pcId: pc.id, pcName: pc.name, event: 'ping', outcome: 'started' })
      } catch {
        this.#options.warn('mndt: pc: a request was refused: its journal line could not be written')
        throw new PcRefusal('pc-unavailable')
      }
      timer = this.#later(wait, () => { session.pending?.settle(new PcRefusal('pc-timeout', pc.name)) })
      session.sent += 1
      this.#send(session.connection, {
        type: 'request', instance: this.#instance, deviceId: pc.id, sessionId: session.id, seq: session.sent,
        requestId, member: pc.member, op: 'ping', args: {}, expiresAt: this.#now().getTime() + wait,
      })
      answer = await answered
    } finally {
      clearTimeout(timer)
      session.pending = undefined
    }
    const ms = Date.now() - asked
    const refusal = answer instanceof PcRefusal ? answer
      : answer.ok ? undefined
        : new PcRefusal(answer.code === 'pc-paused' ? 'pc-paused' : 'pc-unavailable', pc.name)
    await this.#options.journal.note(pc.member, { id: requestId, pcId: pc.id, pcName: pc.name, event: 'ping', outcome: refusal?.code ?? 'ok', ms })
      .catch(() => { this.#options.warn('mndt: pc: the end of a request could not be journalled') })
    if (refusal !== undefined) throw refusal
    return { ms }
  }

  /** @param member - who reads, their own alone. @param page - which lines. @returns them. */
  journal(member: string, page: { readonly before?: string; readonly limit?: number }): ReturnType<PcJournal['read']> {
    this.#serving()
    return this.#options.journal.read(member, page)
  }
}

/** @param text - a first frame. @returns the hello it is, if it is one. */
function helloOf(text: string): Hello | undefined {
  try {
    const hello = JSON.parse(text) as Record<string, unknown> | null
    if (hello?.type !== 'hello' || hello.v !== 1 || !isNonce(hello.deviceNonce) || !isVersion(hello.appVersion)) return undefined
    if (typeof hello.deviceId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(hello.deviceId)) return undefined
    return { deviceId: hello.deviceId, deviceNonce: hello.deviceNonce, appVersion: hello.appVersion }
  } catch {
    return undefined
  }
}
