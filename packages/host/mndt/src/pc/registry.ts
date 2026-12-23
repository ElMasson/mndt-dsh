/**
 * The PCs linked to the space (contract §11): one file, outside the state's
 * folder, written whole by a rename, mode 600. It holds public keys only.
 *
 * Its `generation` goes up at each link and each revocation, and is written in
 * state.json too: a registry behind the state was restored from an older copy,
 * could hold a PC cut since, and stays closed until an administrator resets it.
 * A file that does not read is closed as well, never taken for an empty one.
 */
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { keyId, pcName, publicKeyFrom } from './protocol.ts'

/** The most PCs one member links. */
export const MAX_PCS = 5
/** How many cut PCs are remembered, to tell each one that it was cut. */
const MAX_REVOKED = 1000

/** One linked PC. */
export interface LinkedPc {
  /** Drawn from its public key (protocol.ts keyId). */
  readonly id: string
  /** The member's address, in lower case. */
  readonly member: string
  readonly name: string
  readonly platform: 'windows'
  readonly publicKey: string
  readonly linkedAt: string
  readonly lastSeenAt?: string
  readonly appVersion?: string
}

/** A PC that was cut: enough to recognise it and tell it so. */
export interface RevokedPc {
  readonly id: string
  readonly at: string
}

interface RegistryFile {
  readonly v: 1
  readonly generation: number
  readonly pcs: readonly LinkedPc[]
  readonly revoked: readonly RevokedPc[]
}

/** Where the registry's generation is also kept (state.json). */
export interface GenerationWitness {
  read(): Promise<number>
  write(generation: number): Promise<void>
}

/** Why the registry is closed. */
export type RegistryClosed = 'stale' | 'unreadable'

/** The registry is closed: nothing is served from it. */
export class RegistryUnavailable extends Error {
  readonly reason: RegistryClosed
  constructor(reason: RegistryClosed) {
    super(`the PC registry is ${reason}`)
    this.name = 'RegistryUnavailable'
    this.reason = reason
  }
}

/** @param member - an address. @returns it as one person, whatever its case. */
export function memberOf(member: string): string {
  return member.trim().toLowerCase()
}

/** @param value - a row of the file. @returns whether it is a linked PC. */
function isLinked(value: unknown): value is LinkedPc {
  const row = value as Partial<LinkedPc> | null
  return typeof row === 'object' && row !== null && typeof row.member === 'string' && row.member !== '' && row.member === memberOf(row.member)
    && pcName(row.name) === row.name && row.platform === 'windows' && typeof row.linkedAt === 'string'
    && publicKeyFrom(row.publicKey) !== undefined && row.id === keyId(row.publicKey as string)
}

/** @param text - the file. @returns it read whole, or undefined when any part of it is not as written here. */
function parsed(text: string): RegistryFile | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  const file = raw as Partial<RegistryFile> | null
  if (typeof file !== 'object' || file === null || file.v !== 1 || !Number.isSafeInteger(file.generation) || (file.generation as number) < 0) return undefined
  if (!Array.isArray(file.pcs) || !file.pcs.every(isLinked) || new Set(file.pcs.map(pc => pc.id)).size !== file.pcs.length) return undefined
  if (!Array.isArray(file.revoked) || !file.revoked.every((row: unknown) => typeof (row as RevokedPc | null)?.id === 'string')) return undefined
  return file as RegistryFile
}

const EMPTY: RegistryFile = { v: 1, generation: 0, pcs: [], revoked: [] }

/** The registry. */
export class PcRegistry {
  readonly #path: string
  readonly #witness: GenerationWitness
  #file: RegistryFile | undefined
  #closed: RegistryClosed | undefined
  #chain: Promise<unknown> = Promise.resolve()

  /** @param path - its file. @param witness - the generation kept in the state. */
  constructor(path: string, witness: GenerationWitness) {
    this.#path = path
    this.#witness = witness
  }

  /** Read the file and hold it against the state. @returns why it stays closed, or undefined when it serves. */
  async load(): Promise<RegistryClosed | undefined> {
    const known = await this.#witness.read()
    let file: RegistryFile | undefined
    try {
      file = parsed(await readFile(this.#path, 'utf8'))
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') file = EMPTY
    }
    this.#file = file
    this.#closed = file === undefined ? 'unreadable' : file.generation < known ? 'stale' : undefined
    return this.#closed
  }

  /** @returns why it is closed, if it is. */
  get closed(): RegistryClosed | undefined {
    return this.#file === undefined ? this.#closed ?? 'unreadable' : this.#closed
  }

  /** @returns the file, when it may be served. */
  #open(): RegistryFile {
    if (this.closed !== undefined || this.#file === undefined) throw new RegistryUnavailable(this.closed ?? 'unreadable')
    return this.#file
  }

  /** @returns the registry's generation. */
  get generation(): number {
    return this.#open().generation
  }

  /** @returns every linked PC. */
  all(): readonly LinkedPc[] {
    return this.#open().pcs
  }

  /** @param member - a person. @returns their PCs, oldest first. */
  of(member: string): readonly LinkedPc[] {
    return this.all().filter(pc => pc.member === memberOf(member))
  }

  /** @param id - a PC. @returns it, when linked. */
  get(id: string): LinkedPc | undefined {
    return this.all().find(pc => pc.id === id)
  }

  /** @param id - a PC. @returns whether it was cut. */
  wasRevoked(id: string): boolean {
    return this.#open().revoked.some(row => row.id === id)
  }

  /** @param pc - a PC to link. @returns why it is not, or undefined once written. */
  link(pc: LinkedPc): Promise<'too-many' | 'name-taken' | 'known' | undefined> {
    return this.#change((file) => {
      const own = file.pcs.filter(other => other.member === pc.member)
      if (file.pcs.some(other => other.id === pc.id) || file.revoked.some(row => row.id === pc.id)) return { value: 'known' as const }
      if (own.length >= MAX_PCS) return { value: 'too-many' as const }
      if (nameTaken(own, pc.name)) return { value: 'name-taken' as const }
      return { file: { ...file, generation: file.generation + 1, pcs: [...file.pcs, pc] }, value: undefined }
    })
  }

