/**
 * This PC's side of the link (contract « relier le PC d'un membre », v2). It
 * opens the only connection there is, outwards; it believes nothing the space's
 * key did not sign, for this PC, this session, this member and in order; and it
 * answers one operation, « ping ». Nothing here reads a file of the member.
 */
import { hostname } from 'node:os'
import type { KeyObject } from 'node:crypto'
import { WebSocket } from 'ws'
import {
  MAX_FRAME_BYTES, PC_CLOSE, PC_PASS_HEADER, PC_PATH, PC_SUBPROTOCOL, REQUEST_START_MS, commitment, isNonce, isRelayPass,
  isVersion, keyId, keyPairFromPem,
  newKeyPair, nonce, normalCode, olderThan, openEnvelope, pairingDigits, pcName, privateKeyPem, publicKeyFrom, publicKeyText,
  readEnvelope, retryDelay, sealPayload, unprovenPayload,
} from '@deepseek-ai/dsh-host-mndt/src/pc/protocol.ts'
import type { PcPayload, PcPresence } from '@deepseek-ai/dsh-host-mndt/src/pc/protocol.ts'
import type { ActivityLog } from './activity.ts'
import type { LinkRecord, LinkVault } from './vault.ts'

/** What a close code tells the member; any other is a line to open again. */
const CLOSED_AS: Readonly<Record<number, 'outdated' | 'unknown' | 'suspended'>> = {
  [PC_CLOSE.VERSION]: 'outdated', [PC_CLOSE.UNKNOWN]: 'unknown', [PC_CLOSE.SUSPENDED]: 'suspended',
}

/** Past this many tries, the wait no longer grows (five minutes). */
const LAST_ATTEMPT = 9

/** What the window and the tray show. */
export interface LinkView {
  readonly state: 'unlinked' | 'connecting' | 'online' | 'paused' | 'offline' | 'outdated' | 'unknown' | 'suspended'
  readonly origin?: string
  readonly member?: string
  readonly name?: string
  readonly pairing?: {
    readonly code: string
    readonly digits: string
    readonly expiresAt: number
    /** Who asks, once they confirmed in their space. */
    readonly member?: string
    readonly name?: string
  }
  /** Why the last pairing, or the link, ended. */
  readonly notice?: 'refused' | 'expired' | 'unreachable' | 'no-vault' | 'revoked' | 'not-finished' | 'wrong-space'
}

/** What the link needs. */
export interface PcLinkOptions {
  readonly vault: LinkVault
  readonly activity: ActivityLog
  readonly version: string
  readonly onChange: (view: LinkView) => void
  /** For the tests: opens a socket to an origin. */
  readonly connect?: (origin: string, headers: Record<string, string>) => WebSocket
  /** For the tests: a clock that never goes back, in milliseconds. */
  readonly monotonic?: () => number
  readonly retryMs?: number
}

/** A connection under way or open. */
interface Live {
  readonly socket: WebSocket
  readonly deviceNonce: string
  sessionId?: string
  ready: boolean
  sent: number
  received: number
  /** The space's clock, less this PC's monotonic one. */
  offset: number
}

interface PairingUnderWay {
  readonly socket: WebSocket
  readonly origin: string
  readonly keys: { readonly privateKey: KeyObject; readonly publicKey: KeyObject }
  readonly secret: string
  id?: string
  instanceKey?: string
  code?: string
  digits?: string
  expiresAt?: number
  member?: string
  name?: string
  accepted: boolean
}

