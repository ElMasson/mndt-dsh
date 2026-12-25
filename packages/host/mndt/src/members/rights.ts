/**
 * The rights of the roles (contrat-roles.md, decisions of C on 25/12): who may write
 * where, start what, and decide which card. One place for each rule, read by the route
 * that enforces it and by the `can` the screen is served: the screen never offers what
 * the route refuses, nor hides what it allows.
 *
 * On a team instance (behind the sign-on proxy):
 * - a Lecteur (viewer) reads. They write in no conversation, open none, start nothing
 *   (no turn, no task, no computer), add no connection and approve no card. What they
 *   may still do withdraws: delete their message, leave a direct, pause or delete their
 *   own request, reject the card of their own note, disconnect, turn their computer off
 *   (api.ts VIEWER_WITHDRAWS, refused before any route otherwise);
 * - a task: run by hand or set going again by a decider, or by its requester when it is a
 *   task of their own lane with one of that lane's agents; paused and deleted by its
 *   requester (even a Lecteur now: it withdraws) or a decider;
 * - send-email, publish, spend, delete, an agent, a channel's context: Admin and
 *   Propriétaire (an agent above the default ceiling, the Propriétaire alone; a context, a
 *   member of its channel);
 * - the memory cards: the base's rules (memory/cards.ts memoryCardRight), a writer's role
 *   to approve (memoryCardDecision);
 * - a connection card: its requester alone, and only to say « pas maintenant »; their
 *   requester gone, a decider may reject it.
 * A card's requester is read again at decision time: gone, it can no longer be approved
 * (requesterLeft); unsure (members/standing.ts), nothing is approved (roles-unreadable).
 *
 * Off a team instance (a workstation reached by tokens) no standing is read, and the answers
 * are those from before these rules for whoever is not a Lecteur: a person the table does not
 * name (a solo table without an owner) keeps them all (contrat-roles.md, §0). A Lecteur reads
 * there too.
 */
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import { DEFAULT_EUR_PER_MONTH } from '../core/index.ts'
import type { Approval, Channel, Schedule, WorkbenchState } from '../core/index.ts'
import type { Standing } from './standing.ts'

const ORDER: readonly Role[] = ['viewer', 'operator', 'admin', 'owner']

/** @param role - a role, or none. @returns whether it decides for the space (Admin, Propriétaire). */
export function decides(role: Role | undefined): boolean {
  return role === 'admin' || role === 'owner'
}

/** @param role - a role, or none. @returns whether it writes (Opérateur and above). */
export function writes(role: Role | undefined): boolean {
  return role !== undefined && ORDER.indexOf(role) >= ORDER.indexOf('operator')
}

