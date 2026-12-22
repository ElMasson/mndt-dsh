/**
 * The space's memory when it has a base (MNDT_MEMORY_HOST): the workbench reads
 * and writes as mndt_app alone; the schema is the one-shot migration
 * container's. At the start, the base is waited for (growing delays, never given
 * up), its schema checked, then state.json's notes copied once. Either ready or
 * unavailable, said: on the screen (503 memory-unavailable, never an empty
 * memory) and in the operator's log. The rest of the product starts whatever
 * the memory does (C on #189).
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import type { Agent, Channel, MemoryNote, Message, TurnMemory } from '../core/index.ts'
import { MEMORY_NOTES } from '../core/index.ts'
import { agentReader } from './agent-reader.ts'
import { ITEM, MemoryBase, passwordFrom } from './base.ts'
import type { MemoryDraft, MemoryReader, MemoryRole, MemoryRow, MemoryScopeKind } from './base.ts'
import { importNotes, MemoryMigrationError } from './migrate-notes.ts'

/** The package whose root carries the migrations: the walk up stops at its package.json. */
const PACKAGE_NAME = '@deepseek-ai/dsh-host-mndt'

/**
 * The schema a version reads: the last migration it ships (deploy/memory/migrations,
 * at the package's root). Found by walking up from where this module runs (src/memory
 * in the tests, lib/ once bundled, a level less: a fixed '../..' read beside the
 * package in the image, and the host failed to load, found by the tenth jump's
 * rehearsal), up to the folder whose package.json is this package's, never beyond.
 * @param from - the module's folder.
 * @returns the version; undefined without the package's root, without the
 * migrations, or with no NNN- migration in them (never 0).
 */
export function schemaVersionFrom(from: string): number | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (packageNameAt(dir) === PACKAGE_NAME) {
      const migrations = join(dir, 'deploy', 'memory', 'migrations')
      if (!existsSync(migrations)) return undefined
      const versions = readdirSync(migrations).filter(name => /^\d{3}-/.test(name)).map(name => Number(name.slice(0, 3)))
      return versions.length === 0 ? undefined : Math.max(...versions)
    }
    if (dirname(dir) === dir) return undefined
  }
}

/** @param dir - a folder. @returns the name its package.json gives, if any. */
function packageNameAt(dir: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && 'name' in parsed && typeof parsed.name === 'string' ? parsed.name : undefined
  } catch {
    return undefined
  }
}

/** The schema this version reads. Undefined (no migrations found): the memory is said unavailable, the host loads all the same. */
export const SCHEMA_VERSION = schemaVersionFrom(import.meta.dirname)

/** Said on the screen when this version carries no migrations (an image built wrong). */
const MEMORY_NO_SCHEMA = 'la mémoire de cet espace est indisponible : cette version ne trouve pas son schéma'

/** Where the memory stands. */
export type MemoryStatus = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/** A note as the API serves it (B's names, 01/12). */
export interface ServedNote {
  readonly id: string
  readonly scope: { readonly kind: MemoryScopeKind; readonly id: string }
  readonly kind: MemoryRow['kind']
  readonly text: string
  readonly createdBy: string
  readonly createdAt: string
  readonly audience?: { readonly minRole: MemoryRole; readonly domains: readonly string[] }
}

/** The previous shape of a note, for the screen that reads it until the new one replaces it. */
export interface LegacyNote {
  readonly id: string
  readonly scope: 'team' | 'user'
  readonly kind: MemoryRow['kind']
  readonly text: string
  readonly createdBy: string
  readonly createdAt: string
}

/** How many days the memory's backups are kept when the space says nothing (MNDT_MEMORY_BACKUP_DAYS). */
export const MEMORY_BACKUP_DAYS_DEFAULT = 7

/**
 * @param value - MNDT_MEMORY_BACKUP_DAYS. @param warn - the operator's log.
 * @returns the days, 1 to 30; empty: 7; anything else: 7, said.
 */
export function memoryBackupDays(value: string | undefined, warn: (line: string) => void): number {
  if (value === undefined || value.trim() === '') return MEMORY_BACKUP_DAYS_DEFAULT
  const days = Number(value)
  if (Number.isInteger(days) && days >= 1 && days <= 30) return days
  warn(`mndt memory: MNDT_MEMORY_BACKUP_DAYS « ${value} » is not 1 to 30 days; the backups are kept ${MEMORY_BACKUP_DAYS_DEFAULT} days`)
  return MEMORY_BACKUP_DAYS_DEFAULT
}

/** What the screen says when the memory cannot be read (never the base's own words). */
export const MEMORY_UNAVAILABLE = 'la mémoire est indisponible'

