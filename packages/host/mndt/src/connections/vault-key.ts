/**
 * The vault's key, read from Scaleway's Secret Manager (acces_secret_manager_25-11.md).
 *
 * Read at start, then every 5 minutes (in steady state too, to follow a rotation: a
 * disabled version stops opening), with an API key of an IAM application that may only
 * read this secret's versions. The key stays in memory:
 * never on the disk, in a log, or in the state. Without it the workbench runs, and no
 * personal connection is usable (`usable: false`); nothing falls back to a clear text.
 *
 * The reader's settings come from a file outside /state (MNDT_VAULT_READER_FILE, mode
 * 600, read-only in the workbench), never from the environment, which every child
 * process inherits: SCW_SECRET_KEY, MNDT_VAULT_SECRET_ID and MNDT_VAULT_REGION.
 *
 * The API's origin is fixed: https://api.scaleway.com. A rehearsal alone names another
 * (vaultApiOf: MNDT_REHEARSAL=1 and MNDT_VAULT_REHEARSAL_API, both set by the rehearsal's
 * compose, never by create-tenant.sh), https too. A reader file that names an origin is
 * refused (C on #209: a rehearsal's file copied into production would send the token
 * elsewhere). The token is never sent after a redirect (redirect: 'error').
 */
import { lstat, readFile } from 'node:fs/promises'
import type { VaultKey } from './vault.ts'

/** Why the key is not loaded, by category: the operator's log says it, never the answer. */
export type VaultKeyCause = 'unconfigured' | 'unsafe-env' | 'absent' | 'unreadable' | 'exposed' | 'unreachable' | 'unauthorized' | 'not-found' | 'malformed' | 'too-many-versions'

/** What is said of the reader's file, by cause. */
const READER_FILE_SAID: Readonly<Record<'absent' | 'unreadable' | 'malformed' | 'exposed', string>> = {
  absent: 'absent (MNDT_VAULT_READER_FILE is set, the file is gone: put it back, then restart the workbench)',
  unreadable: 'unreadable',
  malformed: 'malformed',
  exposed: 'readable by others (mode 600 is required): refused, never used',
}

/** The reader's settings. */
export interface VaultReader {
  /** The IAM application's secret key (X-Auth-Token). */
  readonly token: string
  readonly secretId: string
  readonly region: string
  /** The API's origin, without a trailing slash: https://api.scaleway.com, a rehearsal's stand-in alone otherwise (vaultApiOf). */
  readonly api: string
}

/** Secret Manager's origin. */
export const SCALEWAY_API = 'https://api.scaleway.com'

/** How long between two reads of the keys (missing, or in steady state to follow a rotation). */
export const VAULT_KEY_RETRY_MS = 5 * 60_000

/** The most pages of enabled versions read (100 each). */
const VERSION_PAGES = 10

/** A Secret Manager identifier: a UUID. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** A Scaleway region (fr-par, nl-ams, pl-waw). */
const REGION = /^[a-z]{2}-[a-z]{3}$/
/** An origin: https, a host and maybe a port; no path, no credential, no query. */
const ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/

/** What the image itself sets in NODE_OPTIONS (Dockerfile.workbench): the only options taken outside a rehearsal. */
const IMAGE_NODE_OPTION = /^--(max-old-space-size=\d+|experimental-strip-types)$/

/**
 * What would let the vault's key be read without checking Secret Manager's TLS (C on the
 * integration, V4): outside a rehearsal, NODE_TLS_REJECT_UNAUTHORIZED other than 1,
 * NODE_EXTRA_CA_CERTS, or a NODE_OPTIONS beyond the image's own. model.env reaches the
 * workbench's environment and may be changed after the render: checked at the run.
 * @param env - the workbench's environment.
 * @returns the variable's name (never its value), or undefined when there is none.
 */
