/**
 * The space's memory when it has a base (MNDT_MEMORY_HOST): started with the
 * gateway (migrations, then the notes of state.json copied once), and either
 * ready or unavailable, said: a base that failed to start answers « la mémoire
 * est indisponible », never an empty memory (an absence would read as « rien »).
 */
import { randomBytes } from 'node:crypto'
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import type { Channel, MemoryNote } from '../core/index.ts'
import { MemoryBase, passwordFrom } from './base.ts'
import type { MemoryDraft, MemoryReader, MemoryRole, MemoryRow, MemoryScopeKind } from './base.ts'
import { migrateNotes } from './migrate-notes.ts'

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

/** @returns a new note's id. */
export const newNoteId = (): string => `mem_${randomBytes(8).toString('hex')}`

/** @param row - a note of the base. @returns it as served. */
export const served = (row: MemoryRow): ServedNote => ({
  id: row.id, scope: row.scope, kind: row.kind, text: row.text, createdBy: row.createdBy, createdAt: row.createdAt,
  ...(row.audience === undefined ? {} : { audience: row.audience }),
})

/** @param row - a note of the base. @returns it in the previous shape: company is the team's, the rest its author's. */
export const legacy = (row: MemoryRow): LegacyNote => ({
  id: row.id, scope: row.scope.kind === 'company' ? 'team' : 'user', kind: row.kind, text: row.text, createdBy: row.createdBy, createdAt: row.createdAt,
})

export class TeamMemory {
  readonly base: MemoryBase
  readonly company: string
  #status: MemoryStatus = { ok: false, reason: 'la mémoire démarre' }

  /** @param base - the memory base. @param company - the space's slug, the company scope's id. */
  constructor(base: MemoryBase, company: string) {
    this.base = base
    this.company = company
  }

  /**
   * @param env - the workbench's environment.
   * @returns the space's memory when a base is configured, else undefined (state.json, as before).
   * @throws when a base is named but its passwords are not readable: a half-configured memory is the operator's to fix.
   */
  static fromEnv(env: Readonly<Record<string, string | undefined>>): TeamMemory | undefined {
    const host = env.MNDT_MEMORY_HOST
    if (host === undefined || host === '') return undefined
    const company = env.DSH_MNDT_ORG_SLUG ?? ''
    if (company === '') throw new Error('MNDT_MEMORY_HOST is set without DSH_MNDT_ORG_SLUG: the company scope has no id')
    return new TeamMemory(new MemoryBase({
      host,
      ownerPassword: passwordFrom(env.MNDT_MEMORY_OWNER_FILE ?? '/run/secrets/mndt-memory-owner'),
      appPassword: passwordFrom(env.MNDT_MEMORY_APP_FILE ?? '/run/secrets/mndt-memory-app'),
    }), company)
  }

  /** @returns where the memory stands. */
  status(): MemoryStatus {
    return this.#status
  }

  /**
   * Apply the migrations and copy the notes of state.json, once.
   * @param notes - state.json's. @param warn - the operator's log.
   * @param attempts - how many times the base is tried. @param pauseMs - between two.
   * @returns where the memory stands after.
   */
  async start(notes: readonly MemoryNote[], warn: (line: string) => void, attempts = 12, pauseMs = 5000): Promise<MemoryStatus> {
    try {
      // The base may start after the workbench: tried for a while before saying it is down.
      for (let attempt = 1; ; attempt += 1) {
        try {
          await this.base.migrate()
          break
        } catch (error) {
          if (attempt >= attempts) throw error
          await new Promise(resolve => setTimeout(resolve, pauseMs))
        }
      }
      const counted = await migrateNotes(this.base, notes, this.company)
      warn(`mndt memory: the base is ready; ${counted.copied} note(s) of state.json copied now, ${counted.kept} already there`)
      this.#status = { ok: true }
    } catch (error) {
      warn(`mndt memory: the base did not start, the memory is unavailable: ${error instanceof Error ? error.message : String(error)}`)
      this.#status = { ok: false, reason: 'la mémoire est indisponible' }
    }
    return this.#status
  }

  /**
   * @param identity - the person. @param role - their role, if any. @param channels - the space's channels.
   * @returns them as the base reads them: their channels are those they are a member of; no domain yet (memory PR 3).
   */
  readerFor(identity: string, role: Role | undefined, channels: readonly Channel[]): MemoryReader {
    const actor = identity.trim().toLowerCase()
    return {
      actor,
      ...(role === undefined ? {} : { role }),
      groups: channels.filter(channel => channel.members.some(member => member.trim().toLowerCase() === actor)).map(channel => channel.id),
      domains: [],
    }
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