  /** @param ids - PCs to cut. @param at - when. @returns those that were linked. */
  revoke(ids: readonly string[], at: string): Promise<readonly LinkedPc[]> {
    return this.#change((file) => {
      const cut = file.pcs.filter(pc => ids.includes(pc.id))
      if (cut.length === 0) return { value: cut }
      return {
        file: {
          ...file,
          generation: file.generation + 1,
          pcs: file.pcs.filter(pc => !ids.includes(pc.id)),
          revoked: [...file.revoked, ...cut.map(pc => ({ id: pc.id, at }))].slice(-MAX_REVOKED),
        },
        value: cut,
      }
    })
  }

  /** @param id - a PC. @param member - its member. @param name - its new name. @returns it, or why not. */
  rename(id: string, member: string, name: string): Promise<LinkedPc | 'not-found' | 'name-taken'> {
    return this.#change<LinkedPc | 'not-found' | 'name-taken'>((file) => {
      const pc = file.pcs.find(other => other.id === id && other.member === memberOf(member))
      if (pc === undefined) return { value: 'not-found' }
      if (nameTaken(file.pcs.filter(other => other.member === pc.member && other.id !== id), name)) return { value: 'name-taken' }
      const renamed = { ...pc, name }
      return { file: { ...file, pcs: file.pcs.map(other => (other.id === id ? renamed : other)) }, value: renamed }
    })
  }

  /** @param id - a PC. @param seen - when it was last there, and its program's version. */
  seen(id: string, seen: { readonly at: string; readonly appVersion?: string }): Promise<void> {
    return this.#change((file) => {
      if (!file.pcs.some(pc => pc.id === id)) return { value: undefined }
      const pcs = file.pcs.map(pc => (pc.id !== id
        ? pc
        : { ...pc, lastSeenAt: seen.at, ...(seen.appVersion === undefined ? {} : { appVersion: seen.appVersion }) }))
      return { file: { ...file, pcs }, value: undefined }
    })
  }

  /**
   * Start again from no PC: only when the registry is closed. The file set aside is kept.
   * @param at - when.
   * @returns whether it was closed, so reset.
   */
  reset(at: string): Promise<boolean> {
    return this.#serial(async () => {
      if (this.closed === undefined) return false
      const generation = Math.max(this.#file?.generation ?? 0, await this.#witness.read()) + 1
      await rename(this.#path, `${this.#path}.${at.replace(/[^0-9]/g, '')}.old`).catch((error: unknown) => {
        if ((error as { code?: unknown }).code !== 'ENOENT') throw error
      })
      const file: RegistryFile = { ...EMPTY, generation }
      await this.#save(file)
      await this.#witness.write(generation)
      this.#file = file
      this.#closed = undefined
      return true
    })
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(work, work)
    this.#chain = next.catch(() => undefined)
    return next
  }

  /** One change at a time: the file first, then the state's witness, so that a stop between them never looks stale. */
  #change<T>(work: (file: RegistryFile) => { readonly file?: RegistryFile; readonly value: T }): Promise<T> {
    return this.#serial(async () => {
      const before = this.#open()
      const { file, value } = work(before)
      if (file === undefined) return value
      await this.#save(file)
      this.#file = file
      if (file.generation !== before.generation) await this.#witness.write(file.generation)
      return value
    })
  }

  async #save(file: RegistryFile): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 })
    const temporary = `${this.#path}.tmp`
    const handle = await open(temporary, 'w', 0o600)
    try {
      await handle.chmod(0o600)
      await handle.writeFile(`${JSON.stringify(file, null, 2)}\n`, 'utf8')
      // On disk before the rename: a revocation answered is a revocation kept.
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, this.#path)
  }
}

/** @param pcs - a member's PCs. @param name - a name. @returns whether one has it, whatever its case. */
export function nameTaken(pcs: readonly LinkedPc[], name: string): boolean {
  return pcs.some(pc => pc.name.toLowerCase() === name.toLowerCase())
}
