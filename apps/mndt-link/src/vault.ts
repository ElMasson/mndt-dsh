/**
 * What this PC keeps of its link: one file, whole, sealed by the system's own
 * vault (the account's). Without that vault nothing is written: a key is never
 * kept in clear.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** The system's vault, as Electron gives it. */
export interface Protector {
  isAvailable(): boolean
  seal(text: string): Buffer
  open(sealed: Buffer): string
}

/** This PC's link. */
export interface LinkRecord {
  readonly origin: string
  readonly privateKey: string
  readonly deviceId: string
  readonly instanceKey: string
  readonly member: string
  readonly name: string
  /** Whether the space was seen to know this PC: until then, « unknown » means the pairing did not end. */
  readonly confirmed: boolean
  /** The latest generation of the space's registry this PC saw. */
  readonly generation: number
  /** Paused by the member: kept across a restart. */
  readonly paused: boolean
  /** What the space gave this PC to pass the relay's limits on strangers: it proves nothing else. */
  readonly pass?: string
}

/** A cut made here that the space was not told of yet: signed beforehand, it can only cut. */
export interface UnlinkNotice {
  readonly origin: string
  readonly frame: string
}

/** The link's files. */
export class LinkVault {
  readonly #dir: string
  readonly #protector: Protector
  #chain: Promise<unknown> = Promise.resolve()

  /** @param dir - the program's own folder. @param protector - the system's vault. */
  constructor(dir: string, protector: Protector) {
    this.#dir = dir
    this.#protector = protector
  }

  /** @returns whether a key can be kept here. */
  available(): boolean {
    return this.#protector.isAvailable()
  }

  /** @returns the link, or undefined when there is none, or none this account can open. */
  async read(): Promise<LinkRecord | undefined> {
    try {
      const file = JSON.parse(await readFile(join(this.#dir, 'link.json'), 'utf8')) as { v?: unknown; sealed?: unknown }
      if (file.v !== 1 || typeof file.sealed !== 'string') return undefined
      return JSON.parse(this.#protector.open(Buffer.from(file.sealed, 'base64'))) as LinkRecord
    } catch {
      return undefined
    }
  }

  /** @param record - the link to keep. */
  async write(record: LinkRecord): Promise<void> {
    if (!this.available()) throw new Error('no system vault')
    await this.#save('link.json', () => ({ v: 1, sealed: this.#protector.seal(JSON.stringify(record)).toString('base64') }))
  }

  /** Forget the link. */
  async forget(): Promise<void> {
    await this.#serial(() => rm(join(this.#dir, 'link.json'), { force: true }))
  }

  /** @returns the cut still to be told. */
  async notice(): Promise<UnlinkNotice | undefined> {
    try {
      const notice = JSON.parse(await readFile(join(this.#dir, 'unlink.json'), 'utf8')) as Partial<UnlinkNotice>
      return typeof notice.origin === 'string' && typeof notice.frame === 'string' ? notice as UnlinkNotice : undefined
    } catch {
      return undefined
    }
  }

  /** @param notice - a cut to tell, or undefined once told. */
  async keepNotice(notice: UnlinkNotice | undefined): Promise<void> {
    if (notice === undefined) await this.#serial(() => rm(join(this.#dir, 'unlink.json'), { force: true }))
    else await this.#save('unlink.json', () => notice)
  }

  /** One change at a time, in the order asked: a link forgotten is not written back by a change begun before. */
  #serial(work: () => Promise<void>): Promise<void> {
    const next = this.#chain.then(work, work)
    this.#chain = next.catch(() => undefined)
    return next
  }

  #save(name: string, value: () => unknown): Promise<void> {
    return this.#serial(async () => {
      await mkdir(this.#dir, { recursive: true, mode: 0o700 })
      const path = join(this.#dir, name)
      await writeFile(`${path}.tmp`, `${JSON.stringify(value())}\n`, { mode: 0o600 })
      await rename(`${path}.tmp`, path)
    })
  }
}