/** @returns a new note's id. */
export const newNoteId = (): string => `mem_${randomBytes(8).toString('hex')}`

/** @param row - a note of the base. @returns it as served. */
export const served = (row: MemoryRow): ServedNote => ({
  id: row.id, scope: row.scope, kind: row.kind, text: row.text, createdBy: row.createdBy, createdAt: row.createdAt,
  ...(row.audience === undefined ? {} : { audience: row.audience }),
})

/**
 * @param rows - notes of the base.
 * @returns those the previous shape can say, in it: the company's as the team's, a
 * person's as theirs; a channel's or an agent's note has no previous shape, and is left out (never shown as « user »).
 */
export const legacy = (rows: readonly MemoryRow[]): LegacyNote[] => rows
  .filter(row => row.scope.kind === 'company' || row.scope.kind === 'person')
  .map(row => ({ id: row.id, scope: row.scope.kind === 'company' ? 'team' as const : 'user' as const, kind: row.kind, text: row.text, createdBy: row.createdBy, createdAt: row.createdAt }))

/**
 * @param text - a message. @returns a full-text query: its words of four letters or
 * more, any of them (« or »), twelve at most; empty when it has none.
 */
export function turnQuery(text: string): string {
  const words = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []))].slice(0, 12)
  return words.join(' or ')
}

export class TeamMemory {
  readonly #base: MemoryBase | undefined
  readonly company: string
  #status: MemoryStatus
  #stopped = false

  /**
   * @param base - the memory base, or undefined when it is configured but cannot be reached at all (said).
   * @param company - the space's slug, the company scope's id. @param broken - why there is no base.
   */
  constructor(base: MemoryBase | undefined, company: string, broken?: string) {
    this.#base = base
    this.company = company
    this.#status = base === undefined ? { ok: false, reason: broken ?? MEMORY_UNAVAILABLE } : { ok: false, reason: 'la mémoire démarre' }
  }

  /**
   * @param env - the workbench's environment. @param warn - the operator's log.
   * @returns the space's memory when a base is configured, else undefined (state.json, as before). A base
   * configured but not readable (no slug, no password) is an unavailable memory, said: never a silent fallback to state.json.
   */
  static fromEnv(env: Readonly<Record<string, string | undefined>>, warn: (line: string) => void): TeamMemory | undefined {
    const host = env.MNDT_MEMORY_HOST
    if (host === undefined || host === '') return undefined
    const company = env.DSH_MNDT_ORG_SLUG ?? ''
    try {
      if (company === '') throw new Error('DSH_MNDT_ORG_SLUG is not set: the company scope has no id')
      const appPassword = passwordFrom(env.MNDT_MEMORY_APP_FILE ?? '/run/secrets/mndt-memory-app')
      return new TeamMemory(new MemoryBase({ host, appPassword, warn }), company)
    } catch (error) {
      warn(`mndt memory: the base is configured but cannot be used, the memory is unavailable: ${error instanceof Error ? error.message : String(error)}`)
      return new TeamMemory(undefined, company, MEMORY_UNAVAILABLE)
    }
  }

  /** @returns where the memory stands. */
  status(): MemoryStatus {
    return this.#status
  }

  /** @returns the base, when the memory is ready. */
  ready(): MemoryBase | undefined {
    return this.#status.ok ? this.#base : undefined
  }

  /** Stop trying to start (the process ends; a test). */
  stop(): void {
    this.#stopped = true
  }

  /**
   * Wait for the base and its schema (growing delays, never given up), then copy
   * state.json's notes once. A copy that does not account for every note leaves
   * the memory unavailable and stops trying: a person must look.
   * @param notes - state.json's. @param warn - the operator's log. @param delays - the first and the longest pause.
   * @returns where the memory stands after.
   */
  async start(
    notes: () => Promise<readonly MemoryNote[]>, warn: (line: string) => void, delays = { firstMs: 1000, maxMs: 300_000 },
  ): Promise<MemoryStatus> {
    const base = this.#base
    if (base === undefined) return this.#status
    const reads = SCHEMA_VERSION
    if (reads === undefined) {
      this.#status = { ok: false, reason: MEMORY_NO_SCHEMA }
      warn('mndt memory: this version finds no schema migrations (deploy/memory/migrations); the memory is unavailable')
      return this.#status
    }
    let said = ''
    for (let pause = delays.firstMs; !this.#stopped; pause = Math.min(pause * 2, delays.maxMs)) {
      try {
        const version = await base.version()
        if (version < reads) throw new Error(`the base's schema is at version ${version}, this version reads ${reads} (memory-migrate)`)
        const done = await importNotes(base, await notes(), this.company)
        warn(done.state === 'copied'
          ? `mndt memory: the base is ready; ${done.notes} note(s) of state.json copied, once${done.erased > 0 ? `, ${done.erased} erased left out` : ''}`
          : `mndt memory: the base is ready (state.json's ${done.notes} note(s) copied on ${done.at})`)
        this.#status = { ok: true }
        return this.#status
      } catch (error) {
        if (error instanceof MemoryMigrationError) {
          warn(`mndt memory: ${error.message}; nothing else is retried, a person looks (the rest of the space runs)`)
          this.#status = { ok: false, reason: MEMORY_UNAVAILABLE }
          return this.#status
        }
        const why = (error as { code?: string }).code ?? (error instanceof Error ? error.message : String(error))
        if (why !== said) warn(`mndt memory: the base is not ready (${why}); tried again, with growing delays`)
        said = why
        this.#status = { ok: false, reason: 'la mémoire démarre' }
        await new Promise(resolve => setTimeout(resolve, pause))
      }
    }
    return this.#status
  }

