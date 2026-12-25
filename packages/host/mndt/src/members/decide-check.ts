/**
 * The one check before any decision of a card (contrat-roles.md §2), whoever decides it and
 * wherever: the API's route (POST /approvals/:id/decide) and the shell's `decide`. The rule
 * is members/rights.ts (cardDecision, memoryCardDecision); this module only reads what it needs
 * and says the refusal. A path that decides a card without it is a fault: the test
 * decisionPaths.spec.ts fails when one appears.
 */
import type { Approval, WorkbenchState } from '../core/index.ts'
import { REFUSED_SENTENCES } from '../memory/cards.ts'
import type { MemoryCardRight } from '../memory/cards.ts'
import { cardDecision, memoryCardDecision } from './rights.ts'
import type { Actor } from './rights.ts'
import { ROLES_UNREADABLE } from './standing.ts'
import type { Standing } from './standing.ts'

/** What the check reads, as the caller reads it. */
export interface DecisionDeps {
  /** @returns who decides, as the rights read them. */
  readonly actorOf: (identity: string) => Promise<Actor>
  /** @returns a person's standing now (the card's requester). */
  readonly standingOf: (subject: string) => Promise<Standing>
  /** @returns the workbench now. */
  readonly snapshot: () => Promise<WorkbenchState>
  /**
   * @returns what the memory base lets this person do with a memory card; absent where the
   * caller has no memory base (a memory card is then refused, never decided without it).
   */
  readonly memoryRight?: (card: Approval, identity: string) => Promise<MemoryCardRight>
}

/** A refusal, in the API's words (status, code, sentence). */
export interface DecisionRefusal {
  readonly status: 403 | 503
  readonly code: string
  readonly error: string
  readonly requesterLeft?: boolean
  readonly refusedBecause?: string
}

const NOT_YOURS = 'cette carte ne relève pas de toi'
const REQUESTER_LEFT = 'la personne qui a demandé cette carte n’a plus accès à cet espace : elle ne peut plus être validée'
const NO_MEMORY = 'cet espace n’a pas de mémoire ici : cette carte se décide depuis l’écran'
/** A connection card is never approved by a decision (the host does it when it sees the connection made). */
const CONNECTION_NOT_ALLOWED = 'cette carte se valide en connectant le compte, pas par une décision'

/**
 * @param deps - what to read. @param card - the card, pending. @param identity - who decides.
 * @param decision - approved or rejected.
 * @param abandoned - a decider rejecting a note-moving card they cannot read (C on #213): the
 * caller says it, having checked rights.write.
 * @returns the refusal, or undefined when they may.
 */
export async function checkDecision(
  deps: DecisionDeps, card: Approval, identity: string, decision: 'approved' | 'rejected', abandoned = false,
): Promise<DecisionRefusal | undefined> {
  if (abandoned) return undefined
  const who = await deps.actorOf(identity)
  const rights = cardDecision(card, who, await deps.standingOf(card.requestedBy), await deps.snapshot())
  if (card.kind === 'propose_connection') {
    if (decision === 'approved') return { status: 403, code: 'not-allowed', error: CONNECTION_NOT_ALLOWED }
    return rights.reject ? undefined : { status: 403, code: 'not-allowed', error: NOT_YOURS }
  }
  if (decision === 'approved' && !rights.approve) {
    if (rights.refused === 'roles-unreadable') return { status: 503, code: 'roles-unreadable', error: ROLES_UNREADABLE }
    return { status: 403, code: 'not-yours-to-decide', error: rights.requesterLeft ? REQUESTER_LEFT : NOT_YOURS, requesterLeft: rights.requesterLeft }
  }
  if (decision === 'rejected' && !rights.reject) {
    return { status: 403, code: 'not-yours-to-decide', error: NOT_YOURS, requesterLeft: rights.requesterLeft }
  }
  if (card.kind !== 'propose_memory' && card.kind !== 'propose_memory_scope') return undefined
  // Without a base, nothing is approved; a rejection needs no note written (a decider's, or one's own).
  if (deps.memoryRight === undefined && decision === 'approved') return { status: 503, code: 'memory-unavailable', error: NO_MEMORY }
  const right = deps.memoryRight === undefined ? { canApprove: false } : await deps.memoryRight(card, identity)
  const whole = memoryCardDecision(rights, card, who, right)
  const allowed = decision === 'approved' ? right.canApprove && whole.approve : whole.reject
  if (allowed) return undefined
  return {
    status: 403, code: 'not-allowed', error: REFUSED_SENTENCES[right.refusedBecause ?? 'person-only'],
    ...(right.refusedBecause === undefined ? {} : { refusedBecause: right.refusedBecause }),
  }
}
