/**
 * The rights of the roles (contrat-roles.md, decisions of C on 25/12): who may write
 * where, start what, and decide which card. One place for each rule, read by the route
 * that enforces it and by the `can` the screen is served: the screen never offers what
 * the route refuses, nor hides what it allows.
 * - a Lecteur (viewer) reads: no direct opened nor written, no connection added;
 * - a task in one's own lane with one of one's lane's agents: the requesting Opérateur
 *   decides it, runs it, pauses and resumes it; any other task, an Admin or a Propriétaire;
 * - send-email, publish, spend, delete, an agent, a channel's context: Admin and
 *   Propriétaire (an agent above the default ceiling, the Propriétaire alone; a context, a
 *   member of its channel);
 * - the memory cards: the base's rules (memory/cards.ts memoryCardRight);
 * - a connection card: its requester alone, and only to say « pas maintenant ».
 * A card's requester is read again at decision time: gone, it can no longer be approved
 * (requesterLeft); unsure (members/standing.ts), nothing is approved (roles-unreadable).
 * Off a team instance (a solo workstation) the roles alone decide, as before: no standing is read.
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
   * A team instance (behind the sign-on proxy): standings are read. Elsewhere (a solo
   * workstation, tokens) the roles alone decide, as before; nobody leaves.
   */
  readonly team: boolean
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** @param state - the workbench. @param member - a person. @returns their lane, when they have one. */
function laneOf(state: WorkbenchState, member: string): Channel | undefined {
  return (state.channels ?? []).find(channel => channel.kind === 'solo' && channel.members.some(person => same(person, member)))
}

/**
 * A task in its requester's own lane, with one of that lane's agents: the requester decides it.
 * @param task - the proposal or the task: its destination, its agent, its requester.
 * @param who - the person asking. @param state - the workbench now.
 * @returns whether it is theirs to decide as an Opérateur.
 */
export function ownLaneTask(
  task: { readonly destination: Schedule['destination']; readonly agentId: string; readonly requestedBy: string },
  who: Actor, state: WorkbenchState,
): boolean {
  if (!writes(who.role) || !same(task.requestedBy, who.identity)) return false
  if (task.destination.kind !== 'lane' || !same(task.destination.member, who.identity)) return false
  return laneOf(state, who.identity)?.agents.includes(task.agentId) === true
}

/** Why a card cannot be approved, in the codes the screen reads. */
export type CardRefusal = 'not-yours-to-decide' | 'requester-left' | 'roles-unreadable'

/** What one person may do with one card now. */
export interface CardDecision {
  /** May approve it now (for a memory card: if the base agrees too). */
  readonly approve: boolean
  /** May reject it now. */
  readonly reject: boolean
  /** Why not approve, when they may not. */
  readonly refused?: CardRefusal
  /** Its requester left the space: it can no longer be approved, a decider may reject it. */
  readonly requesterLeft: boolean
}

/**
 * @param card - the card. @param who - the person deciding.
 * @param requester - the card's requester's standing now (read at decision time).
 * @param state - the workbench now.
 * @returns what they may do with it; the memory cards' base rules come on top (memoryCardRight).
 */
export function cardDecision(card: Approval, who: Actor, requester: Standing, state: WorkbenchState): CardDecision {
  const pending = card.state === 'pending'
  if (card.kind === 'propose_connection') {
    const theirs = pending && same(card.requestedBy, who.identity)
    return { approve: false, reject: theirs, refused: 'not-yours-to-decide', requesterLeft: false }
  }
  const byKind = ((): boolean => {
    switch (card.kind) {
      case 'propose_memory':
      case 'propose_memory_scope':
        return true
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
  const requesterLeft = who.team && requester.kind === 'gone'
  const reject = pending && (byKind || decides(who.role))
  if (!pending) return { approve: false, reject: false, requesterLeft }
  if (who.team && (who.standing.kind === 'unsure' || requester.kind === 'unsure')) return { approve: false, reject, refused: 'roles-unreadable', requesterLeft }
  if (!byKind) return { approve: false, reject, refused: 'not-yours-to-decide', requesterLeft }
  if (requesterLeft) return { approve: false, reject, refused: 'requester-left', requesterLeft }
  return { approve: true, reject, requesterLeft }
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
 * @returns their gestures on it: its requester or a decider runs, pauses and deletes it;
 * a paused task is run or resumed by a decider, or by its requester when it is a task of
 * their own lane with one of its agents (it spends what they themselves decided).
 */
export function taskGestures(task: Schedule, who: Actor, state: WorkbenchState): TaskGestures {
  const { mine, restarts } = taskAuthority(task, who, state)
  const paused = task.state === 'paused'
  return {
    run: paused ? restarts : mine,
    pause: task.state === 'active' && mine,
    resume: paused && restarts,
    delete: mine && task.kind !== 'briefing',
  }
}

/**
 * @param task - the task. @param who - the person. @param state - the workbench now.
 * @returns whether it is theirs to pause and delete (mine), and to set going again once
 * paused (restarts), whatever its state: the routes say a wrong state apart.
 */
export function taskAuthority(task: Schedule, who: Actor, state: WorkbenchState): { readonly mine: boolean; readonly restarts: boolean } {
  if (who.team && who.standing.kind !== 'holds') return { mine: false, restarts: false }
  const decider = decides(who.role)
  return {
    mine: decider || (writes(who.role) && same(task.requestedBy, who.identity)),
    restarts: decider || ownLaneTask(task, who, state),
  }
}

/** What a person may do in a conversation, and where they may open one. */
export interface ConversationGestures {
  /** Write in it: a direct is closed to a Lecteur (they read the ones they have). */
  readonly post: boolean
}

/** @param channel - a conversation they are a member of. @param who - the person. @returns their gestures in it. */
export function conversationGestures(channel: Channel, who: Actor): ConversationGestures {
  if (who.team && who.standing.kind !== 'holds') return { post: false }
  return { post: channel.kind !== 'direct' || writes(who.role) }
}

/** @param who - the person. @returns whether they may create a channel and open a direct. */
export function openings(who: Actor): { readonly createChannel: boolean; readonly openDirect: boolean } {
  const holds = !who.team || who.standing.kind === 'holds'
  return { createChannel: holds && writes(who.role), openDirect: holds && writes(who.role) }
}

/** @param who - the person. @returns whether they may start their computer. */
export function startsComputer(who: Actor): boolean {
  return (!who.team || who.standing.kind === 'holds') && who.role !== undefined
}

/** @param who - the person. @returns whether they may add a connection of their own. */
export function addsConnection(who: Actor): boolean {
  return (!who.team || who.standing.kind === 'holds') && writes(who.role)
}
