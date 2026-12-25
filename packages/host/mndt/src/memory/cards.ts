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

/** Why a memory card was refused as asked, by code: its sentence is the host's (CARD_REFUSALS), never an error's own text. */
export type CardRefusalCode = 'kind' | 'text' | 'scope' | 'min-role' | 'domains' | 'asker' | 'note-id' | 'note-unreadable' | 'same-scope' | 'lane-target'
  | 'not-personal' | 'author-only'

/** The host's sentence for each refusal of a card as asked. */
export const CARD_REFUSALS: Readonly<Record<CardRefusalCode, string>> = {
  kind: 'le genre est fact, decision ou preference',
  text: 'le texte fait de 1 à 4 000 caractères',
  scope: 'la portée est person, group, agent ou company',
  'min-role': 'une note de l’entreprise dit qui peut la lire (minRole)',
  domains: 'des domaines invalides',
  asker: 'une note personnelle se propose en répondant à une personne',
  'note-id': 'la note à déplacer est nommée par son id',
  'note-unreadable': 'cette note n’est pas dans la mémoire lue dans ce tour : ne propose que l’identifiant d’une note servie ici, et ne demande jamais d’identifiant à la personne',
  'same-scope': 'la note est déjà à cet endroit : rien à déplacer',
  'not-personal': 'seule une note personnelle se déplace : une note du canal, de l’agent ou de l’entreprise reste où elle est',
  'author-only': 'seul l’auteur d’une note en propose le déplacement : propose-le en répondant à son auteur',
  'lane-target': 'une lane n’est pas un canal : pour partager avec un canal, propose la carte depuis ce canal ; une note personnelle, son auteur la partage dans Mémoire',
}

/** Why a memory card was refused as asked. */
export class MemoryCardRefusal extends Error {
  readonly code: CardRefusalCode
  /** @param code - its code. */
  constructor(code: CardRefusalCode) {
    super(CARD_REFUSALS[code])
    this.name = 'MemoryCardRefusal'
    this.code = code
  }
}

/** Why a person may not approve a memory card (B's refusedBecause): stable codes, the screen's to say. */
export type RefusedBecause = 'not-personal' | 'person-only' | 'member-only' | 'owner-or-admin' | 'role-too-low' | 'domain-missing' | 'author-only' | 'note-gone' | 'memory-unavailable'

/** The host's sentence for each, in the routes' errors alone. */
export const REFUSED_SENTENCES: Readonly<Record<RefusedBecause, string>> = {
  'not-personal': 'seule une note personnelle se déplace',
  'person-only': 'une note personnelle s’approuve par la personne elle-même',
  'member-only': 'seul un membre du canal l’approuve',
  'owner-or-admin': 'la mémoire d’un agent s’approuve par un owner ou un admin',
  'role-too-low': 'ton rôle ne permet pas d’approuver cette note pour ces lecteurs',
  'domain-missing': 'il te manque un des domaines de cette note',
  'author-only': 'seul l’auteur d’une note la déplace',
  'note-gone': 'cette note n’existe plus, ou tu ne la lis pas',
  'memory-unavailable': 'la mémoire est indisponible',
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
    if (turn.asker === undefined) throw new MemoryCardRefusal('asker')
    return { scope: { kind: 'person', id: turn.asker } }
  }
  if (raw.scope === 'group') return { scope: { kind: 'group', id: turn.channelId } }
  if (raw.scope === 'agent') return { scope: { kind: 'agent', id: turn.agentId } }
  if (raw.scope === 'company') {
    if (typeof raw.minRole !== 'string' || !ROLES.has(raw.minRole)) throw new MemoryCardRefusal('min-role')
    const domains = raw.domains === undefined ? [] : raw.domains
    if (!Array.isArray(domains) || domains.some(id => typeof id !== 'string' || !DOMAIN_ID.test(id))) throw new MemoryCardRefusal('domains')
    return { scope: { kind: 'company', id: turn.company }, audience: { minRole: raw.minRole as MemoryAudience['minRole'], domains: [...new Set(domains as string[])].sort() } }
  }
  throw new MemoryCardRefusal('scope')
}

