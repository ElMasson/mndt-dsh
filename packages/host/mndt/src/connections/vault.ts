/**
 * The vault of the members' personal connections (conception §2, contract of 04/12).
 *
 * One file per connection, `<vault>/<member's digest>/<connector>.json`, mode 600,
 * outside state.json. Its secret is sealed with AES-256-GCM under the vault's key,
 * which never lives on this disk (vault-key.ts reads it from Scaleway's Secret
 * Manager); every clear field (member, connector, key version, date, account, end)
 * is bound to the sealed text (associated data), so a file moved under another member
 * or connector, or edited, no longer opens. A file that does not open is « damaged »,
 * never « not connected ».
 *
 * What is known without the key: which connections exist, when they were made, the
 * provider's account when it gave one. What needs it: the secret itself, read only
 * by the connector's launcher for its actor's call and by the masking of a pasted key.
 *
 * For the launcher (lot 2b): `secret()` throws `VaultUnavailable` (no key, or not the
 * version that sealed it) or `VaultDamaged` (the file is not this connection's). Both
 * mean the connection is not usable for this call: the server is left out of the turn
 * and named in missingConnection, never run on the space's account instead.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** The vault's key, as read: 32 bytes, and its Secret Manager version. */
export interface VaultKey {
  readonly key: Buffer
  readonly version: string
}

/** What the vault says of one connection, without its secret. */
export interface ConnectionRecord {
  readonly member: string
  readonly connector: string
  /** When it was made; absent for a damaged file (nothing in it is trusted). */
  readonly at?: string
  /** The provider's account, when it gave one (an O365 address): never a secret. */
  readonly account?: string
  /** The end of validity known (an OAuth token, a dated key). */
  readonly expiresAt?: string
  /**
   * The file is there but is not this connection's: altered, truncated, copied from
   * another member or connector, or sealed by a key the vault does not hold. It is
   * never read as « not connected »: it says so, until its member replaces or removes it.
   */
  readonly damaged?: true
  /**
   * Sealed under a key version not read now (a rotation whose earlier version could not be
   * read): not damaged, not usable. It opens again once that version is read.
   */
  readonly locked?: true
}

/** The vault cannot seal or open now: no key read (Secret Manager unreachable, revoked…). */
export class VaultUnavailable extends Error {
  constructor() {
    super('the vault key is not loaded')
    this.name = 'VaultUnavailable'
  }
}

/** A connection's file is there but does not open as this connection's. */
export class VaultDamaged extends Error {
  constructor(connector: string) {
    super(`the connection file of ${connector} is damaged`)
    this.name = 'VaultDamaged'
  }
}

/** Another change of the same connection is under way. */
export class ConnectionBusy extends Error {
  constructor() {
    super('this connection is being changed')
    this.name = 'ConnectionBusy'
  }
}

/** One file as written. */
interface Sealed {
  readonly v: 1
  readonly member: string
  readonly connector: string
  readonly keyVersion: string
  readonly iv: string
  readonly tag: string
  readonly data: string
  readonly at: string
  readonly account?: string
  readonly expiresAt?: string
}

/** AES-256-GCM: a 96-bit IV, a 128-bit tag, never shorter. */
const IV_BYTES = 12
const TAG_BYTES = 16

/** @param member - an address. @returns it as one person, whatever its case. */
export function memberKey(member: string): string {
  return member.trim().toLowerCase()
}

/** @param member - an address. @returns the folder's name: a digest, so no address reaches a path. */
function folderOf(member: string): string {
  return createHash('sha256').update(memberKey(member)).digest('hex').slice(0, 32)
}

/**
 * The associated data the seal is bound to: every field the file says in clear, so
 * none can be changed without the file failing to open (its owner, its connector,
 * the key's version, its date, its account, its end).
 * @param sealed - the file's clear fields.
 * @returns the bytes bound.
 */
function boundTo(sealed: Pick<Sealed, 'member' | 'connector' | 'keyVersion' | 'at' | 'account' | 'expiresAt'>): Buffer {
  return Buffer.from(JSON.stringify([
    'mndt-vault-v1', memberKey(sealed.member), sealed.connector, sealed.keyVersion, sealed.at, sealed.account ?? null, sealed.expiresAt ?? null,
  ]), 'utf8')
}

