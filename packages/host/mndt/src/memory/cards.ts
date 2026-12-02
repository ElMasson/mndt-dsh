/**
 * The memory's cards (memory PR 3, B's names): propose_memory (a note to keep) and
 * propose_memory_scope (a note to move). An agent proposes from its turn; the host
 * resolves the scope from that turn, never from what the agent said; a person
 * approves, and the note is written in their name, within what the base lets them
 * write (canApprove; else refusedBecause, the host's sentence).
 */
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import type { MemoryAudience, MemoryProposal, MemoryScopeProposal, MemoryScopeRef } from '../core/index.ts'
import type { MemoryBase, MemoryReader } from './base.ts'
import { DOMAIN_ID } from './domains.ts'

/** Why a memory card was refused as asked. */
export class MemoryCardRefusal extends Error {
  /** @param message - the host's sentence. */
  constructor(message: string) {
    super(message)
    this.name = 'MemoryCardRefusal'
  }
}

/** The turn a card is asked from: the host's, never the request's. */
export interface CardTurn {
  /** The person whose message the agent answers (a person's note is theirs). */
  readonly asker: string | undefined
  readonly channelId: string
  readonly agentId: string
  /** The space's slug, the company scope's id. */
  readonly company: string
}

const KINDS = new Set(['fact', 'decision', 'preference'])
const ROLES = new Set(['viewer', 'operator', 'admin', 'owner'])
const SOURCES = new Set(['message', 'mail', 'call', 'mission'])

/**
 * @param raw - what the agent asked: scope (person, group, agent, company), minRole and domains for company.
 * @param turn - its turn. @returns the scope and audience, the host's.
 * @throws MemoryCardRefusal on a scope the turn cannot give.
 */
function scopeOf(raw: Record<string, unknown>, turn: CardTurn): { scope: MemoryScopeRef; audience?: MemoryAudience } {
  if (raw.scope === 'person') {
    if (turn.asker === undefined) throw new MemoryCardRefusal('une note personnelle se propose en répondant à une personne')
    return { scope: { kind: 'person', id: turn.asker } }
  }
  if (raw.scope === 'group') return { scope: { kind: 'group', id: turn.channelId } }
  if (raw.scope === 'agent') return { scope: { kind: 'agent', id: turn.agentId } }
  if (raw.scope === 'company') {
    if (typeof raw.minRole !== 'string' || !ROLES.has(raw.minRole)) throw new MemoryCardRefusal('une note de l’entreprise dit qui peut la lire (minRole)')
    const domains = raw.domains === undefined ? [] : raw.domains
    if (!Array.isArray(domains) || domains.some(id => typeof id !== 'string' || !DOMAIN_ID.test(id))) throw new MemoryCardRefusal('des domaines invalides')
    return { scope: { kind: 'company', id: turn.company }, audience: { minRole: raw.minRole as MemoryAudience['minRole'], domains: [...new Set(domains as string[])].sort() } }
  }
  throw new MemoryCardRefusal('la portée est person, group, agent ou company')
}

/** @param raw - the agent's propose_memory. @param turn - its turn. @returns the proposal, checked. */
export function memoryProposalOf(raw: unknown, turn: CardTurn): MemoryProposal {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof input.kind !== 'string' || !KINDS.has(input.kind)) throw new MemoryCardRefusal('le genre est fact, decision ou preference')
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (text === '' || text.length > 4000) throw new MemoryCardRefusal('le texte fait de 1 à 4 000 caractères')
  return {
    kind: input.kind as MemoryProposal['kind'], text, ...scopeOf(input, turn),
    ...(typeof input.source === 'string' && SOURCES.has(input.source) ? { source: { kind: input.source as 'message' } } : {}),
  }
}

/** @param raw - the agent's propose_memory_scope. @param turn - its turn. @returns the proposal, checked. */
export function memoryScopeProposalOf(raw: unknown, turn: CardTurn): MemoryScopeProposal {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof input.noteId !== 'string' || input.noteId.trim() === '') throw new MemoryCardRefusal('la note à déplacer est nommée par son id')
  return { noteId: input.noteId.trim(), ...scopeOf(input, turn) }
}

/** What a reader may do with a memory card. */
export interface MemoryCardRight {
  readonly canApprove: boolean
  readonly refusedBecause?: string
}

/**
 * @param reader - the person, as the base reads them. @param role - their role.
 * @param scope - the note's scope. @param audience - its audience.
 * @returns why they could not write it, in the host's words (the base has the last word).
 */
function whyNot(reader: MemoryReader, scope: MemoryScopeRef, audience: MemoryAudience | undefined): string {
  if (scope.kind === 'person') return 'une note personnelle s’approuve par la personne elle-même'
  if (scope.kind === 'group') return 'seul un membre du canal l’approuve'
  if (scope.kind === 'agent') return 'la mémoire d’un agent s’approuve par un owner ou un admin'
  const rank = (role: string | undefined) => ['viewer', 'operator', 'admin', 'owner'].indexOf(role ?? '')
  if (rank(reader.role) < rank(audience?.minRole)) return 'votre rôle ne couvre pas qui pourra la lire'
  return 'il vous manque un des domaines de cette note'
}

/**
 * @param base - the memory base. @param reader - the person. @param role - their role.
 * @param card - the card's proposal. @returns whether they may approve it, and why not.
 */
export async function memoryCardRight(
  base: MemoryBase, reader: MemoryReader, role: Role | undefined,
  card: { readonly memoryProposal?: MemoryProposal; readonly memoryScopeProposal?: MemoryScopeProposal },
): Promise<MemoryCardRight> {
  const target = card.memoryProposal ?? card.memoryScopeProposal
  if (target === undefined) return { canApprove: false, refusedBecause: 'cette carte ne propose rien' }
  // An agent's memory: an owner or an admin approves it, reading as that agent.
  const writer: MemoryReader = target.scope.kind === 'agent' && (role === 'owner' || role === 'admin') ? { ...reader, agent: target.scope.id } : reader
  if (card.memoryScopeProposal !== undefined) {
    const note = await base.note(writer, card.memoryScopeProposal.noteId)
    if (note === undefined) return { canApprove: false, refusedBecause: 'cette note n’existe plus, ou vous ne la lisez pas' }
    if (note.createdBy !== reader.actor) return { canApprove: false, refusedBecause: 'seul l’auteur d’une note la déplace' }
  }
  const draft = { scope: target.scope, ...(target.audience === undefined ? {} : { audience: target.audience }), createdBy: reader.actor }
  if (await base.canWrite(writer, draft)) return { canApprove: true }
  return { canApprove: false, refusedBecause: whyNot(writer, target.scope, target.audience) }
}

/** @param reader - the approver. @param role - their role. @param scope - the note's. @returns the reader they write as. */
export function writerFor(reader: MemoryReader, role: Role | undefined, scope: MemoryScopeRef): MemoryReader {
  return scope.kind === 'agent' && (role === 'owner' || role === 'admin') ? { ...reader, agent: scope.id } : reader
}