/** @param typed - an address as typed. @returns its origin, or undefined unless it is a plain https one. */
export function spaceOrigin(typed: string): string | undefined {
  const text = typed.trim()
  const url = URL.parse(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`)
  return url !== null && url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === '' ? url.origin : undefined
}

function openSocket(origin: string, headers: Record<string, string>): WebSocket {
  return new WebSocket(`${origin.replace(/^https:/, 'wss:')}${PC_PATH}`, PC_SUBPROTOCOL, {
    headers, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 15_000,
    // Said outright: no variable of the environment turns the check off.
    rejectUnauthorized: true,
  })
}

/** This PC's link to its member's space. */
export class PcLink {
  readonly #options: PcLinkOptions
  readonly #monotonic: () => number
  #record: LinkRecord | undefined
  #keys: PairingUnderWay['keys'] | undefined
  #live: Live | undefined
  #pairing: PairingUnderWay | undefined
  #locked = false
  #state: 'connecting' | 'offline' | 'outdated' | 'unknown' | 'suspended' = 'offline'
  #notice: LinkView['notice']
  #retry: ReturnType<typeof setTimeout> | undefined
  #noticeRetry: ReturnType<typeof setTimeout> | undefined
  #attempt = 0
  #stopped = false
  /** Bumped at each cut: what was under way for the link before does nothing any more. */
  #epoch = 0

  /** @param options - what it needs. */
  constructor(options: PcLinkOptions) {
    this.#options = options
    this.#monotonic = options.monotonic ?? (() => performance.now())
  }

  /** Read what is kept, and connect when this PC is linked. */
  async start(): Promise<void> {
    this.#record = await this.#options.vault.read()
    this.#keys = this.#record === undefined ? undefined : keyPairFromPem(this.#record.privateKey)
    if (this.#keys === undefined) this.#record = undefined
    void this.#tellCut()
    if (this.#record !== undefined) this.#dial()
    this.#changed()
  }

  /** Close everything, keeping the link. */
  stop(): void {
    this.#stopped = true
    clearTimeout(this.#retry)
    clearTimeout(this.#noticeRetry)
    this.#live?.socket.terminate()
    this.#pairing?.socket.terminate()
  }

  /** @returns what to show. */
  view(): LinkView {
    const pairing = this.#pairing
    const shown = pairing?.code === undefined || pairing.digits === undefined || pairing.expiresAt === undefined
      ? {}
      : {
        origin: pairing.origin,
        pairing: {
          code: pairing.code, digits: pairing.digits, expiresAt: pairing.expiresAt,
          ...(pairing.member === undefined ? {} : { member: pairing.member }),
          ...(pairing.name === undefined ? {} : { name: pairing.name }),
        },
      }
    const notice = this.#notice === undefined ? {} : { notice: this.#notice }
    if (this.#record === undefined) return { state: pairing === undefined ? 'unlinked' : 'connecting', ...shown, ...notice }
    const { origin, member, name } = this.#record
    const state = this.#presence() === 'paused' ? 'paused' : this.#live?.ready === true && this.#state !== 'outdated' ? 'online' : this.#state
    return { state, origin, member, name, ...notice }
  }

  #changed(): void {
    if (!this.#stopped) this.#options.onChange(this.view())
  }

  #note(...entry: Parameters<ActivityLog['note']>): void {
    void this.#options.activity.note(...entry).catch(() => undefined)
  }

  #socket(origin: string, pass?: string): WebSocket {
    return (this.#options.connect ?? openSocket)(origin, isRelayPass(pass) ? { [PC_PASS_HEADER]: pass } : {})
  }

  // --------------------------------------------------------------- pairing

  /**
   * Ask a space for a code.
   * @param typed - its address.
   * @returns whether the address is one.
   */
  pair(typed: string): boolean {
    const origin = spaceOrigin(typed)
    if (origin === undefined || this.#record !== undefined) return false
    this.cancelPairing()
    this.#notice = undefined
    if (!this.#options.vault.available()) {
      this.#notice = 'no-vault'
      this.#changed()
      return true
    }
    const socket = this.#socket(origin)
    const pairing: PairingUnderWay = { socket, origin, keys: newKeyPair(), secret: nonce(), accepted: false }
    this.#pairing = pairing
    socket.on('open', () => {
      this.#sendPairing(pairing, {
        type: 'pair.start', publicKey: publicKeyText(pairing.keys.publicKey), name: pcName(hostname().slice(0, 40)) ?? 'PC', platform: 'windows',
        appVersion: this.#options.version, commit: commitment(pairing.secret),
      })
    })
    let chain = Promise.resolve()
    socket.on('message', (data, binary) => {
      // In order: what the space says after « done » waits for the link to be kept.
      chain = chain.then(async () => {
        if (this.#pairing === pairing) await this.#pairingFrame(pairing, binary ? '' : (data as Buffer).toString('utf8'))
      }).catch(() => { this.#endPairing(pairing, 'not-finished') })
    })
    socket.on('error', () => undefined)
    socket.on('close', (code) => {
      void chain.then(() => { this.#endPairing(pairing, pairing.accepted ? undefined : code === PC_CLOSE.VERSION ? 'not-finished' : pairing.code === undefined ? 'unreachable' : 'expired') })
    })
    this.#changed()
    return true
  }

  #sendPairing(pairing: PairingUnderWay, payload: PcPayload): void {
    if (pairing.socket.readyState === WebSocket.OPEN) pairing.socket.send(sealPayload('device', pairing.keys.privateKey, payload))
  }

  async #pairingFrame(pairing: PairingUnderWay, text: string): Promise<void> {
    const envelope = readEnvelope(text)
    if (envelope === undefined || envelope === 'version') { this.#endPairing(pairing, 'not-finished'); return }
    if (pairing.instanceKey === undefined) {
      // The first word carries the space's key: kept from now on, and shown to the member as six digits.
      const instanceKey = unprovenPayload(envelope)?.instanceKey
      const key = publicKeyFrom(instanceKey)
      const offer = key === undefined ? undefined : openEnvelope(envelope, 'host', key)
      if (offer?.type !== 'pair.offer' || offer.deviceKey !== publicKeyText(pairing.keys.publicKey) || offer.instance !== keyId(instanceKey as string)
        || typeof offer.pairingId !== 'string' || offer.pairingId.length > 64 || typeof offer.code !== 'string' || normalCode(offer.code) !== offer.code
        || typeof offer.validMs !== 'number' || !(offer.validMs > 0)) {
        this.#endPairing(pairing, 'not-finished')
        return
      }
      pairing.instanceKey = instanceKey as string
      pairing.id = offer.pairingId
      pairing.code = offer.code
      pairing.expiresAt = Date.now() + offer.validMs
      pairing.digits = pairingDigits({
        deviceKey: publicKeyText(pairing.keys.publicKey), instanceKey: pairing.instanceKey, pairingId: pairing.id, nonce: pairing.secret,
      })
      this.#sendPairing(pairing, { type: 'pair.reveal', instance: offer.instance, pairingId: pairing.id, nonce: pairing.secret })
      this.#changed()
      return
    }
    const message = openEnvelope(envelope, 'host', publicKeyFrom(pairing.instanceKey) as KeyObject)
    if (message === undefined || message.pairingId !== pairing.id) { this.#endPairing(pairing, 'not-finished'); return }
    if (message.type === 'pair.claimed' && pairing.member === undefined && typeof message.member === 'string' && message.member.length <= 254 && pcName(message.name) !== undefined) {
      pairing.member = message.member
      pairing.name = message.name as string
      this.#changed()
    } else if (message.type === 'pair.done' && pairing.accepted) {
      this.#record = { ...(this.#record as LinkRecord), confirmed: true, ...(isRelayPass(message.pass) ? { pass: message.pass } : {}) }
      await this.#options.vault.write(this.#record)
      this.#endPairing(pairing, undefined)
    } else if (message.type === 'pair.end') {
      this.#endPairing(pairing, message.reason === 'expired' ? 'expired' : 'refused')
    }
  }

  /**
   * The member read who the PC would be linked to, saw the same digits, and accepts.
   * @param member - the person shown when they clicked.
   */
  async accept(member: string): Promise<void> {
    const pairing = this.#pairing
    if (pairing?.member === undefined || pairing.member !== member || pairing.accepted || pairing.instanceKey === undefined
      || pairing.name === undefined) return
    pairing.accepted = true
    // Kept before it is said: a cut right after leaves a link that ends at the next connection, never half of one.
    const record: LinkRecord = {
      origin: pairing.origin, privateKey: privateKeyPem(pairing.keys.privateKey), deviceId: keyId(publicKeyText(pairing.keys.publicKey)),
      instanceKey: pairing.instanceKey, member: pairing.member, name: pairing.name, confirmed: false, generation: 0, paused: false,
    }
    try {
      await this.#options.vault.write(record)
    } catch {
      pairing.accepted = false
      this.#sendPairing(pairing, { type: 'pair.refuse', instance: keyId(pairing.instanceKey), pairingId: pairing.id })
      this.#endPairing(pairing, 'no-vault')
      return
    }
    if (this.#pairing !== pairing) { await this.#options.vault.forget(); return }
    this.#record = record
    this.#keys = pairing.keys
    this.#sendPairing(pairing, { type: 'pair.accept', instance: keyId(pairing.instanceKey), pairingId: pairing.id, member: pairing.member })
    this.#note('linked')
    this.#changed()
  }

  /** The member refuses, or gives up. Not after they accepted: the link is then cut instead. */
  cancelPairing(): void {
    const pairing = this.#pairing
    if (pairing === undefined || pairing.accepted) return
    if (pairing.id !== undefined && pairing.instanceKey !== undefined) {
      this.#sendPairing(pairing, { type: 'pair.refuse', instance: keyId(pairing.instanceKey), pairingId: pairing.id })
    }
    this.#endPairing(pairing, undefined)
  }

  #endPairing(pairing: PairingUnderWay, notice: LinkView['notice']): void {
    if (this.#pairing !== pairing) return
    this.#pairing = undefined
    this.#notice = notice
    pairing.socket.close()
    // Accepted: whether the space kept it is told by the first connection.
    if (pairing.accepted && this.#record !== undefined) this.#dial()
    this.#changed()
  }

  // --------------------------------------------------------------- session

  #dial(): void {
    const record = this.#record
    if (record === undefined || this.#stopped) return
    clearTimeout(this.#retry)
    this.#state = 'connecting'
    const socket = this.#socket(record.origin, record.pass)
    const live: Live = { socket, deviceNonce: nonce(), ready: false, sent: 0, received: 0, offset: 0 }
    this.#live = live
    const patience = setTimeout(() => { if (!live.ready) socket.terminate() }, 30_000)
    patience.unref()
    // The relay speaks at least every half minute: a silent line is a dead one.
    let heard = this.#monotonic()
    const watch = setInterval(() => { if (this.#monotonic() - heard > 90_000) socket.terminate() }, 30_000)
    watch.unref()
    socket.on('ping', () => { heard = this.#monotonic() })
    socket.on('open', () => {
      socket.send(JSON.stringify({ v: 1, type: 'hello', deviceId: record.deviceId, deviceNonce: live.deviceNonce, appVersion: this.#options.version }))
    })
    socket.on('message', (data, binary) => {
      heard = this.#monotonic()
      if (this.#live === live) this.#frame(live, binary ? '' : (data as Buffer).toString('utf8'))
    })
    socket.on('error', () => undefined)
    socket.on('close', (code) => {
      clearTimeout(patience)
      clearInterval(watch)
      if (this.#live !== live) return
      this.#live = undefined
      if (live.ready) this.#note('disconnected')
      if (code === PC_CLOSE.UNKNOWN && !record.confirmed) {
        // The space never kept this pairing: nothing to cut, start again.
        void this.#forget('not-finished')
        return
      }
      this.#state = CLOSED_AS[code] ?? 'offline'
      // Nothing changes soon for these: the longest wait at once.
      const settled: readonly number[] = [PC_CLOSE.UNKNOWN, PC_CLOSE.VERSION, PC_CLOSE.REPLACED, PC_CLOSE.SUSPENDED]
      if (settled.includes(code)) this.#attempt = LAST_ATTEMPT
      this.#retry = setTimeout(() => { this.#dial() }, retryDelay(this.#attempt, this.#options.retryMs))
      this.#attempt = Math.min(this.#attempt + 1, LAST_ATTEMPT)
      this.#retry.unref()
      this.#changed()
    })
  }

  /** Try again now: the network, or the PC, is back. */
  reconnect(): void {
    if (this.#record === undefined || this.#live !== undefined || this.#pairing !== undefined) return
    this.#attempt = 0
    this.#dial()
    this.#changed()
  }

  #frame(live: Live, text: string): void {
    const record = this.#record as LinkRecord
    const envelope = readEnvelope(text)
    const message = envelope === undefined || envelope === 'version' ? undefined : openEnvelope(envelope, 'host', publicKeyFrom(record.instanceKey) as KeyObject)
    if (message === undefined || message.instance !== keyId(record.instanceKey) || message.deviceId !== record.deviceId) { this.#refuse(live, 'signature'); return }
    if (live.sessionId === undefined) { this.#greeting(live, message, record); return }
    if (message.sessionId !== live.sessionId) { this.#refuse(live, 'session'); return }
    if (!live.ready) { this.#welcome(live, message, record); return }
    if (message.seq !== live.received + 1) { this.#refuse(live, 'order'); return }
    live.received += 1
    if (message.type === 'revoked') { void this.#forget('revoked'); return }
    if (message.type === 'request') { this.#request(live, message, record); return }
    this.#refuse(live, 'message')
  }

  /** Something the space's key did not say, or not now: nothing is done, and the line is cut. */
  #refuse(live: Live, why: string): void {
    this.#note('refused', why)
    live.socket.close(PC_CLOSE.PROTOCOL)
    this.#options.onChange(this.view())
  }

  #greeting(live: Live, message: PcPayload, record: LinkRecord): void {
    if (message.deviceNonce !== live.deviceNonce) { this.#refuse(live, 'session'); return }
    if (message.type === 'revoked') { void this.#forget('revoked'); return }
    if (message.type !== 'challenge' || typeof message.sessionId !== 'string' || !isNonce(message.hostNonce) || typeof message.now !== 'number') {
      this.#refuse(live, 'message')
      return
    }
    live.sessionId = message.sessionId
    live.offset = message.now - this.#monotonic()
    this.#send(live, {
      type: 'auth', instance: message.instance, deviceId: record.deviceId, sessionId: live.sessionId, deviceNonce: live.deviceNonce,
      hostNonce: message.hostNonce, state: this.#presence(), generation: record.generation,
    })
  }

  #welcome(live: Live, message: PcPayload, record: LinkRecord): void {
    // The lock that matters most: this PC answers for the person it was linked to, and no one else.
    if (message.type !== 'ready' || message.member !== record.member || !Number.isSafeInteger(message.generation) || !isVersion(message.minVersion)) {
      this.#refuse(live, 'member')
      this.#notice = 'wrong-space'
      return
    }
    live.ready = true
    this.#attempt = 0
    this.#notice = undefined
    const pass = isRelayPass(message.pass) ? message.pass : record.pass
    if (!record.confirmed || (message.generation as number) > record.generation || pass !== record.pass) {
      const generation = Math.max(record.generation, message.generation as number)
      void this.#keep({ confirmed: true, generation, ...(pass === undefined ? {} : { pass }) })
    }
    // Paused or locked while the line was being proved: said now.
    this.#tellState()
    this.#note('connected')
    if (olderThan(this.#options.version, message.minVersion)) this.#state = 'outdated'
    this.#changed()
  }

  /** @returns whether a link is held now: read again after a wait, during which it may have been cut. */
  #linked(): boolean {
    return this.#record !== undefined
  }

  async #keep(change: Partial<LinkRecord>): Promise<void> {
    if (this.#record === undefined) return
    const epoch = this.#epoch
    const record = { ...this.#record, ...change }
    this.#record = record
    await this.#options.vault.write(record).catch(() => undefined)
    // Cut while it was written: what was written goes too.
    if (epoch !== this.#epoch && !this.#linked()) await this.#options.vault.forget()
  }

  #send(live: Live, payload: PcPayload): void {
    if (this.#keys !== undefined && live.socket.readyState === WebSocket.OPEN) live.socket.send(sealPayload('device', this.#keys.privateKey, payload))
  }

  /** In the session, numbered. */
  #say(live: Live, payload: PcPayload): void {
    const record = this.#record
    if (record === undefined) return
    live.sent += 1
    this.#send(live, {
      ...payload, instance: keyId(record.instanceKey), deviceId: record.deviceId, sessionId: live.sessionId, seq: live.sent,
    })
  }

  #request(live: Live, message: PcPayload, record: LinkRecord): void {
    const { requestId } = message
    if (typeof requestId !== 'string' || requestId.length > 64) { this.#refuse(live, 'message'); return }
    const now = this.#monotonic() + live.offset
    const known = new Set(['type', 'instance', 'deviceId', 'sessionId', 'seq', 'requestId', 'member', 'op', 'args', 'expiresAt'])
    const refusal = message.member !== record.member ? 'pc-refused'
      : typeof message.expiresAt !== 'number' || message.expiresAt <= now || message.expiresAt > now + 2 * REQUEST_START_MS ? 'pc-expired'
        : this.#presence() === 'paused' ? 'pc-paused'
          : message.op !== 'ping' || !isEmpty(message.args) || Object.keys(message).some(field => !known.has(field)) ? 'pc-refused'
            : undefined
    this.#note(refusal === undefined ? 'ping' : 'refused', refusal)
    this.#say(live, { type: 'result', requestId, ok: refusal === undefined, ...(refusal === undefined ? {} : { code: refusal }) })
  }

  // ------------------------------------------------------- pause and cut

  #presence(): PcPresence {
    return this.#locked || this.#record?.paused === true ? 'paused' : 'online'
  }

  #tellState(): void {
    if (this.#live?.ready === true) this.#say(this.#live, { type: 'state', state: this.#presence() })
  }

  /** @param paused - whether the member pauses: at once, with or without a network; kept across a restart. */
  async pause(paused: boolean): Promise<void> {
    if (this.#record === undefined || this.#record.paused === paused) return
    const kept = this.#keep({ paused })
    this.#tellState()
    this.#note(paused ? 'paused' : 'resumed')
    this.#changed()
    await kept
  }

  /** @param locked - whether the system's session is locked: paused meanwhile, without touching the member's own pause. */
  lock(locked: boolean): void {
    if (this.#locked === locked) return
    this.#locked = locked
    this.#tellState()
    this.#changed()
  }

  /** The member cuts this PC: the key goes at once; the space is told as soon as it can be. */
  async unlink(): Promise<void> {
    const record = this.#record
    const keys = this.#keys
    if (record === undefined || keys === undefined) return
    const frame = sealPayload('device', keys.privateKey, { type: 'unlink', instance: keyId(record.instanceKey), deviceId: record.deviceId })
    await this.#forget(undefined)
    this.#note('unlinked')
    await this.#options.vault.keepNotice({ origin: record.origin, frame }).catch(() => undefined)
    void this.#tellCut()
  }

  /** Nothing of the link is left here. */
  async #forget(notice: LinkView['notice']): Promise<void> {
    this.#epoch += 1
    this.#record = undefined
    this.#keys = undefined
    clearTimeout(this.#retry)
    const live = this.#live
    this.#live = undefined
    live?.socket.close()
    const pairing = this.#pairing
    this.#pairing = undefined
    pairing?.socket.close()
    this.#attempt = 0
    this.#state = 'offline'
    this.#notice = notice
    if (notice === 'revoked') this.#note('revoked')
    await this.#options.vault.forget()
    this.#changed()
  }

  /** Tell the space a cut made here: it answers by closing « revoked », and the notice goes. */
  async #tellCut(): Promise<void> {
    clearTimeout(this.#noticeRetry)
    const notice = await this.#options.vault.notice()
    if (notice === undefined || this.#stopped) return
    const socket = this.#socket(notice.origin)
    socket.on('open', () => { socket.send(notice.frame) })
    socket.on('error', () => undefined)
    socket.on('close', (code) => {
      if (code === PC_CLOSE.REVOKED) { void this.#options.vault.keepNotice(undefined); return }
      if (this.#stopped) return
      this.#noticeRetry = setTimeout(() => { void this.#tellCut() }, 60 * (this.#options.retryMs ?? 1000))
      this.#noticeRetry.unref()
    })
  }
}

/** @param value - a request's arguments. @returns whether there is none. */
function isEmpty(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0
}