export function unsafeVaultEnv(env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (env.MNDT_REHEARSAL === '1') return undefined
  if (env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined && env.NODE_TLS_REJECT_UNAUTHORIZED !== '1') return 'NODE_TLS_REJECT_UNAUTHORIZED'
  if (env.NODE_EXTRA_CA_CERTS !== undefined && env.NODE_EXTRA_CA_CERTS !== '') return 'NODE_EXTRA_CA_CERTS'
  const options = (env.NODE_OPTIONS ?? '').split(/\s+/).filter(option => option !== '')
  if (options.some(option => !IMAGE_NODE_OPTION.test(option))) return 'NODE_OPTIONS'
  return undefined
}

/**
 * @param env - the workbench's environment.
 * @returns the API's origin: Scaleway's, unless a rehearsal (MNDT_REHEARSAL=1) names an https
 * stand-in in MNDT_VAULT_REHEARSAL_API; `rehearsal` true then, for the operator's log.
 */
export function vaultApiOf(env: Readonly<Record<string, string | undefined>>): { readonly api: string; readonly rehearsal: boolean } {
  const asked = (env.MNDT_VAULT_REHEARSAL_API ?? '').replace(/\/$/, '')
  if (env.MNDT_REHEARSAL !== '1' || asked === '' || !ORIGIN.test(asked)) return { api: SCALEWAY_API, rehearsal: false }
  return { api: asked, rehearsal: true }
}

/**
 * @param text - the reader file's text (KEY=value lines).
 * @returns what is wrong with it, in words for the operator (never a value), or undefined when it is sound.
 */
export function readerProblem(text: string): string | undefined {
  const values = valuesOf(text)
  if (values.has('MNDT_VAULT_API')) return 'MNDT_VAULT_API is not read from the reader file (the origin is Scaleway\'s; a rehearsal names its own)'
  if (!values.has('SCW_SECRET_KEY')) return 'SCW_SECRET_KEY is missing'
  if (!UUID.test(values.get('SCW_SECRET_KEY') ?? '')) return 'SCW_SECRET_KEY is not an IAM secret key (a UUID)'
  if (!values.has('MNDT_VAULT_SECRET_ID')) return 'MNDT_VAULT_SECRET_ID is missing'
  if (!UUID.test(values.get('MNDT_VAULT_SECRET_ID') ?? '')) return 'MNDT_VAULT_SECRET_ID is not a secret id (a UUID)'
  if (!REGION.test(values.get('MNDT_VAULT_REGION') ?? 'fr-par')) return 'MNDT_VAULT_REGION is not a region (fr-par)'
  return undefined
}

