/**
 * The words a member's PC and the host exchange (contract « relier le PC d'un
 * membre », v2, §2 to §5), shared by the host and by the program on the PC. The
 * relay between them carries these envelopes without reading them.
 *
 * An envelope is `{ v, p, s }`: the payload's exact bytes and an Ed25519
 * signature over them, prefixed by the protocol and by who speaks, so that a
 * message of the host can never be played back as one of a PC. The bytes are
 * verified before they are read as JSON: nothing has to be normalised.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import type { KeyObject } from 'node:crypto'

/** The WebSocket subprotocol of the public side. */
export const PC_SUBPROTOCOL = 'mndt-pc.v1'
/** The only path the relay serves to a PC. */
export const PC_PATH = '/pc-link'
/** The largest frame once authenticated, and before that. */
export const MAX_FRAME_BYTES = 256 * 1024
export const MAX_FIRST_FRAME_BYTES = 4 * 1024
/** How long a request may wait before the PC starts it. */
export const REQUEST_START_MS = 30_000
/** How long an unfinished handshake is kept. */
export const HANDSHAKE_MS = 10_000
/** How long a pairing code lives. */
export const PAIRING_MS = 5 * 60_000

/** The longest wait between two tries to connect, whoever tries. */
export const MAX_RETRY_MS = 5 * 60_000

/**
 * How long to wait before trying again: doubled each time up to five minutes,
 * and drawn in its upper half, so that all the PCs of a relay that comes back
 * do not come back at once.
 * @param attempt - how many tries failed before. @param first - the first wait.
 * @returns the wait, in milliseconds.
 */
export function retryDelay(attempt: number, first = 1000): number {
  return Math.min(MAX_RETRY_MS, first * 2 ** Math.min(attempt, 20)) * (0.5 + Math.random() / 2)
}

/** The header a linked PC names itself with to the relay (deploy/pc-relay/server.mjs). */
export const PC_PASS_HEADER = 'x-mndt-pass'

/** How long a pass is worth something (as in deploy/pc-relay/server.mjs): a new one comes with each proven connection. */
export const PASS_MS = 7 * 86_400_000

/**
 * What lets a linked PC past the relay's limits on strangers, for a while. It
 * proves nothing to the host, and only the relay that knows the same token
 * reads it.
 * @param relayToken - the token the host and the relay share. @param deviceId - the PC. @param now - when it is given.
 * @returns the pass.
 */
export function relayPass(relayToken: string, deviceId: string, now = Date.now()): string {
  const claims = `${deviceId}.${Math.floor((now + PASS_MS) / 1000)}`
  return `${claims}.${createHmac('sha256', relayToken).update(`mndt-pc-pass/1\n${claims}`).digest('base64url')}`
}

/** @param value - a pass as received. @returns whether it has the form of one. */
export function isRelayPass(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{22}\.\d{10}\.[A-Za-z0-9_-]{43}$/.test(value)
}

/** Why a connection is closed (contract §10). */
export const PC_CLOSE = {
  PROTOCOL: 4400, SUSPENDED: 4403, UNKNOWN: 4404, REPLACED: 4409, REVOKED: 4410, VERSION: 4426, TOO_MANY: 4429, NO_HOST: 4503,
} as const

/** Who signs: the space's host, or the PC. */
export type PcSpeaker = 'host' | 'device'

/** A message as signed: its kind, and its own fields. */
export interface PcPayload {
  readonly type: string
  readonly [field: string]: unknown
}

/** What the PC says of itself. */
export type PcPresence = 'online' | 'paused'

/** @param speaker - who signs. @param bytes - the payload. @returns the bytes the signature covers. */
function covered(speaker: PcSpeaker, bytes: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`mndt-pc/1\n${speaker}\n`, 'utf8'), bytes])
}

/**
 * @param speaker - who signs. @param key - their private key. @param payload - the message.
 * @returns the envelope, as sent.
 */
export function sealPayload(speaker: PcSpeaker, key: KeyObject, payload: PcPayload): string {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  return JSON.stringify({ v: 1, p: bytes.toString('base64url'), s: sign(null, covered(speaker, bytes), key).toString('base64url') })
}

const BASE64URL = /^[A-Za-z0-9_-]+$/

/** An envelope read but not verified: its bytes and its signature. */
export interface PcEnvelope {
  readonly bytes: Buffer
  readonly signature: Buffer
}

/** @param frame - a text frame. @returns its envelope, « version » for another protocol, or undefined when it is none. */
export function readEnvelope(frame: string): PcEnvelope | 'version' | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(frame)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const { v, p, s, ...rest } = raw as Record<string, unknown>
  if (typeof v === 'number' && v !== 1) return 'version'
  if (v !== 1 || typeof p !== 'string' || typeof s !== 'string' || Object.keys(rest).length > 0) return undefined
  if (!BASE64URL.test(p) || !BASE64URL.test(s)) return undefined
  return { bytes: Buffer.from(p, 'base64url'), signature: Buffer.from(s, 'base64url') }
}

/** @param bytes - a payload's bytes. @returns it, or undefined when it is not a message. */
function payloadOf(bytes: Buffer): PcPayload | undefined {
  try {
    const payload: unknown = JSON.parse(bytes.toString('utf8'))
    return typeof payload === 'object' && payload !== null && typeof (payload as { type?: unknown }).type === 'string'
      ? payload as PcPayload
      : undefined
  } catch {
    return undefined
  }
}