/** Who acts, as the route reads them: their role and their standing now. */
export interface Actor {
  readonly identity: string
  /** Their role in the table the request read (the team gate let them in). */
  readonly role: Role | undefined
  /** Their standing, read on the raw table: unsure, nothing new is decided nor started. */
  readonly standing: Standing
  /**
   * A team instance (behind the sign-on proxy): standings are read and a Lecteur reads only.
   * Elsewhere (a solo workstation, tokens) the answers from before these rules hold.
   */
  readonly team: boolean
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * @param who - the person.
 * @returns whether they may write and start: on a team, their role holds now and writes;
 * elsewhere, anyone but a Lecteur (as before these rules).
 */
function writerNow(who: Actor): boolean {
  return who.team ? who.standing.kind === 'holds' && writes(who.role) : who.role !== 'viewer'
}

/** @param state - the workbench. @param member - a person. @returns their lane, when they have one. */
function laneOf(state: WorkbenchState, member: string): Channel | undefined {
  return (state.channels ?? []).find(channel => channel.kind === 'solo' && channel.members.some(person => same(person, member)))
}

/**
 * A task in its requester's own lane, with one of that lane's agents (a team instance): the
 * requester decides it, and sets it going.
 * @param task - the proposal or the task: its destination, its agent, its requester.
 * @param who - the person asking. @param state - the workbench now.
 * @returns whether it is theirs to decide as an Opérateur.
 */
export function ownLaneTask(
  task: { readonly destination: Schedule['destination']; readonly agentId: string; readonly requestedBy: string },
  who: Actor, state: WorkbenchState,
): boolean {
  if (!who.team || !writes(who.role) || !same(task.requestedBy, who.identity)) return false
  if (task.destination.kind !== 'lane' || !same(task.destination.member, who.identity)) return false
  return laneOf(state, who.identity)?.agents.includes(task.agentId) === true
}

/** Why a card cannot be approved, in the codes the screen reads. */
export type CardRefusal = 'not-yours-to-decide' | 'requester-left' | 'roles-unreadable'

/** Who a card waits for, when the reader may not approve it (B's screen). */
export type DecidableBy = 'owner' | 'decider' | 'requester'

/** What one person may do with one card now. */
export interface CardDecision {
  /** May approve it now (a memory card: once memoryCardDecision added the base's rules). */
  readonly approve: boolean
  /** May reject it now (the same). */
  readonly reject: boolean
  /** Why not approve, when they may not. */
  readonly refused?: CardRefusal
  /** Its requester left the space: it can no longer be approved, a decider may reject it. */
  readonly requesterLeft: boolean
  /**
   * Who may approve it, when the reader may not and someone may; absent when nobody
   * may (its requester left, a Lecteur's own note) or the roles cannot be read.
   */
  readonly decidableBy?: DecidableBy
}

/** @param card - a memory card. @returns whether it is a note of its requester's own (personal, or theirs to share). */
function ownNoteCard(card: Approval): boolean {
  return card.memoryScopeProposal !== undefined || card.memoryProposal?.scope.kind === 'person'
}

/**
 * @param card - the card. @param requester - its requester's standing now. @param state - the workbench.
 * @param team - a team instance.
 * @returns who may approve it, whoever reads: absent when nobody may.
 */
function approvableBy(card: Approval, requester: Standing, state: WorkbenchState, team: boolean): DecidableBy | undefined {
  const asker: Actor = { identity: card.requestedBy, role: requester.kind === 'holds' ? requester.role : undefined, standing: requester, team }
  switch (card.kind) {
    case 'propose_connection':
      // Approved when the host sees the connection made: by its requester, connecting.
      return 'requester'
    case 'propose_memory':
    case 'propose_memory_scope':
      if (!ownNoteCard(card)) return 'decider'
      return !team || writes(asker.role) ? 'requester' : undefined
    case 'propose_schedule':
      return card.scheduleProposal !== undefined && ownLaneTask({ ...card.scheduleProposal, requestedBy: card.requestedBy }, asker, state)
        ? 'requester'
        : 'decider'
    case 'propose_agent':
      return (card.proposal?.eurPerMonth ?? DEFAULT_EUR_PER_MONTH) > DEFAULT_EUR_PER_MONTH ? 'owner' : 'decider'
    default:
      return 'decider'
  }
}

/**
 * @param card - the card. @param who - the person deciding.
 * @param requester - the card's requester's standing now (read at decision time).
 * @param state - the workbench now.
 * @returns what they may do with it. A memory card's answer is completed by memoryCardDecision.
 */
export function cardDecision(card: Approval, who: Actor, requester: Standing, state: WorkbenchState): CardDecision {
  const pending = card.state === 'pending'
  const requesterLeft = who.team && requester.kind === 'gone'
  const unsure = who.team && (who.standing.kind === 'unsure' || requester.kind === 'unsure')
  const waitsFor = (approve: boolean): { decidableBy?: DecidableBy } => {
    if (approve || !pending || requesterLeft || unsure) return {}
    const by = approvableBy(card, requester, state, who.team)
    return by === undefined ? {} : { decidableBy: by }
  }
  if (card.kind === 'propose_connection') {
    // « Pas maintenant » by its requester; gone, by a decider (never approved by a decision).
    const reject = pending && (same(card.requestedBy, who.identity) || (requesterLeft && decides(who.role)))
    return { approve: false, reject, refused: 'not-yours-to-decide', requesterLeft, ...waitsFor(reject) }
  }
  const lecteur = who.role === 'viewer'
  const byKind = ((): boolean => {
    switch (card.kind) {
      case 'propose_memory':
      case 'propose_memory_scope':
        // The base decides on top (memoryCardDecision); a Lecteur approves nothing.
        return !lecteur
      case 'propose_schedule':
        return decides(who.role)
          || (card.scheduleProposal !== undefined && ownLaneTask({ ...card.scheduleProposal, requestedBy: card.requestedBy }, who, state))
      case 'propose_agent':
        return decides(who.role) && ((card.proposal?.eurPerMonth ?? DEFAULT_EUR_PER_MONTH) <= DEFAULT_EUR_PER_MONTH || who.role === 'owner')
      case 'propose_context': {
        const channel = (state.channels ?? []).find(candidate => candidate.id === card.channelId)
        return decides(who.role) && channel !== undefined && channel.members.some(person => same(person, who.identity))
      }
      default:
        // send-email, publish, spend, delete: what leaves the building, Admin and Propriétaire.
        return decides(who.role)
    }
  })()
  const memory = card.kind === 'propose_memory' || card.kind === 'propose_memory_scope'
  // A memory card: a Lecteur rejects the card of their own note alone; the others, as the base says.
  const reject = pending && (memory
    ? !lecteur || (ownNoteCard(card) && same(card.requestedBy, who.identity))
    : byKind || decides(who.role))
  if (!pending) return { approve: false, reject: false, requesterLeft }
  if (unsure) return { approve: false, reject, refused: 'roles-unreadable', requesterLeft }
  if (!byKind) return { approve: false, reject, refused: 'not-yours-to-decide', requesterLeft, ...waitsFor(false) }
  if (requesterLeft) return { approve: false, reject, refused: 'requester-left', requesterLeft }
  return { approve: true, reject, requesterLeft }
}

/**
 * A memory card's decision with the base's rules (memory/cards.ts memoryCardRight): approved by
 * whom the rights and the base both let; rejected by whom the rights let and the base lets
 * write it, by a decider, or (on a team) by its requester when it is a note of their own.
 * @param decision - cardDecision's answer. @param card - the card. @param who - the person.
 * @param base - memoryCardRight's answer for them.
 * @returns the decision the list serves and the route applies.
 */
export function memoryCardDecision(
  decision: CardDecision, card: Approval, who: Actor, base: { readonly canApprove: boolean },
): CardDecision {
  const own = ownNoteCard(card) && same(card.requestedBy, who.identity)
  const reject = decision.reject && (base.canApprove || decides(who.role) || (who.role === 'viewer' && own))
  if (!decision.approve || base.canApprove) return { ...decision, reject }
  // The rights let them, the base does not: someone else may, unless it is their own note
  // (nobody else writes it) or it is a note of someone else's own (its requester may).
  const { decidableBy: _rights, ...rest } = decision
  const by: DecidableBy | undefined = own ? undefined : ownNoteCard(card) ? 'requester' : 'decider'
  return { ...rest, approve: false, reject, refused: 'not-yours-to-decide', ...(by === undefined ? {} : { decidableBy: by }) }
}

/** What a person may do with a task now: the same rule the routes enforce. */
export interface TaskGestures {
  readonly run: boolean
  readonly pause: boolean
  readonly resume: boolean
  readonly delete: boolean
}

/**
 * @param task - the task. @param who - the person. @param state - the workbench now.
 * @returns their gestures on it (taskAuthority), each in the state it needs.
 */
export function taskGestures(task: Schedule, who: Actor, state: WorkbenchState): TaskGestures {
  const { withdraws, sets } = taskAuthority(task, who, state)
  const paused = task.state === 'paused'
  return {
    run: sets,
    pause: task.state === 'active' && withdraws,
    resume: paused && sets,
    delete: withdraws && task.kind !== 'briefing',
  }
}

/**
 * @param task - the task. @param who - the person. @param state - the workbench now.
 * @returns whether it is theirs to withdraw (pause, delete), and to set going (run by
 * hand, resume), whatever its state: the routes say a wrong state apart.
 * - team: a decider or, for a task of their own lane with one of its agents, its requester
 *   sets it going (an Admin's team task runs at its own pace); its requester or a decider
 *   withdraws it, a Lecteur too (it withdraws); roles unsure, nothing is set going;
 * - elsewhere (as before): its requester or a decider runs an active task and withdraws it;
 *   a decider alone sets a paused one going; a Lecteur sets nothing going.
 */
export function taskAuthority(task: Schedule, who: Actor, state: WorkbenchState): { readonly withdraws: boolean; readonly sets: boolean } {
  const decider = decides(who.role)
  const requester = same(task.requestedBy, who.identity)
  if (!who.team) {
    return { withdraws: decider || requester, sets: who.role !== 'viewer' && (task.state === 'paused' ? decider : decider || requester) }
  }
  if (who.standing.kind === 'gone') return { withdraws: false, sets: false }
  return {
    withdraws: decider || requester,
    sets: who.standing.kind === 'holds' && (decider || ownLaneTask(task, who, state)),
  }
}

/** What a person may do in a conversation. */
export interface ConversationGestures {
  /** Write in it (and so make its agents work): an Opérateur or above, anywhere. */
  readonly post: boolean
}

/** @param channel - a conversation they are a member of. @param who - the person. @returns their gestures in it. */
export function conversationGestures(_channel: Channel, who: Actor): ConversationGestures {
  return { post: writerNow(who) }
}

/** @param who - the person. @returns whether they may create a channel and open a direct. */
export function openings(who: Actor): { readonly createChannel: boolean; readonly openDirect: boolean } {
  return {
    // A channel needs workflows.write (an Opérateur or above), as before.
    createChannel: writerNow(who) && writes(who.role),
    openDirect: writerNow(who),
  }
}

/** @param who - the person. @returns whether they may start their computer. */
export function startsComputer(who: Actor): boolean {
  return writerNow(who)
}

/**
 * @param who - the person. @param note - a note they read (its author, its scope).
 * @returns whether they may propose to share it (POST /memory/:id/scope): its author, a
 * personal note, an Opérateur or above; never while the roles cannot be read. Not which target.
 */
export function sharesNote(who: Actor, note: { readonly createdBy: string; readonly scope: { readonly kind: string } }): boolean {
  return who.standing.kind !== 'unsure' && writerNow(who) && same(note.createdBy, who.identity) && note.scope.kind === 'person'
}

/** @param who - the person. @returns whether they may add a connection of their own. */
export function addsConnection(who: Actor): boolean {
  return writerNow(who)
}

/**
 * The routes a Lecteur may still call, each with why: they withdraw,
 * nothing more. Every other write is refused 403 `read-only` before its route reads
 * anything (api.ts). Rejecting is checked by the decision route (cardDecision).
 */
export const VIEWER_WITHDRAWS: readonly { readonly method: string; readonly pattern: RegExp; readonly why: string }[] = [
  { method: 'POST', pattern: /^\/channels\/[^/]+\/messages\/[^/]+\/delete$/, why: 'delete their own message (its turns stop)' },
  { method: 'POST', pattern: /^\/channels\/[^/]+\/leave$/, why: 'leave a direct' },
  { method: 'POST', pattern: /^\/schedules\/[^/]+\/pause$/, why: 'pause their own request' },
  { method: 'DELETE', pattern: /^\/schedules\/[^/]+$/, why: 'delete their own request' },
  { method: 'POST', pattern: /^\/approvals\/[^/]+\/decide$/, why: 'reject a card of their own (a rejection only)' },
  { method: 'DELETE', pattern: /^\/me\/connections\/[^/]+$/, why: 'disconnect one of their accounts' },
  { method: 'POST', pattern: /^\/me\/machine\/stop$/, why: 'turn their computer off' },
]