/** @param text - KEY=value lines. @returns the values, quotes taken off. */
function valuesOf(text: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of text.split('\n')) {
    const at = line.indexOf('=')
    if (line.trim().startsWith('#') || at < 1) continue
    values.set(line.slice(0, at).trim(), line.slice(at + 1).trim().replace(/^(['"])(.*)\1$/, '$2'))
  }
  return values
}

/**
 * @param text - the reader file's text (KEY=value lines).
 * @param api - the API's origin (vaultApiOf): never the file's.
 * @returns its settings, or undefined when one is missing or malformed (readerProblem says which).
 */
export function readerOf(text: string, api: string = SCALEWAY_API): VaultReader | undefined {
  if (readerProblem(text) !== undefined || !ORIGIN.test(api)) return undefined
  const values = valuesOf(text)
  return { token: values.get('SCW_SECRET_KEY') ?? '', secretId: values.get('MNDT_VAULT_SECRET_ID') ?? '', region: values.get('MNDT_VAULT_REGION') ?? 'fr-par', api }
}

/**
 * @param payload - the secret version's data, decoded from the API's base64.
 * @returns the 32-byte key: the payload itself, or the base64 text of 32 bytes.
 */
export function keyOf(payload: Buffer): Buffer | undefined {
  if (payload.length === 32) return payload
  const text = payload.toString('utf8').trim()
  if (!/^[A-Za-z0-9+/]{43}=$/.test(text)) return undefined
  const decoded = Buffer.from(text, 'base64')
  return decoded.length === 32 ? decoded : undefined
}

/** The keys read: the latest, the other enabled versions, and why those were not all read. */
interface KeysRead {
  readonly key: VaultKey
  readonly older: readonly VaultKey[]
  readonly olderCause?: VaultKeyCause
}

/** The source of the vault's key. */
export class VaultKeySource {
  readonly #readerFile: string | undefined
  readonly #api: string
  readonly #unsafeEnv: string | undefined
  readonly #fetch: typeof fetch
  readonly #warn: (line: string) => void
  readonly #retryMs: number
  #key: VaultKey | undefined
  /** The secret's other enabled versions: what an earlier version sealed still opens after a rotation. */
  #older: readonly VaultKey[] = []
  #cause: VaultKeyCause | undefined
  #said: string | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  /** Stopped (the plugin unloads): a read in flight arms no further one. */
  #stopped = false

  /**
   * @param options - where the reader's settings are (absent: the vault is off, said once),
   * the fetch to use, where the operator is told, how long between two reads.
   */
  constructor(options: {
    readonly readerFile?: string | undefined
    /** The API's origin (vaultApiOf); Scaleway's by default. */
    readonly api?: string
    /** A variable of the environment that refuses the reader (unsafeVaultEnv): its name alone. */
    readonly unsafeEnv?: string | undefined
    readonly fetch?: typeof fetch
    readonly warn: (line: string) => void
    readonly retryMs?: number
  }) {
    this.#readerFile = options.readerFile === '' ? undefined : options.readerFile
    this.#api = options.api ?? SCALEWAY_API
    this.#unsafeEnv = options.unsafeEnv
    this.#fetch = options.fetch ?? fetch
    this.#warn = options.warn
    this.#retryMs = options.retryMs ?? VAULT_KEY_RETRY_MS
  }

  /** @returns the keys read now: the current one first, then the secret's other enabled versions; none while it is missing. */
  keys(): readonly VaultKey[] {
    return this.#key === undefined ? [] : [this.#key, ...this.#older]
  }

  /** @returns why the key is missing, when it is. */
  cause(): VaultKeyCause | undefined {
    return this.#key === undefined ? this.#cause : undefined
  }

  /** @param line - a fact for the operator, said once until it changes. */
  #say(line: string): void {
    if (this.#said === line) return
    this.#said = line
    this.#warn(line)
  }

  /**
   * Read the keys now, then again every few minutes, in steady state too: a version
   * enabled since is taken in, a version disabled or deleted stops opening anything.
   * While Secret Manager cannot be reached, the keys already read are kept (an outage is
   * not a revocation); when it answers that the reader may no longer read (unauthorized,
   * not found, its file exposed or malformed), they are dropped. The earlier versions
   * follow the same rule: only a refusal (401, 404) purges those already read; a listing
   * that fails otherwise keeps them. Each fact is said once until it changes.
   * @returns whether a key is loaded.
   */
  async load(): Promise<boolean> {
    if (this.#timer !== undefined) { clearTimeout(this.#timer); this.#timer = undefined }
    const outcome = await this.#read()
    const every = `read again every ${Math.round(this.#retryMs / 60_000)} min`
    if ('key' in outcome) {
      const previous = this.#key === undefined ? this.#older : [this.#key, ...this.#older]
      this.#key = outcome.key
      const latest = outcome.key.version
      const purged = outcome.olderCause === undefined || outcome.olderCause === 'unauthorized' || outcome.olderCause === 'not-found'
      // Read now, plus (unless refused) those already read that this read could not reach: the
      // previous latest included, after a rotation whose listing failed.
      const readNow = new Set(outcome.older.map(key => key.version))
      const kept = purged ? [] : previous.filter(key => key.version !== latest && !readNow.has(key.version))
      this.#older = [...outcome.older, ...kept]
      this.#cause = undefined
      const older = this.#older.map(key => key.version).join(', ')
      this.#say(`mndt: vault key loaded (version ${outcome.key.version}${older === '' ? '' : `; earlier versions ${older}`})${outcome.olderCause === undefined ? '' : `; earlier versions not read (${outcome.olderCause})`}`)
    } else if (outcome.cause === 'unconfigured') {
      this.#key = undefined
      this.#older = []
      this.#cause = outcome.cause
      this.#say('mndt: no vault reader (MNDT_VAULT_READER_FILE): the personal connections are off')
      return false
    } else if (outcome.cause === 'unsafe-env') {
      this.#key = undefined
      this.#older = []
      this.#cause = outcome.cause
      const named = 'detail' in outcome ? outcome.detail : 'a variable'
      this.#say(`mndt: vault reader refused: ${named} is set in the workbench's environment (Secret Manager's TLS would not be checked); `
        + 'remove it from model.env and restart the workbench; no personal connection is usable')
      return false
    } else if (outcome.cause === 'absent' || outcome.cause === 'unreadable' || outcome.cause === 'exposed' || (outcome.cause === 'malformed' && 'detail' in outcome)) {
      // The reader's file itself: said with what is wrong, never a value.
      this.#key = undefined
      this.#older = []
      this.#cause = outcome.cause
      const detail = 'detail' in outcome && outcome.detail !== undefined ? ` (${outcome.detail})` : ''
      this.#say(`mndt: vault reader file ${READER_FILE_SAID[outcome.cause]}${detail}: no personal connection is usable, `
        + `and a member holding one cannot post (503 vault-unavailable); ${every}`)
    } else if (outcome.cause === 'unreachable' && this.#key !== undefined) {
      this.#say(`mndt: vault key kept (version ${this.#key.version}): Secret Manager unreachable; ${every}`)
    } else {
      this.#key = undefined
      this.#older = []
      this.#cause = outcome.cause
      this.#say(`mndt: vault key unavailable (${outcome.cause}): no personal connection is usable; ${every}`)
    }
    this.#arm()
    return this.#key !== undefined
  }

  /** Arm the next read, unless stopped. A read that throws is said by category, and the next one still comes. */
  #arm(): void {
    if (this.#stopped) return
    this.#timer = setTimeout(() => {
      this.load().catch((error: unknown) => {
        this.#say(`mndt: vault key read failed (${error instanceof Error ? error.name : 'unknown'}); read again every ${Math.round(this.#retryMs / 60_000)} min`)
        this.#arm()
      })
    }, this.#retryMs)
    this.#timer.unref()
  }

  /** Stop reading again (the plugin unloads): a read in flight arms no further one. */
  stop(): void {
    this.#stopped = true
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = undefined
  }

  /** @returns the keys read (the latest, then the other enabled versions), or why not. */
  async #read(): Promise<KeysRead | { readonly cause: VaultKeyCause; readonly detail?: string }> {
    if (this.#readerFile === undefined) return { cause: 'unconfigured' }
    if (this.#unsafeEnv !== undefined) return { cause: 'unsafe-env', detail: this.#unsafeEnv }
    let text: string
    try {
      // A plain file (never a link nor a folder), its owner's alone (mode 600 or stricter): else refused, never used.
      const found = await lstat(this.#readerFile)
      if (!found.isFile()) return { cause: 'unreadable', detail: 'not a plain file' }
      if ((found.mode & 0o077) !== 0) return { cause: 'exposed' }
      text = await readFile(this.#readerFile, 'utf8')
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      return code === 'ENOENT' ? { cause: 'absent' } : { cause: 'unreadable', detail: typeof code === 'string' ? code : 'error' }
    }
    const problem = readerProblem(text)
    if (problem !== undefined) return { cause: 'malformed', detail: problem }
    const reader = readerOf(text, this.#api)
    if (reader === undefined) return { cause: 'malformed', detail: 'the API origin is not https' }
    const latest = await this.#access(reader, 'latest')
    if ('cause' in latest) return latest
    // After a rotation, what the earlier versions sealed must still open: the secret's enabled
    // versions are read too. Without them (a narrower right), only the latest, said once.
    // Every page of the enabled versions (100 a page, 10 pages at most: a vault key is rotated yearly).
    const versions: unknown[] = []
    for (let page = 1; page <= VERSION_PAGES; page += 1) {
      const listed = await this.#get(reader, `?status=enabled&page=${page}&page_size=100`)
      if ('cause' in listed) return { key: latest.key, older: [], olderCause: listed.cause }
      const body = typeof listed.body === 'object' && listed.body !== null ? listed.body as Record<string, unknown> : {}
      if (!Array.isArray(body.versions)) return { key: latest.key, older: [], olderCause: 'malformed' }
      versions.push(...(body.versions as unknown[]))
      const total = typeof body.total_count === 'number' ? body.total_count : versions.length
      if (body.versions.length === 0 || versions.length >= total) break
      if (page === VERSION_PAGES) return { key: latest.key, older: [], olderCause: 'too-many-versions' }
    }
    const older: VaultKey[] = []
    for (const version of versions) {
      const revision = typeof version === 'object' && version !== null ? (version as Record<string, unknown>).revision : undefined
      if ((typeof revision !== 'number' && typeof revision !== 'string') || String(revision) === latest.key.version) continue
      const read = await this.#access(reader, String(revision))
      if ('cause' in read) return { key: latest.key, older, olderCause: read.cause }
      older.push(read.key)
    }
    return { key: latest.key, older }
  }

  /** @returns one version's key, or why not. @param which - `latest` or a revision. */
  async #access(reader: VaultReader, which: string): Promise<{ readonly key: VaultKey } | { readonly cause: VaultKeyCause }> {
    const answer = await this.#get(reader, `/${encodeURIComponent(which)}/access`)
    if ('cause' in answer) return answer
    const body = answer.body
    const data = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).data : undefined
    const revision = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).revision : undefined
    if (typeof data !== 'string') return { cause: 'malformed' }
    const key = keyOf(Buffer.from(data, 'base64'))
    if (key === undefined) return { cause: 'malformed' }
    return { key: { key, version: typeof revision === 'number' || typeof revision === 'string' ? String(revision) : which } }
  }

  /** @returns the JSON answer of the secret's versions route (`/versions<suffix>`), or why not. */
  async #get(reader: VaultReader, suffix: string): Promise<{ readonly body: unknown } | { readonly cause: VaultKeyCause }> {
    const url = `${reader.api}/secret-manager/v1beta1/regions/${reader.region}/secrets/${reader.secretId}/versions${suffix}`
    let response: Response
    try {
      // Never followed: a redirect would carry the token elsewhere.
      response = await this.#fetch(url, { headers: { 'x-auth-token': reader.token }, redirect: 'error', signal: AbortSignal.timeout(15_000) })
    } catch (error) {
      // Its cause by name and code (DNS, TLS, timeout, a redirect refused), never the token.
      const cause = (error as { cause?: { code?: unknown; name?: unknown } } | null)?.cause
      const named = [error instanceof Error ? error.name : 'error', typeof cause?.code === 'string' ? cause.code : typeof cause?.name === 'string' ? cause.name : '']
      this.#say(`mndt: Secret Manager not reached (${named.filter(part => part !== '').join(' ')})`)
      return { cause: 'unreachable' }
    }
    if (response.status >= 300 && response.status < 400) return { cause: 'unreachable' }
    if (response.status === 401 || response.status === 403) return { cause: 'unauthorized' }
    if (response.status === 404) return { cause: 'not-found' }
    if (!response.ok) return { cause: 'unreachable' }
    try { return { body: await response.json() } } catch { return { cause: 'malformed' } }
  }
}
