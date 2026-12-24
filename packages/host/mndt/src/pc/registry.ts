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
/** What decides nothing (when a PC was last there) is written this often at most. */
const LAZY_WRITE_MS = 5 * 60_000
/** Two readings of a missing role further apart than this are not one absence: it starts again. */
const ABSENCE_GAP_MS = 24 * 3_600_000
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

/** A member whose role is missing: their PCs are suspended. */
export interface Absence {
  readonly member: string
  /** Since when it was read as missing without a break, and the last time it was. Undefined: only from doubtful tables. */
  readonly since?: string
  readonly last?: string
}

interface RegistryFile {
  readonly v: 1
  readonly generation: number
  readonly pcs: readonly LinkedPc[]
  readonly revoked: readonly RevokedPc[]
  readonly absences?: readonly Absence[]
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
  if (file.absences !== undefined && !(Array.isArray(file.absences) && file.absences.every(isAbsence))) return undefined
  return file as RegistryFile
}

/** @param value - a row of the file. @returns whether it is an absence. */
function isAbsence(value: unknown): value is Absence {
  const row = value as Partial<Absence> | null
  const isDate = (text: unknown): boolean => text === undefined || (typeof text === 'string' && !Number.isNaN(Date.parse(text)))
  return typeof row === 'object' && row !== null && typeof row.member === 'string' && isDate(row.since) && isDate(row.last)
}

const EMPTY: RegistryFile = { v: 1, generation: 0, pcs: [], revoked: [] }

/** The registry. */
export class PcRegistry {
  readonly #path: string
  readonly #witness: GenerationWitness
  #file: RegistryFile | undefined
  #closed: RegistryClosed | undefined
  #chain: Promise<unknown> = Promise.resolve()
  readonly #lazyMs: number
  /** Whether something kept in memory waits to be written, and what will write it. */
  #waiting = false
  #timer: ReturnType<typeof setTimeout> | undefined

  /**
   * @param path - its file. @param witness - the generation kept in the state.
   * @param lazyMs - for the tests: how long what decides nothing waits.
   */
  constructor(path: string, witness: GenerationWitness, lazyMs = LAZY_WRITE_MS) {
    this.#path = path
    this.#witness = witness
    this.#lazyMs = lazyMs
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
          // An absence is told of members who have a PC.
          absences: (file.absences ?? []).filter(row => file.pcs.some(pc => pc.member === row.member && !ids.includes(pc.id))),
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

  /**
   * Kept in memory at once, on disk later, with the next change or after a few
   * minutes: a sudden stop may lose it.
   * @param id - a PC. @param seen - when it was last there, and its program's version.
   */
  seen(id: string, seen: { readonly at: string; readonly appVersion?: string }): Promise<void> {
    return this.#change((file) => {
      if (!file.pcs.some(pc => pc.id === id)) return { value: undefined }
      const pcs = file.pcs.map(pc => (pc.id !== id
        ? pc
        : { ...pc, lastSeenAt: seen.at, ...(seen.appVersion === undefined ? {} : { appVersion: seen.appVersion }) }))
      return { file: { ...file, pcs }, value: undefined, lazy: true }
    })
  }

  /** @param member - a person. @returns whether their PCs are suspended. */
  suspended(member: string): boolean {
    return this.#open().absences?.some(row => row.member === memberOf(member)) === true
  }

  /**
   * A member's role was read as missing.
   * @param member - who. @param at - when.
   * @param sure - whether the table read is whole: a doubtful one suspends, and counts for nothing more.
   * @returns whether it is new, and since when it was read as missing without a break.
   */
  absent(member: string, at: string, sure: boolean): Promise<{ readonly added: boolean; readonly since?: string }> {
    return this.#change<{ added: boolean; since?: string }>((file) => {
      const known = file.absences?.find(row => row.member === memberOf(member))
      const gap = known?.last === undefined ? Number.NaN : Date.parse(at) - Date.parse(known.last)
      // A clock that went back measures nothing: the count starts again.
      const unbroken = known !== undefined && gap >= 0 && gap <= ABSENCE_GAP_MS
      const since = unbroken ? known.since : sure ? at : undefined
      const last = sure ? at : unbroken ? known.last : undefined
      const row: Absence = { member: memberOf(member), ...(since === undefined ? {} : { since }), ...(last === undefined ? {} : { last }) }
      return {
        file: { ...file, absences: [...(file.absences ?? []).filter(other => other.member !== row.member), row] },
        value: { added: known === undefined, ...(since === undefined ? {} : { since }) }, lazy: known !== undefined,
      }
    })
  }

  /** @param member - whose role is back. @returns whether their PCs were suspended. */
  present(member: string): Promise<boolean> {
    return this.#change((file) => {
      const absences = (file.absences ?? []).filter(row => row.member !== memberOf(member))
      return absences.length === (file.absences?.length ?? 0) ? { value: false } : { file: { ...file, absences }, value: true }
    })
  }

  /** Write now what waits to be. */
  async flush(): Promise<void> {
    await this.#serial(async () => {
      if (this.#waiting) await this.#save(this.#open())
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
  #change<T>(work: (file: RegistryFile) => { readonly file?: RegistryFile; readonly value: T; readonly lazy?: boolean }): Promise<T> {
    return this.#serial(async () => {
      const before = this.#open()
      const { file, value, lazy } = work(before)
      if (file === undefined) return value
      if (lazy === true) {
        this.#file = file
        this.#waiting = true
        this.#timer ??= setTimeout(() => { this.#timer = undefined; void this.flush().catch(() => undefined) }, this.#lazyMs).unref()
        return value
      }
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
    // What waited in memory was written with the rest.
    this.#waiting = false
    clearTimeout(this.#timer)
    this.#timer = undefined
  }
}

/** @param pcs - a member's PCs. @param name - a name. @returns whether one has it, whatever its case. */
export function nameTaken(pcs: readonly LinkedPc[], name: string): boolean {
  return pcs.some(pc => pc.name.toLowerCase() === name.toLowerCase())
}