  /**
   * @param identity - the person. @param role - their role, if any. @param channels - the space's channels.
   * @param domains - their domains (grants.json).
   * @returns them as the base reads them: their channels are those they are a member of, their domains.
   */
  readerFor(identity: string, role: Role | undefined, channels: readonly Channel[], domains: readonly string[] = []): MemoryReader {
    const actor = identity.trim().toLowerCase()
    return {
      actor,
      ...(role === undefined ? {} : { role }),
      // A channel whose id the settings could not carry holds no note (the base refuses its scope): left
      // out of the reader, so that it never stops its members' reads (C on #189).
      groups: channels
        .filter(channel => ITEM.test(channel.id) && channel.members.some(member => member.trim().toLowerCase() === actor))
        .map(channel => channel.id),
      domains: domains.filter(domain => ITEM.test(domain)),
    }
  }

  /**
   * Erase a note for good (an owner's, RGPD), its whole chain in the base, then
   * every erased note out of state.json too: an erasure leaves no text anywhere.
   * @param reader - the owner. @param id - the note. @param forget - state.json's side (WorkbenchService.forgetMemories).
   * @returns how many notes went from the base.
   */
  async erase(reader: MemoryReader, id: string, forget: (ids: readonly string[]) => Promise<unknown>): Promise<number> {
    const base = this.ready()
    if (base === undefined) throw new Error('the memory is unavailable')
    const gone = await base.erase(reader, id)
    await forget([id, ...await base.erasedIds(reader)])
    return gone
  }

  /**
   * What an agent's turn reads (memory phase 1, PR 2): as the reader its channel
   * gives it (agent-reader.ts: no one in a team channel, the person in a lane),
   * the notes nearest to the message's words, else the latest; in the order of their
   * dates, never of their relevance. The reader is built at each turn, on the channel's
   * members and the roles as they are then.
   * @param who - the agent. @param channel - where it runs. @param asked - the message.
   * @param roleOf - a person's role. @returns the notes, or that the memory is unavailable.
   */
  async forTurn(
    who: Agent, channel: Channel, asked: Message, roleOf: (person: string) => Role | undefined,
    domainsOf: (person: string) => readonly string[] = () => [],
  ): Promise<TurnMemory> {
    const base = this.ready()
    if (base === undefined) return { unavailable: true }
    const reader = agentReader(who, channel, roleOf, domainsOf)
    const words = turnQuery(asked.text)
    let rows = words === '' ? [] : await base.notes(reader, { q: words, limit: MEMORY_NOTES })
    if (rows.length === 0) rows = await base.notes(reader, { limit: 5 })
    // The relevance chooses which notes, never their order: by date, then id, so that a
    // block that holds the same notes is the same text (the model servers' prefix cache).
    const ordered = [...rows].sort((a, b) =>
      (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return { notes: ordered.map(row => ({ id: row.id, kind: row.kind, scope: row.scope.kind, text: row.text })) }
  }

  /**
   * @param scope - a scope as the routes name it: the previous names (team, user, mission) or the new kinds.
   * @param author - who writes. @param channelId - the channel, for a group.
   * @returns the note's scope and audience, or undefined when the name is not a scope.
   */
  scopeOf(scope: unknown, author: string, channelId?: string): Pick<MemoryDraft, 'scope' | 'audience'> | undefined {
    if (scope === 'team' || scope === 'company') return { scope: { kind: 'company', id: this.company }, audience: { minRole: 'viewer', domains: [] } }
    if (scope === 'user' || scope === 'mission' || scope === 'person') return { scope: { kind: 'person', id: author.trim().toLowerCase() } }
    if (scope === 'group' && typeof channelId === 'string' && channelId !== '') return { scope: { kind: 'group', id: channelId } }
    return undefined
  }
}