/** A connector's name as it may name a file: the catalog's identifiers only ever pass. */
const FILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** @param text - base64. @param bytes - the length expected. @returns whether it decodes to exactly that many bytes. */
function bytesOf(text: string, bytes: number): boolean {
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text) && Buffer.from(text, 'base64').length === bytes
}

/** @param value - a parsed file. @returns it, when it has the vault's shape (a 12-byte IV, a 16-byte tag). */
function sealedOf(value: unknown): Sealed | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const file = value as Record<string, unknown>
  const text = (key: string): boolean => typeof file[key] === 'string' && file[key] !== ''
  if (file.v !== 1 || !['member', 'connector', 'keyVersion', 'iv', 'tag', 'data', 'at'].every(text)) return undefined
  if ((file.account !== undefined && typeof file.account !== 'string') || (file.expiresAt !== undefined && typeof file.expiresAt !== 'string')) return undefined
  if (!bytesOf(file.iv as string, IV_BYTES) || !bytesOf(file.tag as string, TAG_BYTES)) return undefined
  return file as unknown as Sealed
}

/** @param error - a thrown value. @returns whether it says the file is not there. */
function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/** What reading one file gave: nothing there, a file that is not this connection's, or its seal. */
type Read = { readonly kind: 'absent' } | { readonly kind: 'damaged' } | { readonly kind: 'sealed'; readonly sealed: Sealed }

/** The members' connections, sealed under a key read from elsewhere. */
export class ConnectionVault {
  readonly #dir: string
  readonly #keys: () => readonly VaultKey[]
  /** The connections being changed: one change at a time per member and connector. */
  readonly #busy = new Set<string>()
  /** Members whose connections are being erased (removeMember): no change of theirs meanwhile. */
  readonly #leaving = new Set<string>()

  /**
   * @param dir - the vault's folder (live/vault).
   * @param keys - the keys read now, the current first (a rotation keeps the previous one
   * to open what it sealed); none when Secret Manager could not be read.
   */
  constructor(dir: string, keys: () => readonly VaultKey[]) {
    this.#dir = dir
    this.#keys = keys
  }

  /** @returns whether the vault can seal and open now. */
  usable(): boolean {
    return this.#keys().length > 0
  }

  /** @param member - a member. @param connector - a connector. @returns its file. */
  #file(member: string, connector: string): string {
    if (!FILE_NAME.test(connector)) throw new Error(`not a connector name: ${connector}`)
    return join(this.#dir, folderOf(member), `${connector}.json`)
  }

  /**
   * Read one connection's file. Every failure but « no file » is « damaged »: a file
   * that does not parse, has not the vault's shape, names another member or connector.
   */
  async #read(member: string, connector: string): Promise<Read> {
    let raw: string
    try {
      raw = await readFile(this.#file(member, connector), 'utf8')
    } catch (error) {
      if (absent(error)) return { kind: 'absent' }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { kind: 'damaged' }
    }
    const sealed = sealedOf(parsed)
    if (sealed === undefined || memberKey(sealed.member) !== memberKey(member) || sealed.connector !== connector) return { kind: 'damaged' }
    return { kind: 'sealed', sealed }
  }

