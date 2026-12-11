/**
 * The vault of the members' personal connections (conception §2, contract of 04/12).
 *
 * One file per connection, `<vault>/<member's digest>/<connector>.json`, mode 600,
 * outside state.json. Its secret is sealed with AES-256-GCM under the vault's key,
 * which never lives on this disk (vault-key.ts reads it from Scaleway's Secret
 * Manager); the member and the connector are bound to the sealed text (associated
 * data), so a file moved under another member or connector no longer opens.
 *
 * What is known without the key: which connections exist, when they were made, the
 * provider's account when it gave one. What needs it: the secret itself, read only
 * by the connector's launcher for its actor's call and by the masking of a pasted key.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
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
  readonly at: string
  /** The provider's account, when it gave one (an O365 address): never a secret. */
  readonly account?: string
  /** The end of validity known (an OAuth token, a dated key). */
  readonly expiresAt?: string
}

/** The vault cannot seal or open now: no key read (Secret Manager unreachable, revoked…). */
export class VaultUnavailable extends Error {
  constructor() {
    super('the vault key is not loaded')
    this.name = 'VaultUnavailable'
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

/** @param member - an address. @returns it as one person, whatever its case. */
export function memberKey(member: string): string {
  return member.trim().toLowerCase()
}

/** @param member - an address. @returns the folder's name: a digest, so no address reaches a path. */
function folderOf(member: string): string {
  return createHash('sha256').update(memberKey(member)).digest('hex').slice(0, 32)
}

/** @param member - the owner. @param connector - the connector. @returns the associated data the seal is bound to. */
function boundTo(member: string, connector: string): Buffer {
  return Buffer.from(`mndt-vault-v1\n${memberKey(member)}\n${connector}`, 'utf8')
}

/** A connector's name as it may name a file: the catalog's identifiers only ever pass. */
const FILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** @param value - a parsed file. @returns it, when it has the vault's shape. */
function sealedOf(value: unknown): Sealed | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const file = value as Record<string, unknown>
  const text = (key: string): boolean => typeof file[key] === 'string' && file[key] !== ''
  if (file.v !== 1 || !['member', 'connector', 'keyVersion', 'iv', 'tag', 'data', 'at'].every(text)) return undefined
  return file as unknown as Sealed
}

/** The members' connections, sealed under a key read from elsewhere. */
export class ConnectionVault {
  readonly #dir: string
  readonly #keys: () => readonly VaultKey[]
  /** The connections being changed: one change at a time per member and connector. */
  readonly #busy = new Set<string>()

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

  /** @returns the sealed file, when there is one that opens as the vault's. */
  async #read(member: string, connector: string): Promise<Sealed | undefined> {
    let raw: string
    try {
      raw = await readFile(this.#file(member, connector), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const sealed = sealedOf(JSON.parse(raw))
    // A file of another member or connector, moved here, is not this connection.
    if (sealed === undefined || memberKey(sealed.member) !== memberKey(member) || sealed.connector !== connector) return undefined
    return sealed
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
   * @param member - a member.
   * @returns their connections, by connector, read without the key.
   */
  async connectionsOf(member: string): Promise<ReadonlyMap<string, ConnectionRecord>> {
    const found = new Map<string, ConnectionRecord>()
    let names: string[]
    try {
      names = await readdir(join(this.#dir, folderOf(member)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return found
      throw error
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const connector = name.slice(0, -'.json'.length)
      if (!FILE_NAME.test(connector)) continue
      const sealed = await this.#read(member, connector)
      if (sealed !== undefined) found.set(connector, ConnectionVault.#record(sealed))
    }
    return found
  }

  /** @returns every connection of the vault, without any secret (the team's grid). */
  async all(): Promise<readonly ConnectionRecord[]> {
    let folders: string[]
    try {
      folders = await readdir(this.#dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const found: ConnectionRecord[] = []
    for (const folder of folders) {
      let names: string[]
      try { names = await readdir(join(this.#dir, folder)) } catch { continue }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        try {
          const sealed = sealedOf(JSON.parse(await readFile(join(this.#dir, folder, name), 'utf8')))
          // Its folder must be its member's: a file moved between folders is nobody's.
          if (sealed !== undefined && folderOf(sealed.member) === folder && `${sealed.connector}.json` === name) found.push(ConnectionVault.#record(sealed))
        } catch {
          // An unreadable file is no connection.
        }
      }
    }
    return found
  }

  /**
   * Run one change of a connection, refusing a second at the same time.
   * @param member - the member. @param connector - the connector. @param work - the change.
   */
  async #alone<T>(member: string, connector: string, work: () => Promise<T>): Promise<T> {
    const key = `${memberKey(member)}\n${connector}`
    if (this.#busy.has(key)) throw new ConnectionBusy()
    this.#busy.add(key)
    try {
      return await work()
    } finally {
      this.#busy.delete(key)
    }
  }

  /**
   * Seal a member's secret for a connector, replacing any previous one.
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
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', current.key, iv)
      cipher.setAAD(boundTo(member, connector))
      const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
      const sealed: Sealed = {
        v: 1,
        member: memberKey(member),
        connector,
        keyVersion: current.version,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
        at: details.at ?? new Date().toISOString(),
        ...(details.account === undefined ? {} : { account: details.account }),
        ...(details.expiresAt === undefined ? {} : { expiresAt: details.expiresAt }),
      }
      const file = this.#file(member, connector)
      await mkdir(join(this.#dir, folderOf(member)), { recursive: true, mode: 0o700 })
      // Written beside, then renamed: a reader never meets half a file.
      const partial = `${file}.${randomBytes(4).toString('hex')}.tmp`
      await writeFile(partial, `${JSON.stringify(sealed)}\n`, { mode: 0o600 })
      await rename(partial, file)
      return ConnectionVault.#record(sealed)
    })
  }

  /**
   * Remove a member's connection.
   * @returns whether there was one.
   */
  remove(member: string, connector: string): Promise<boolean> {
    return this.#alone(member, connector, async () => {
      const existed = (await this.#read(member, connector)) !== undefined
      await rm(this.#file(member, connector), { force: true })
      return existed
    })
  }

  /**
   * Remove every connection of a member (their row gone from grants.json).
   * @returns how many there were.
   */
  async removeMember(member: string): Promise<number> {
    const held = await this.connectionsOf(member)
    await rm(join(this.#dir, folderOf(member)), { recursive: true, force: true })
    return held.size
  }

  /**
   * Open a member's secret for a connector: for its launcher's call, and for the masking.
   * @returns the secret, or undefined when there is no connection.
   * @throws VaultUnavailable when no key is read, or none opens it.
   */
  async secret(member: string, connector: string): Promise<string | undefined> {
    const sealed = await this.#read(member, connector)
    if (sealed === undefined) return undefined
    const key = this.#keys().find(candidate => candidate.version === sealed.keyVersion)
    if (key === undefined) throw new VaultUnavailable()
    const decipher = createDecipheriv('aes-256-gcm', key.key, Buffer.from(sealed.iv, 'base64'))
    decipher.setAAD(boundTo(member, connector))
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8')
  }
}