/**
 * @param envelope - what came. @param speaker - who must have signed it. @param key - their public key.
 * @returns the payload, or undefined when they did not sign it.
 */
export function openEnvelope(envelope: PcEnvelope, speaker: PcSpeaker, key: KeyObject): PcPayload | undefined {
  if (envelope.signature.length !== 64 || !verify(null, covered(speaker, envelope.bytes), key, envelope.signature)) return undefined
  return payloadOf(envelope.bytes)
}

/**
 * The payload of an envelope whose key it carries itself (`pair.start`, `pair.offer`):
 * the caller takes the key from it, then must still open the envelope with that key.
 * @param envelope - what came. @returns its claims, unproven.
 */
export function unprovenPayload(envelope: PcEnvelope): PcPayload | undefined {
  return payloadOf(envelope.bytes)
}

/** @returns a new key pair for a PC or an instance. */
export function newKeyPair(): { readonly privateKey: KeyObject; readonly publicKey: KeyObject } {
  return generateKeyPairSync('ed25519')
}

/** @param key - a public key. @returns its 32 bytes, base64url. */
export function publicKeyText(key: KeyObject): string {
  return key.export({ format: 'jwk' }).x as string
}

/** @param text - 32 bytes, base64url. @returns the key, or undefined when it is none. */
export function publicKeyFrom(text: unknown): KeyObject | undefined {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(text)) return undefined
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: text }, format: 'jwk' })
  } catch {
    return undefined
  }
}

/** @param pem - a private key (PKCS 8). @returns the pair, or undefined when it is no Ed25519 key. */
export function keyPairFromPem(pem: string): { readonly privateKey: KeyObject; readonly publicKey: KeyObject } | undefined {
  try {
    const privateKey = createPrivateKey(pem)
    return privateKey.asymmetricKeyType === 'ed25519' ? { privateKey, publicKey: createPublicKey(privateKey) } : undefined
  } catch {
    return undefined
  }
}

/** @param key - a private key. @returns it as PEM, for the caller to protect before it is written. */
export function privateKeyPem(key: KeyObject): string {
  return key.export({ format: 'pem', type: 'pkcs8' }) as string
}

/** @param key - a public key's text. @returns the identifier drawn from it: a PC's, or an instance's. */
export function keyId(key: string): string {
  return createHash('sha256').update(Buffer.from(key, 'base64url')).digest('base64url').slice(0, 22)
}

/** @returns 32 random bytes, base64url. */
export function nonce(): string {
  return randomBytes(32).toString('base64url')
}

/** @param value - anything. @returns whether it is a nonce as {@link nonce} draws it. */
export function isNonce(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}

/** @param secret - a nonce. @returns what is told of it before it is shown. */
export function commitment(secret: string): string {
  return createHash('sha256').update(`mndt-pc-commit/1\n${secret}`).digest('base64url')
}

/**
 * The six digits both screens show. A relay that changed a key would have to find
 * a key giving the same digits, without knowing the nonce it is bound to.
 * @param pairing - the two keys, the pairing and the revealed nonce.
 * @returns six digits.
 */
export function pairingDigits(pairing: {
  readonly deviceKey: string
  readonly instanceKey: string
  readonly pairingId: string
  readonly nonce: string
}): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['mndt-pc-digits/1', pairing.deviceKey, pairing.instanceKey, pairing.pairingId, pairing.nonce]))
    .digest()
  return String(digest.readUIntBE(0, 6) % 1_000_000).padStart(6, '0')
}

/** Crockford's alphabet: no I, L, O nor U. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** @returns a pairing code, 40 random bits, `XXXX-XXXX`. */
export function newPairingCode(): string {
  const code = [...randomBytes(8)].map(byte => CODE_ALPHABET[byte % 32]).join('')
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

/** @param typed - a code as a person typed it. @returns it as drawn, or undefined when it cannot be one. */
export function normalCode(typed: unknown): string | undefined {
  if (typeof typed !== 'string' || typed.length > 40) return undefined
  const code = typed.toUpperCase().replace(/[\s-]+/g, '').replace(/[IL]/g, '1').replace(/O/g, '0')
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(code) ? `${code.slice(0, 4)}-${code.slice(4)}` : undefined
}

/** The longest name of a PC. */
export const MAX_PC_NAME = 40

/** @param value - a name. @returns it trimmed, or undefined when it is not one (empty, too long, a control or a direction mark). */
export function pcName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = value.normalize('NFC').trim()
  return name === '' || Array.from(name).length > MAX_PC_NAME || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ? undefined : name
}

/** @param value - a version. @returns whether it is `a.b.c`. */
export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value)
}

/** @param version - a program's. @param least - the oldest accepted. @returns whether it is older. */
export function olderThan(version: string, least: string): boolean {
  const [a, b] = [version, least].map(text => text.split('.').map(Number))
  for (let index = 0; index < 3; index += 1) {
    const difference = (a?.[index] ?? 0) - (b?.[index] ?? 0)
    if (difference !== 0) return difference < 0
  }
  return false
}