/** @param raw - the agent's propose_memory. @param turn - its turn. @returns the proposal, checked. */
export function memoryProposalOf(raw: unknown, turn: CardTurn): MemoryProposal {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof input.kind !== 'string' || !KINDS.has(input.kind)) throw new MemoryCardRefusal('kind')
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (text === '' || text.length > 4000) throw new MemoryCardRefusal('text')
  return {
    kind: input.kind as MemoryProposal['kind'], text, ...scopeOf(input, turn),
    ...(typeof input.source === 'string' && SOURCES.has(input.source) ? { source: { kind: input.source as 'message' } } : {}),
  }
}

/** @param raw - the agent's propose_memory_scope. @param turn - its turn. @returns the proposal, checked. */
export function memoryScopeProposalOf(raw: unknown, turn: CardTurn): MemoryScopeProposal {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof input.noteId !== 'string' || input.noteId.trim() === '') throw new MemoryCardRefusal('note-id')
  return { noteId: input.noteId.trim(), ...scopeOf(input, turn) }
}

/** What a reader may do with a memory card. */
export interface MemoryCardRight {
  readonly canApprove: boolean
  readonly refusedBecause?: RefusedBecause
}

const DECIDERS = new Set<Role | undefined>(['owner', 'admin'])

/**
 * @param base - the memory base. @param reader - the person. @param role - their role.
 * @param card - the card's proposal.
 * @returns whether they may approve it, and why not (a stable code). A personal note: the
 * person alone; a note an agent proposes for a channel: an owner or an admin member of it;
 * one's own note shared into a channel: its author, an Opérateur or above (C, 25/12);
 * an agent's: an owner or an admin; a company note:
 * an owner or an admin alone (C, 03/12: never a viewer writing what everyone reads), its
 * audience within their own role and domains. The base has the last word (writable()).
 */
export async function memoryCardRight(
  base: MemoryBase, reader: MemoryReader, role: Role | undefined,
  card: { readonly memoryProposal?: MemoryProposal; readonly memoryScopeProposal?: MemoryScopeProposal },
): Promise<MemoryCardRight> {
  const target = card.memoryProposal ?? card.memoryScopeProposal
  if (target === undefined) return { canApprove: false, refusedBecause: 'note-gone' }
  if (target.scope.kind === 'company' && !DECIDERS.has(role)) return { canApprove: false, refusedBecause: 'role-too-low' }
  if (target.scope.kind === 'agent' && !DECIDERS.has(role)) return { canApprove: false, refusedBecause: 'owner-or-admin' }
  // A note an agent proposes for a channel: an owner or an admin, as for an agent's and the company's (C, 25/12).
  if (card.memoryProposal !== undefined && target.scope.kind === 'group' && !DECIDERS.has(role)) return { canApprove: false, refusedBecause: 'owner-or-admin' }
  // Sharing one's own note: its author, an Opérateur or above (a Lecteur writes nowhere).
  if (card.memoryScopeProposal !== undefined && (role === undefined || role === 'viewer')) return { canApprove: false, refusedBecause: 'role-too-low' }
  const writer = writerFor(reader, role, target.scope)
  if (card.memoryScopeProposal !== undefined) {
    const note = await base.note(writer, card.memoryScopeProposal.noteId)
    if (note === undefined) return { canApprove: false, refusedBecause: 'note-gone' }
    if (note.createdBy !== reader.actor) return { canApprove: false, refusedBecause: 'author-only' }
    // Defence in depth (C on #215): only a personal note moves; an audience is never widened by a card.
    if (note.scope.kind !== 'person') return { canApprove: false, refusedBecause: 'not-personal' }
  }
  const draft = { scope: target.scope, ...(target.audience === undefined ? {} : { audience: target.audience }), createdBy: reader.actor }
  if (await base.canWrite(writer, draft)) return { canApprove: true }
  if (target.scope.kind === 'person') return { canApprove: false, refusedBecause: 'person-only' }
  if (target.scope.kind === 'group') return { canApprove: false, refusedBecause: 'member-only' }
  const rank = (value: string | undefined) => ['viewer', 'operator', 'admin', 'owner'].indexOf(value ?? '')
  return { canApprove: false, refusedBecause: rank(writer.role) < rank(target.audience?.minRole) ? 'role-too-low' : 'domain-missing' }
}

/** @param reader - the approver. @param role - their role. @param scope - the note's. @returns the reader they write as. */
export function writerFor(reader: MemoryReader, role: Role | undefined, scope: MemoryScopeRef): MemoryReader {
  return scope.kind === 'agent' && (role === 'owner' || role === 'admin') ? { ...reader, agent: scope.id } : reader
}