  /**
   * Open a seal.
   * @returns the secret; undefined when no key is read now.
   * @throws VaultUnavailable when its key version is not read now (never « damaged »: a
   * rotation is not an alteration); VaultDamaged when it does not open under its version.
   */
  #open(member: string, connector: string, sealed: Sealed): string | undefined {
    const keys = this.#keys()
    if (keys.length === 0) return undefined
    const key = keys.find(candidate => candidate.version === sealed.keyVersion)
    if (key === undefined) throw new VaultUnavailable()
    try {
      const decipher = createDecipheriv('aes-256-gcm', key.key, Buffer.from(sealed.iv, 'base64'), { authTagLength: TAG_BYTES })
      decipher.setAAD(boundTo({ ...sealed, member, connector }))
      decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
      return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8')
    } catch {
      throw new VaultDamaged(connector)
    }
  }

  /**
   * @param member - a member.
   * @returns their connections, by connector. While the key is read, each seal is
   * checked (opened in memory, its secret dropped), so a file that does not open says
   * « damaged »; without the key, only its shape and its names are.
   */
  async connectionsOf(member: string): Promise<ReadonlyMap<string, ConnectionRecord>> {
    const found = new Map<string, ConnectionRecord>()
    let names: string[]
    try {
      names = await readdir(join(this.#dir, folderOf(member)))
    } catch (error) {
      if (absent(error)) return found
      throw error
    }
    const who = memberKey(member)
    for (const name of names) {
      // A write's partial file (`<connector>.json.<hex>.tmp`) is never a connection.
      if (!name.endsWith('.json')) continue
      const connector = name.slice(0, -'.json'.length)
      if (!FILE_NAME.test(connector)) continue
      const read = await this.#read(member, connector)
      if (read.kind === 'absent') continue
      if (read.kind === 'damaged') {
        found.set(connector, { member: who, connector, damaged: true })
        continue
      }
      try {
        this.#open(member, connector, read.sealed)
      } catch (error) {
        if (error instanceof VaultUnavailable) {
          found.set(connector, { ...ConnectionVault.#record(read.sealed), locked: true })
          continue
        }
        if (!(error instanceof VaultDamaged)) throw error
        found.set(connector, { member: who, connector, damaged: true })
        continue
      }
      found.set(connector, ConnectionVault.#record(read.sealed))
    }
    return found
  }

  /** @param sealed - a file. @returns what it says, without its secret. */
  static #record(sealed: Sealed): ConnectionRecord {
    return {
      member: memberKey(sealed.member),
      connector: sealed.connector,
      at: sealed.at,
      ...(sealed.account === undefined ? {} : { account: sealed.account }),
      ...(sealed.expiresAt === undefined ? {} : { expiresAt: sealed.expiresAt }),
    }
  }

  /**
   * Run one change of a connection, refusing a second at the same time.
   * @param member - the member. @param connector - the connector. @param work - the change.
   */
  async #alone<T>(member: string, connector: string, work: () => Promise<T>): Promise<T> {
    const key = `${memberKey(member)}\n${connector}`
    // A member being erased (removeMember): no connection of theirs is made meanwhile.
    if (this.#busy.has(key) || this.#leaving.has(memberKey(member))) throw new ConnectionBusy()
    this.#busy.add(key)
    try {
      return await work()
    } finally {
      this.#busy.delete(key)
    }
  }

  /**
   * Seal a member's secret for a connector, replacing any previous one (a damaged file included).
   * @param member - its owner.
   * @param connector - the connector (a catalog identifier).
   * @param secret - the key or token: kept sealed, never returned.
   * @param details - what the provider said of it (its account, its end), when it did.
   * @returns what is now known of the connection.
   */
  put(
    member: string,
    connector: string,
    secret: string,
    details: { readonly account?: string; readonly expiresAt?: string; readonly at?: string } = {},
  ): Promise<ConnectionRecord> {
    return this.#alone(member, connector, async () => {
      const current = this.#keys()[0]
      if (current === undefined) throw new VaultUnavailable()
      const clear = {
        member: memberKey(member),
        connector,
        keyVersion: current.version,
        at: details.at ?? new Date().toISOString(),
        ...(details.account === undefined ? {} : { account: details.account }),
        ...(details.expiresAt === undefined ? {} : { expiresAt: details.expiresAt }),
      }
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', current.key, iv, { authTagLength: TAG_BYTES })
      cipher.setAAD(boundTo(clear))
      const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
      const sealed: Sealed = {
        v: 1,
        ...clear,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
      }
      const file = this.#file(member, connector)
      const folder = join(this.#dir, folderOf(member))
      await mkdir(this.#dir, { recursive: true, mode: 0o700 })
      await mkdir(folder, { recursive: true, mode: 0o700 })
      // Whatever existed before (or a umask), the vault's folders are their owner's alone.
      await chmod(this.#dir, 0o700)
      await chmod(folder, 0o700)
      // Written beside, made durable, then renamed: a reader never meets half a file,
      // and a crash never leaves a renamed file whose bytes are not on the disk.
      const partial = `${file}.${randomBytes(4).toString('hex')}.tmp`
      try {
        const handle = await open(partial, 'wx', 0o600)
        try {
          await handle.writeFile(`${JSON.stringify(sealed)}\n`)
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rename(partial, file)
      } catch (error) {
        await rm(partial, { force: true })
        throw error
      }
      await syncFolder(folder)
      return ConnectionVault.#record(sealed)
    })
  }

  /**
   * Remove a member's connection, its file whatever it holds (a damaged one included):
   * removing needs no key and reads nothing.
   * @returns whether there was one.
   */
  remove(member: string, connector: string): Promise<boolean> {
    return this.#alone(member, connector, async () => {
      const file = this.#file(member, connector)
      let existed = true
      try { await stat(file) } catch (error) {
        if (!absent(error)) throw error
        existed = false
      }
      await rm(file, { force: true })
      if (existed) await syncFolder(join(this.#dir, folderOf(member)))
      return existed
    })
  }

  /**
   * Remove every connection of a member (their row gone from grants.json): their whole
   * folder, whatever its files hold, damaged and partial ones included.
   * @param member - who left.
   * @returns how many connection files there were.
   */
  async removeMember(member: string): Promise<number> {
    const erased = await this.eraseMember(member, () => Promise.resolve('gone' as const))
    return erased.outcome === 'erased' ? erased.files : 0
  }

  /**
   * Erase a member's connections after asking, under the member's own lock, whether
   * they are gone: no change of one of their connections is under way, and none starts
   * until the end (put and remove refuse with ConnectionBusy).
   * @param member - who left.
   * @param check - asked under the lock: gone (erase), back (keep), unsure (keep, ask again later).
   * @returns erased (with how many files there were), back, or unsure.
   */
  async eraseMember(
    member: string,
    check: () => Promise<'gone' | 'back' | 'unsure'>,
  ): Promise<{ readonly outcome: 'erased'; readonly files: number } | { readonly outcome: 'back' | 'unsure' }> {
    const who = memberKey(member)
    if (this.#leaving.has(who) || [...this.#busy].some(key => key.startsWith(`${who}\n`))) throw new ConnectionBusy()
    this.#leaving.add(who)
    try {
      const said = await check()
      if (said !== 'gone') return { outcome: said }
      const folder = join(this.#dir, folderOf(member))
      let names: string[]
      try {
        names = await readdir(folder)
      } catch (error) {
        if (absent(error)) return { outcome: 'erased', files: 0 }
        throw error
      }
      await rm(folder, { recursive: true, force: true })
      await syncFolder(this.#dir)
      return { outcome: 'erased', files: names.filter(name => name.endsWith('.json')).length }
    } finally {
      this.#leaving.delete(who)
    }
  }

  /**
   * Whether a member still has a vault folder (connections, or files of one).
   * @param member - the member. @returns whether their folder exists.
   */
  async holdsAny(member: string): Promise<boolean> {
    try {
      return (await readdir(join(this.#dir, folderOf(member)))).length > 0
    } catch (error) {
      if (absent(error)) return false
      throw error
    }
  }

  /**
   * Open a member's secret for a connector: for its launcher's call, and for the masking.
   * @returns the secret, or undefined when there is no connection.
   * @throws VaultUnavailable when no key is read; VaultDamaged when the file is not this
   * connection's or does not open.
   */
  async secret(member: string, connector: string): Promise<string | undefined> {
    const read = await this.#read(member, connector)
    if (read.kind === 'absent') return undefined
    if (read.kind === 'damaged') throw new VaultDamaged(connector)
    const secret = this.#open(member, connector, read.sealed)
    if (secret === undefined) throw new VaultUnavailable()
    return secret
  }
}

/** @param folder - a folder whose entries just changed. Make the change durable (a rename, a removal). */
async function syncFolder(folder: string): Promise<void> {
  let handle
  try {
    handle = await open(folder, 'r')
  } catch (error) {
    if (absent(error)) return
    throw error
  }
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}
