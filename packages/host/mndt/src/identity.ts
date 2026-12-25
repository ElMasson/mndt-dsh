/**
 * Who is calling.
 *
 * The product never trusts a name a caller declares: an identity is either
 * proven by a bearer token the deployment provisioned, or asserted by the
 * authenticating proxy in front of us. Everything else is nobody.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isPlainAscii } from './core/address.ts'

/** The header the front gateway adds to every call it relays: the shared secret that makes its identity header trustworthy. */
export const GATEWAY_SECRET_HEADER = 'x-mndt-gateway'

/** One provisioned token and the identity it proves. */
export interface ProvisionedToken {
  /** Email or user id the token belongs to. */
  readonly user: string
}

/** How the deployment proves identities. */
export interface IdentityOptions {
  /** Token to identity. An unknown token proves nothing. */
  readonly tokens?: Readonly<Record<string, ProvisionedToken>>
  /**
   * Header an authenticating proxy already filled, such as `x-forwarded-email`.
   * Set this only when the API is reachable solely through that proxy.
   */
  readonly proxyUserHeader?: string
  /**
   * The secret only the front gateway holds (a file outside /state, mounted
   * read-only). The proxy header is believed only on a request carrying it in
   * `x-mndt-gateway`: anyone else who reaches the API (a container on the same
   * network, an agent's command) cannot declare an identity. Without a secret,
   * the proxy header is never believed.
   */
  readonly gatewaySecret?: string
}

/** The headers the API reads, lowercased. */
export type Headers = Readonly<Record<string, string | undefined>>

/**
 * Resolve one request's identity.
 * @param request - the authorization header and the request headers.
 * @param options - tokens and the optional proxy header name.
 * @returns the identity, or undefined when it proves nothing.
 */
export function identityOf(
  request: { readonly authorization?: string; readonly headers?: Headers },
  options: IdentityOptions,
): string | undefined {
  // A supplied Authorization header means the caller chose the token path: a bad
  // token must never be rescued by a proxy header.
  if (request.authorization !== undefined) {
    // Behind the sign-on proxy (a team workbench), only the gateway speaks for a
    // person: provisioned tokens live in /state, which an agent's sandbox reads.
    if (options.proxyUserHeader !== undefined) return undefined
    const match = /^Bearer\s+(.+)$/i.exec(request.authorization.trim())
    const token = match?.[1]
    if (token === undefined) return undefined
    // One spelling of a person everywhere: a token's user is compared like a proxied e-mail.
    return options.tokens?.[token]?.user.trim().toLowerCase()
  }
  const header = options.proxyUserHeader
  if (header === undefined) return undefined
  if (!fromGateway(request.headers?.[GATEWAY_SECRET_HEADER], options.gatewaySecret)) return undefined
  const raw = request.headers?.[header.toLowerCase()]
  if (raw === undefined) return undefined
  // An e-mail proven by the proxy is printable ASCII only: toLowerCase() folds a few Unicode
  // characters onto ASCII ones (the Kelvin sign becomes k), which could make another person's
  // spelling match. Anything else proves nothing.
  if (!isPlainAscii(raw)) return undefined
  const identity = raw.trim().toLowerCase()
  return identity === '' ? undefined : identity
}

/**
 * @param presented - the secret a request carries, if any.
 * @param secret - the gateway's secret; absent, nothing is from the gateway.
 * @returns whether the request comes from the front gateway (constant-time comparison).
 */
function fromGateway(presented: string | undefined, secret: string | undefined): boolean {
  if (secret === undefined || secret === '' || presented === undefined) return false
  const a = Buffer.from(presented)
  const b = Buffer.from(secret)
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Read a tokens file: `{ "<token>": { "user": "<email>" } }`.
 * @param path - the file.
 * @returns the tokens, or an empty map when the file is absent.
 */
export async function loadTokens(path: string): Promise<Record<string, ProvisionedToken>> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return {}
    throw error
  }
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null) throw new Error(`${path} is not a token table`)
  const tokens: Record<string, ProvisionedToken> = {}
  for (const [token, value] of Object.entries(parsed as Record<string, unknown>)) {
    const user = (value as { user?: unknown }).user
    if (typeof user !== 'string' || user.trim() === '') {
      throw new Error(`${path}: token entry without a user`)
    }
    tokens[token] = { user: user.trim() }
  }
  return tokens
}

/**
 * The gateway's own word, apart from what it relays: the headers of a call it
 * makes in its own name (POST /members/applied). The secret it adds to every
 * relayed request proves only that the request came through it, so it never
 * proves this: the gateway signs the call's time, identity and body with it.
 */
export const GATEWAY_OWN_HEADERS = { time: 'x-mndt-gateway-time', proof: 'x-mndt-gateway-proof' } as const

/** How far a gateway's own call may be from the API's clock, in ms. */
export const GATEWAY_OWN_WINDOW_MS = 30_000

/**
 * @param secret - the gateway's secret. @param path - the route, canonical.
 * @param time - ms since the epoch, as sent. @param identity - the person it speaks for.
 * @param body - the body as sent.
 * @returns the proof, hex. The gateway computes the same (deploy/gateway/server.mjs).
 */
export function gatewayOwnProof(secret: string, path: string, time: string, identity: string, body: string): string {
  return createHmac('sha256', secret).update(`mndt-gateway-own/1\n${path}\n${time}\n${identity}\n`).update(body).digest('hex')
}

/**
 * The gateway's own proof. It protects from the relay (a browser's request carries the
 * secret the gateway adds to every relayed request, never this proof), not from the
 * workbench itself, which holds the same secret and could make one. With the members'
 * ledger read-only to the workbench, no erasing depends on it: the route only hurries
 * the follower (members/changes.ts). It has no nonce: a captured proof replays for 30 s,
 * which runs a pass again and needs the table as said (ticket N6).
 * @param request - the headers and the body. @param secret - the gateway's secret.
 * @param path - the route, canonical. @param identity - the identity the request names.
 * @param now - the API's clock.
 * @returns whether the gateway made this call in its own name, now.
 */
export function fromGatewayItself(
  request: { readonly headers?: Headers; readonly body?: string }, secret: string | undefined, path: string, identity: string, now: number,
): boolean {
  if (secret === undefined || secret === '') return false
  const time = request.headers?.[GATEWAY_OWN_HEADERS.time] ?? ''
  if (!/^\d{1,16}$/.test(time) || Math.abs(now - Number(time)) > GATEWAY_OWN_WINDOW_MS) return false
  const presented = Buffer.from(request.headers?.[GATEWAY_OWN_HEADERS.proof] ?? '')
  const expected = Buffer.from(gatewayOwnProof(secret, path, time, identity, request.body ?? ''))
  return presented.length === expected.length && timingSafeEqual(presented, expected)
}

/**
 * One spelling of an API path, for every comparison that decides a route: percent
 * escapes decoded (twice at most), lower case, backslashes as slashes, empty and
 * « . » segments dropped, « .. » resolved. The gateway compares the same form
 * (deploy/gateway/server.mjs canonicalPath).
 * @param raw - the path as received.
 * @returns its canonical form, « / » at least.
 */
export function canonicalPath(raw: string): string {
  let path = raw
  for (let round = 0; round < 3; round += 1) {
    let decoded: string
    try { decoded = decodeURIComponent(path) } catch { break }
    if (decoded === path) break
    path = decoded
  }
  const segments: string[] = []
  for (const segment of path.toLowerCase().replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') { segments.pop(); continue }
    segments.push(segment)
  }
  return `/${segments.join('/')}`
}
