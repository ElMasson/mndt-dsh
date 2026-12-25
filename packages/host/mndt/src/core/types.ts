/**
 * The mndt workbench domain, expressed as plain values.
 *
 * A mission is a unit of work an agent executes, a brief is what it produced, an
 * approval is a decision a person still owes, and a memory note is a fact the
 * team wants carried forward. Everything is serialisable, so one shape travels
 * over HTTP, through a page, and into a file.
 */
import type { Schedule, ScheduleProposal } from './schedule.ts'

/** The work a mission performs. */
export type MissionKind =
  | 'briefing'
  | 'meeting-prep'
  | 'account-review'
  | 'invoice-chase'
  | 'signal-watch'
  | 'weekly-synthesis'
  | 'custom'

/** Where a mission stands. */
export type MissionStatus = 'queued' | 'running' | 'done' | 'failed' | 'needs-review'

/** Who may read a mission and its brief. */
export type Visibility = 'team' | 'private'

/** One piece of evidence a brief rests on. */
export interface BriefSource {
  readonly connector: string
  readonly ref: string
  readonly label: string
}

/** A unit of agent work. */
export interface Mission {
  readonly id: string
  readonly kind: MissionKind
  readonly prompt: string
  readonly status: MissionStatus
  readonly createdBy: string
  readonly visibility: Visibility
  readonly createdAt: string
  readonly sessionId?: string
  readonly startedAt?: string
  readonly finishedAt?: string
  /**
   * Why it failed, in the host's words for its kind (« Réponse coupée (limite
   * de longueur atteinte). »): what is served. The runtime's or the provider's
   * own words may carry an internal detail: they go to the operator's log only.
   */
  readonly error?: string
  /** The kind of its failure, with `error`. */
  readonly reasonKind?: MissionFailureKind
  readonly tokens?: {
    readonly input: number
    readonly output: number
    /** Cached input tokens read back by the provider. */
    readonly cacheRead?: number
    /** Input tokens written to the provider cache. */
    readonly cacheWrite?: number
  }
  readonly briefId?: string
  /** Servers the mission ran without, served for the screen (a briefing on a space with no facts server). */
  readonly toolsUnavailable?: readonly string[]
  /** The mandate this mission runs under, when it runs under one. */
  readonly mandateId?: string
  /** The automation's name it ran under (« Briefing du matin »), when it ran under one. */
  readonly title?: string
  /**
   * The automation that started it, by the scheduler or by hand: its result is
   * published in the lane of the one it runs for, under the automation's name.
   */
  readonly automationId?: string
  /** What it cost, in euros, when the model's price is known. */
  readonly eur?: number
  /** The model that played it (`provider/model`), and the unreachable route (roles.json) it was the fallback of. */
  readonly model?: string
  readonly fallbackFrom?: string
  /**
   * What of its author's own it read, in words (« tes mails et ton agenda »): its
   * report may quote it, so its author alone opens it to the team, saying so. Empty:
   * it read nothing of the kind. Absent: it has not ended, or it is not known (it ran
   * before this was kept, or on a workstation that holds no policy).
   */
  readonly personalRead?: readonly string[]
}

/** What a mission produced, meant to be read by a person. */
export interface Brief {
  readonly id: string
  readonly missionId: string
  readonly title: string
  readonly markdown: string
  readonly sources: readonly BriefSource[]
  readonly status: 'draft' | 'approved' | 'shared'
  /** Inherited from the mission: a private mission yields a private brief. */
  readonly visibility?: Visibility
  readonly createdBy: string
  readonly createdAt: string
  readonly approvedBy?: string
  readonly approvedAt?: string
}

/** Who a memory note belongs to. */
export type MemoryScope = 'team' | 'user' | 'mission'

/** What kind of thing a memory note records. */
export type MemoryKind = 'fact' | 'decision' | 'preference'

/** Where a note of the memory base belongs (memory/base.ts). */
export interface MemoryScopeRef {
  readonly kind: 'person' | 'group' | 'company' | 'agent'
  readonly id: string
}

/** Who may read a company note: a minimal role and, if any, the domains one of which they must hold. */
export interface MemoryAudience {
  readonly minRole: 'viewer' | 'operator' | 'admin' | 'owner'
  readonly domains: readonly string[]
}

/** What a propose_memory card proposes to keep. */
export interface MemoryProposal {
  readonly kind: 'fact' | 'decision' | 'preference'
  readonly text: string
  readonly scope: MemoryScopeRef
  readonly audience?: MemoryAudience
  readonly source?: { readonly kind: 'message' | 'mail' | 'call' | 'mission'; readonly ref?: string; readonly at?: string }
}

/** What a propose_memory_scope card proposes: a note, elsewhere. */
export interface MemoryScopeProposal {
  readonly noteId: string
  readonly scope: MemoryScopeRef
  readonly audience?: MemoryAudience
}

/** One durable note the team wants to carry forward. */
export interface MemoryNote {
  readonly id: string
  readonly scope: MemoryScope
  readonly kind: MemoryKind
  readonly text: string
  readonly source?: BriefSource
  readonly createdAt: string
  readonly createdBy: string
}

/** Every action that touches the outside world, so a person must decide it: the one list. */
export const APPROVAL_ACTIONS = [
  'send-email', 'publish', 'spend', 'delete', 'propose_agent', 'propose_context', 'propose_schedule',
  'propose_memory', 'propose_memory_scope', 'propose_connection',
] as const

/** An action that touches the outside world, so a person must decide it. */
export type ApprovalAction = typeof APPROVAL_ACTIONS[number]

/**
 * Which cards a direct may hold (C on #213), one line per action, so that a new kind
 * cannot be added without saying (the compiler asks for it):
 * - refused: a direct has no context nor coordination (propose_context), no task runs
 *   later in its name (propose_schedule), and an agent is a space's decision, taken where
 *   a decider reads it (propose_agent);
 * - allowed: its people's own notes (propose_memory, propose_memory_scope: the base's
 *   rules), their own account (propose_connection, filed in their lane), and the actions
 *   that leave the building, decided by a participant.
 */
export const DIRECT_CARDS: Readonly<Record<ApprovalAction, 'allowed' | 'refused'>> = {
  'send-email': 'allowed',
  publish: 'allowed',
  spend: 'allowed',
  delete: 'allowed',
  propose_agent: 'refused',
  propose_context: 'refused',
  propose_schedule: 'refused',
  propose_memory: 'allowed',
  propose_memory_scope: 'allowed',
  propose_connection: 'allowed',
}

/**
 * What a propose_connection card proposes (contract of 04/12, §4): a connector of the
 * catalog, to connect or to disconnect. No value, no field to type: no key, no URL,
 * no account.
 */
export interface ConnectionProposal {
  readonly connector: string
  readonly action: 'connect' | 'disconnect'
}

/**
 * Where an approval stands. `writing`: a memory card whose approval is decided and
 * whose note is not written yet; it is replayed (its note written, or the card back
 * to pending with the refusal said), never left as is (C on #195).
 */
export type ApprovalState = 'pending' | 'approved' | 'rejected' | 'writing'

/** What executing the approved action would mean. */
export interface ApprovalPayload {
  readonly to?: string
  readonly subject?: string
  readonly body?: string
  readonly amount?: number
  readonly note?: string
}

/** One decision a person owes before anything leaves the building. */
export interface Approval {
  readonly id: string
  readonly missionId?: string
  /** The channel whose agent turn asked it: the card shows in that thread. */
  readonly channelId?: string
  /** The human message whose mention gave the turn that asked it. */
  readonly messageId?: string
  readonly kind: ApprovalAction
  readonly title: string
  readonly payload: ApprovalPayload
  /**
   * The person the card is asked for (rights and reading rest on them): for a
   * card an agent's turn asked, the person who mentioned the agent.
   */
  readonly requestedBy: string
  /** The agent whose turn asked the card, when a turn did; absent for a person or a mission. */
  readonly requestedByAgent?: { readonly id: string; readonly handle: string }
  /**
   * Kept, never served as such: the channel and message whose turn asked a personal card
   * filed in its person's lane (a personal note, a connection). Served to that person
   * alone as `askedIn` (visibility.ts servedCard), while they read that message.
   */
  readonly askedFrom?: { readonly channelId: string; readonly messageId: string }
  readonly requestedAt: string
  readonly state: ApprovalState
  readonly decidedBy?: string
  readonly decidedAt?: string
  readonly reason?: string
  /**
   * A propose_agent card: the agent to create, exactly the body of POST /agents.
   * The server creates it from THIS proposal when an owner or an admin approves
   * the card, never from what a page sends.
   */
  readonly proposal?: AgentProposal
  /**
   * A propose_context card: the channel's new context, against the version it
   * was written from. Applied, when approved, only if the context is still at
   * that version (another change in between: 409, the card stays pending).
   */
  readonly contextProposal?: ContextProposal
  /**
   * A propose_schedule card: the recurring task to create, exactly. Its agent and
   * its destination are the host's (the turn's agent, its channel or the
   * requester's lane), never what the request said.
   */
  readonly scheduleProposal?: ScheduleProposal
  /**
   * A propose_memory card (memory PR 3, B's names): the note to keep. Its scope is
   * the host's, from the running turn (the person who asked, the channel, the
   * agent, the company); it is written, when approved, by whoever approves it, in
   * their own name and within what the base lets them write.
   */
  readonly memoryProposal?: MemoryProposal
  /** A propose_memory_scope card: a note to move, by its author alone (the base invalidates a note for its author). */
  readonly memoryScopeProposal?: MemoryScopeProposal
  /**
   * A propose_connection card: its requester's own account (contract of 04/12, §4).
   * Read and decided by its requester alone, filed in their lane; approved when the
   * host sees the connection made (or removed), never by a decision.
   */
  readonly connectionProposal?: ConnectionProposal
  /** The note the approval wrote. */
  readonly noteId?: string
  /**
   * A memory card back to pending because its note could not be written: why, a
   * stable code (not-allowed, invalid, not-found, memory-unavailable).
   */
  readonly noteRefused?: string
  /** The task the approval created. */
  readonly scheduleId?: string
  /** The agent the approval created. */
  readonly agentId?: string
}

/** An agent proposed on a card (lot 1b): the fields of POST /agents. */
export interface AgentProposal {
  readonly handle: string
  readonly name: string
  readonly provider: string
  readonly model: string
  readonly instructions?: string
  readonly connectors?: readonly string[]
  readonly eurPerMonth?: number
}

/** One line of the product's own history. */
export interface WorkbenchEvent {
  readonly at: string
  readonly actor: string
  readonly action: string
  readonly subject: string
  readonly detail?: string
}

/** Where a delegation mandate stands. `expired` is computed from its date. */
export type MandateState = 'proposed' | 'active' | 'expired' | 'retired'

/**
 * One bounded permission: this person lends these connectors, read only, for
 * this many missions a day, until this date, once somebody else signs it.
 */
export interface Mandate {
  readonly id: string
  readonly delegant: string
  readonly delegataire: string
  readonly purpose: string
  readonly connectors: readonly string[]
  readonly missionKinds: readonly MissionKind[]
  readonly dailyCap: number
  readonly expiresOn: string
  readonly state: MandateState
  readonly createdAt: string
  readonly signedBy?: string
  readonly signedAt?: string
  readonly retiredBy?: string
  readonly retiredAt?: string
}

/**
 * A named agent with its own LLM: it answers in the channels it belongs to,
 * when a person mentions it, and never decides anything.
 */
export interface Agent {
  readonly id: string
  /** Mentioned as `@handle`; unique, `[a-z0-9-]{2,32}`. */
  readonly handle: string
  readonly name: string
  /** The pi-ai route: `scaleway-genapi`, `vllm-qwen`, … */
  readonly provider: string
  readonly model: string
  /** Its own framing, prepended to every turn (the lot 1 preset). */
  readonly instructions?: string
  /** The MCP servers it may ever use; a turn gets those its channel also allows. */
  readonly connectors: readonly string[]
  /** Its monthly ceiling in euros; a turn is refused once the month reaches it. */
  readonly eurPerMonth: number
  /** The skills of the space's library it uses (their slugs), three at most: given in its prompt, never a tool. */
  readonly skills?: readonly string[]
  readonly createdBy: string
  readonly createdAt: string
  readonly retiredAt?: string
  /** Who retired it. */
  readonly retiredBy?: string
  /**
   * As served (GET /agents), only while it lasts: the mark of its own model's
   * route (WorkbenchState.routes). Never stored on the agent: the steps it plays
   * on another route (roles.json) are not held by it.
   */
  readonly routeUnreachable?: { readonly since: string; readonly until: string }
  /** What an earlier version stored here: ignored, never served. */
  readonly routeFailedAt?: string
}

/**
 * A model route (`provider/model`) that could not be reached (connection
 * refused, name not found, a time-out, a 5xx). One failure marks nothing (a
 * blip: failedAt); a second one with no success between marks it for
 * ROUTE_UNREACHABLE_MS; lifted by the next call on it that succeeds.
 */
export interface RouteMark {
  readonly failedAt: string
  readonly unreachable?: { readonly since: string; readonly until: string }
}

/**
 * A team channel, one person's own lane, or a direct: a conversation of a few
 * people, readable by them alone, with no title, context, coordination nor settings.
 */
export type ChannelKind = 'team' | 'solo' | 'direct'

/** A conversation shared by its members, people and agents. */
export interface Channel {
  readonly id: string
  /** Unique slug. */
  readonly name: string
  readonly title: string
  readonly kind: ChannelKind
  /** E-mails; a solo lane has exactly one. */
  readonly members: readonly string[]
  /** Agent ids that may be mentioned here. */
  readonly agents: readonly string[]
  /** MCP servers usable in this channel. */
  readonly connectors: readonly string[]
  readonly createdBy: string
  readonly createdAt: string
  /** How a turn of this channel is coordinated; absent, each agent answers alone. */
  readonly coordination?: Coordination
  /**
   * What the channel's agents should know about it, written by its people: the
   * one source (no AGENTS.md mirror). Given to each turn as data, never as an
   * order: it changes neither the tools nor the agent's own framing.
   */
  readonly context?: ChannelContext
}

/**
 * A channel's context. `version` grows by one at every change, an erasure
 * included (the text is then empty): a page writes from the version it read,
 * and a change in between is refused (409 context-changed), never overwritten.
 */
export interface ChannelContext {
  readonly text: string
  readonly version: number
  readonly updatedBy: string
  readonly updatedAt: string
}

/** What a propose_context card proposes. */
export interface ContextProposal {
  /** The new text, trimmed; empty erases the context. */
  readonly text: string
  /** The context version it was written from (0: the channel had none). */
  readonly baseVersion: number
}

/**
 * « Auteur puis vérificateur » (lot 2): a turn of the author is checked by the
 * verifier, an agent of ANOTHER model, against the request; the author corrects
 * once if the verifier finds something. A host script, never an agent's choice.
 */
export type Coordination = AuthorVerifier | ParallelSynthesis | Council

/** « Auteur puis vérificateur ». */
export interface AuthorVerifier {
  readonly mode: 'author-verifier'
  readonly authorId: string
  readonly verifierId: string
}

/**
 * « En parallèle puis synthèse » (lot 2): a turn of the synthesizer has each
 * worker (2 to 4) answer the request on its own, with its own connectors, then
 * the synthesizer, with NO tool, assembles their parts and says where they
 * disagree. Bounded in agents, in calls (workers + 1) and in euros per turn.
 */
export interface ParallelSynthesis {
  readonly mode: 'parallel-synthesis'
  readonly workerIds: readonly string[]
  readonly synthesizerId: string
  /** The most one such turn may cost, all steps together, in euros. */
  readonly maxEurPerTurn: number
}

/**
 * « Conseil » (brief of 15/11): 2 to 4 members answer a question framed by the
 * first of them (the chair) on their own, then critique each other without
 * names, and decide by vote (on the option's index) or by a synthesizer who is
 * not a member. A tie, a lost quorum or « none of these options » escalates.
 */
export interface Council {
  readonly mode: 'council'
  /** The members; the first one, the chair, frames the question. */
  readonly memberIds: readonly string[]
  readonly decision: 'vote' | 'synthesis'
  /** For a synthesis: who decides, never a member. */
  readonly synthesizerId?: string
  /** The most one such turn may cost, all calls together, in euros. */
  readonly maxEurPerTurn: number
}

/** @param coordination - a channel's coordination. @returns the agents it engages. */
export function coordinationAgents(coordination: Coordination): readonly string[] {
  if (coordination.mode === 'council') {
    return [...coordination.memberIds, ...(coordination.synthesizerId === undefined ? [] : [coordination.synthesizerId])]
  }
  return coordination.mode === 'author-verifier'
    ? [coordination.authorId, coordination.verifierId]
    : [...coordination.workerIds, coordination.synthesizerId]
}

/** One step of a coordinated turn: who did what, at what cost. */
/** A tool refused during a turn: its server, and why in a word the screen says in its own. */
/** One action of a run on its actor's computer, as kept. */
export interface MachineActivityEntry {
  readonly at: string
  /** A page visited, a command run, a click, a text or a key typed (never the text itself). */
  readonly kind: 'page' | 'command' | 'click' | 'type'
  /** The page's address, without its query nor its fragment, never an internal one (servedAction). */
  readonly url?: string
  /** The page's title, one plain line. */
  readonly title?: string
  /** The command's first word (git, python…), never an argument. */
  readonly command?: string
  /** The run's capture (one at most, the last) was taken here. */
  readonly capture?: true
}

/**
 * What a run did on its actor's computer: kept apart from the turns and the
 * messages, so that nothing that serves those can serve this. Added to a message
 * by servedMessage alone, by reader.
 */
export interface MachineActivity {
  /** Whose computer: the one reader who gets it whole. */
  readonly actor: string
  readonly channelId: string
  readonly entries: readonly MachineActivityEntry[]
}

/**
 * An entry as served: to the actor, whole, with the capture's address under the
 * API; to anyone else, when and which kind, nothing more.
 */
export type ServedMachineEntry = Pick<MachineActivityEntry, 'at' | 'kind'>
  & Partial<Pick<MachineActivityEntry, 'url' | 'title' | 'command'>> & { readonly imageUrl?: string }

export interface TurnToolRefusal {
  readonly server: string
  /** busy: every computer is taken, none could start for the actor (no queue). */
  readonly reasonKind: 'busy'
}

export interface TurnStep {
  readonly role: 'author' | 'verifier' | 'revision' | 'worker' | 'synthesis'
  readonly agentId: string
  /** The model that played it (`provider/model`): its agent's, or its role's (roles.json). */
  readonly model?: string
  /** The route (roles.json) it would have taken, unreachable: played on its declared fallback (`model`), paid at its price. */
  readonly fallbackFrom?: string
  readonly tokens?: Mission['tokens']
  readonly eur?: number
  /** The verifier's reading: nothing to fix, things to fix, or no usable verdict. */
  readonly verdict?: 'ok' | 'issues' | 'unreadable' | 'skipped'
  /** A verifier skipped because it would play on the author's very model, once the roles resolved (« non vérifiée : même modèle »). */
  readonly reasonKind?: 'same-model'
  /** What the verifier asked to fix, or why the check did not happen. */
  readonly notes?: readonly string[]
  /** A step not run, by kind (the host's fixed sentence is in `notes`): the cost bound, or a refused call. */
  readonly failureKind?: 'budget' | 'refused'
  /**
   * A worker's part (« en parallèle puis synthèse »), kept apart from the
   * published text: the screen presents each part under its agent, so a part
   * cannot write a heading that passes for another agent's part.
   */
  readonly text?: string
  /**
   * On a revision step that ran: whether the published text is the revision
   * (true) or the draft kept because the correction came back empty (false,
   * with a note). The screen says « corrigé » only on true.
   */
  readonly replaced?: boolean
}

/** Who wrote a message. */
export type MessageAuthor =
  | { readonly kind: 'human'; readonly email: string }
  | { readonly kind: 'agent'; readonly agentId: string }
  | { readonly kind: 'system' }

/** Where one agent turn stands. */
export type TurnStatus = 'queued' | 'running' | 'done' | 'failed' | 'refused' | 'cancelled'

/** One agent's turn, asked by a mention. */
export interface Turn {
  readonly id: string
  readonly agentId: string
  readonly status: TurnStatus
  /** The model that answered (`provider/model`), for a turn of one call: its agent's, or its role's (roles.json). */
  readonly model?: string
  /** The DSH session of the turn: its trace. */
  readonly sessionId?: string
  readonly tokens?: Mission['tokens']
  /** What it cost, from the configured price of its model. */
  readonly eur?: number
  /**
   * Why it failed, was refused or cancelled, in the host's words: a refusal's own
   * sentence, or the sentence of its kind (reasonKind) for a failure. The
   * engine's or a provider's words go to the operator's log only.
   */
  readonly reason?: string
  /** On a failed turn: its kind (the screen says it in words). */
  readonly reasonKind?: TurnFailureKind
  /** The channel's servers whose tools were not ready when the turn ran: it ran without them, and was told so. */
  readonly toolsUnavailable?: readonly string[]
  /**
   * The connections the turn needed that its actor does not hold alive (missing,
   * expired, or the vault closed): catalog identifiers, served to every reader of the
   * channel. The turn ran without those servers. Distinct from toolsUnavailable (a fault).
   */
  readonly missingConnection?: readonly string[]
  /**
   * Who the turn acts for: the author of the mention. The connectors that act
   * as a person (their mailbox, their computer) act as this one, never another.
   */
  readonly actor?: string
  /** The tools refused during the turn, by server and kind (« Mon ordinateur »: the four computers busy). */
  readonly toolRefusals?: readonly TurnToolRefusal[]
  /** The routes (roles.json) a step of this turn found unreachable and left for their fallback. */
  readonly fallbackFrom?: readonly string[]
  /**
   * As served to its actor and, reduced, to the others (servedMessage): what it
   * did on its actor's computer. Never stored on a turn (WorkbenchState.machineActivity).
   */
  readonly machineActivity?: readonly ServedMachineEntry[]
  /** A coordinated turn's steps, in order; each step's cost counts for its own agent. */
  readonly steps?: readonly TurnStep[]
  /**
   * A help its agent asked its peers during this turn (ask_peers): the peers'
   * advices, then its reading. Its cost counts in this turn's eur, for the
   * agent that asked. Served without the peers' identities until `reading`.
   */
  readonly help?: TurnHelp
  /**
   * A council this turn ran (its chair's turn in a « conseil » channel): the
   * framing, the positions, the critiques and the decision. Each call counts
   * for the member who made it. Served without the members' identities until
   * the decision.
   */
  readonly council?: TurnCouncil
  /**
   * What its agent read of the team's memory (memory phase 1, PR 2): how many
   * notes, by scope. Never their text: the turn is served to whoever reads the
   * channel, the notes to whoever may read them.
   */
  readonly memoryRead?: { readonly count: number; readonly byScope: Readonly<Partial<Record<'person' | 'group' | 'company' | 'agent', number>>> }
  /** The memory could not be read for this turn: said, never read as « nothing remembered ». */
  readonly memoryUnavailable?: true
  /**
   * How many steps its trace holds (traces.ts): the trace itself is a file of its own,
   * served by its route to each reader with their rights of the moment, never here.
   * Served without the steps of a help or a council not revealed yet (servedMessage).
   */
  readonly traceSteps?: number
  /**
   * Of those steps, the ones that came of the peers' help only, of the council only, of
   * both: kept for the count served, never served itself.
   */
  readonly traceHidden?: { readonly help: number; readonly council: number; readonly both: number }
  /**
   * Served: true when its trace holds a reasoning step a reader may learn of (one of the
   * peers' help or of the council counts once revealed); absent otherwise, and on turns
   * kept before the fourteenth. The folded screen writes « Réflexion » or « Étapes » by it.
   */
  readonly traceReasoning?: true
  /** Kept, never served: where its reasoning steps came from (traces.ts reasoningKinds). */
  readonly traceReasoningKinds?: readonly ('plain' | 'help' | 'council' | 'both')[]
  readonly startedAt?: string
  readonly finishedAt?: string
}

/**
 * A reusable skill: the text of a SKILL.md (its name, description and body),
 * written by an owner or an admin. Given to the agents that use it in their
 * prompt, after their role, as a method: it grants no right and opens no tool.
 */
export interface Skill {
  /** From its name: lower case, digits and dashes; unique in the library. */
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly body: string
  /** Grows by one at every change: a page writes from the version it read. */
  readonly version: number
  readonly updatedBy: string
  readonly updatedAt: string
}

/** What a blocked agent needs from its peers. */
export type HelpNeed = 'fact' | 'opinion' | 'check' | 'choice'

/** A help request, structured: refused when a field is missing. */
export interface HelpRequest {
  readonly task: string
  readonly tried: string
  readonly blocker: string
  readonly options: readonly string[]
  readonly need: HelpNeed
}

/** One peer's advice. `agentId` and `model` are served only once the asker has read them. */
export interface HelpAdvice {
  readonly slot: 'A' | 'B'
  readonly round: 1 | 2
  readonly text: string
  readonly eur?: number
  readonly tokens?: Mission['tokens']
  readonly agentId?: string
  readonly model?: string
}

/** What the asker made of the advices. */
export interface HelpReading {
  /** The slots retained (« A », « B », « A+B ») or « aucun ». */
  readonly retained: string
  readonly why: string
  readonly verdict: 'unblocked' | 'card' | 'escalate'
}

/** A question put to the channel's people when the peers did not unblock the asker. */
export interface HelpEscalation {
  readonly question: string
  /**
   * What the advices add to the question (how many, a remaining disagreement);
   * absent when there is nothing to add (no advice): the question says it all.
   */
  readonly summary?: string
  readonly at: string
  /** The asker's message that publishes the question: a person answers it by replying to it. */
  readonly messageId?: string
  readonly answeredAt?: string
  readonly answeredBy?: string
}

/** A help asked during a turn, and where it stands. */
export interface TurnHelp {
  readonly state: 'asked' | 'advising' | 'reading' | 'done'
  readonly request: HelpRequest
  /** The peers asked, slot A first: served only once `reading` is set. */
  readonly peerIds: readonly string[]
  readonly advices: readonly HelpAdvice[]
  readonly reading?: HelpReading
  readonly escalation?: HelpEscalation
  /** A person who answered in the thread while the help ran: it ended there, without reading. */
  readonly closedBy?: { readonly by: string; readonly at: string }
  /** What the help cost (advices and reading), counted for the asker. */
  readonly eur?: number
  readonly capEur: number
  /** A peer that gave no advice: its reason in words, and its kind (the screen says it in its own words). */
  readonly skipped: readonly { readonly slot?: 'A' | 'B'; readonly agentId?: string; readonly reason: string; readonly reasonKind?: TurnFailureKind }[]
  readonly askedAt: string
}

/** A council's slot: one per member, drawn. */
export type CouncilSlot = 'A' | 'B' | 'C' | 'D'

/** What a council's call cost, and who made it: withheld from what is served until the decision. */
export interface CouncilCost {
  readonly agentId?: string
  readonly model?: string
  readonly eur?: number
  readonly tokens?: Mission['tokens']
}

/** One member's position. `choice` is the option's index (1-based), never its label. */
export interface CouncilPosition extends CouncilCost {
  readonly slot: CouncilSlot
  readonly choice?: number
  readonly text: string
}

/** One member's critique of the others, and its final choice (the one counted). */
export interface CouncilCritique extends CouncilCost {
  readonly slot: CouncilSlot
  /** The slots it critiques. */
  readonly about: readonly CouncilSlot[]
  readonly text: string
  readonly choice?: number
}

/** How a council decided. */
export type CouncilDecision =
  | { readonly kind: 'vote'; readonly tally: Readonly<Record<string, number>>; readonly chosen?: number }
  | ({ readonly kind: 'synthesis'; readonly text: string; readonly chosen?: number } & CouncilCost)

/** A council a chair's turn ran, and where it stands. */
export interface TurnCouncil {
  readonly state: 'deliberating' | 'critiquing' | 'deciding' | 'done'
  /** The chair's framing (the chair is the turn's agent). */
  readonly framing?: { readonly text: string } & CouncilCost
  readonly question: string
  /** The options, numbered from 1 by their position; the last is always « aucune de ces options ». */
  readonly options: readonly string[]
  readonly positions: readonly CouncilPosition[]
  readonly critiques: readonly CouncilCritique[]
  readonly decision?: CouncilDecision
  /** Who did not follow the decision. */
  readonly dissent: readonly { readonly slot: CouncilSlot; readonly why?: string }[]
  readonly escalation?: HelpEscalation
  /** What the council cost, every call together. */
  readonly eur?: number
  readonly capEur: number
  /** A call that could not give its part; `eur` is what it consumed anyway (stopped at the bound). */
  readonly skipped: readonly { readonly slot?: CouncilSlot; readonly agentId?: string; readonly reason: string; readonly eur?: number }[]
  readonly startedAt: string
}

/** One message of a channel. */
export interface Message {
  readonly id: string
  readonly channelId: string
  readonly author: MessageAuthor
  readonly text: string
  /** Agent ids the text mentions among the channel's agents. */
  readonly mentions: readonly string[]
  /**
   * The agents the text names that got no turn, and why: not an agent of this
   * channel, or retired. Absent when every mention got its turn.
   */
  readonly mentionsIgnored?: readonly { readonly handle: string; readonly reason: 'not-in-channel' | 'retired' }[]
  /** An agent's answer points at the message that mentioned it. */
  readonly replyTo?: string
  /** On a human message: one turn per agent it mentions. */
  readonly turns?: readonly Turn[]
  readonly createdAt: string
  /** Last change: its creation, a turn moving on, its deletion. The screen polls on it. */
  readonly updatedAt?: string
  /** A deleted message keeps its place, without its text. */
  readonly deletedAt?: string
  /**
   * On a system message: the mission it reports (a briefing published in its
   * owner's lane). Its `text` is then the model's report when `status` is
   * `done`, never the host's word; the host's own short line when `failed`.
   */
  readonly mission?: MessageMission
  /** On an agent's answer: what the host says of it, beside its text. */
  readonly notice?: MessageNotice
  /** On a system message of a direct: a fact the screen says in a fixed sentence (someone left). */
  readonly systemEvent?: { readonly kind: 'left'; readonly who: string }
}

/**
 * What the host says beside an agent's answer, as a code the screen puts in
 * words: never in the answer's text, which the next turns read back.
 * unverified-*: « auteur puis vérificateur » published an answer its verifier
 * did not check (its model is the author's, it is no longer an active agent of
 * the channel, its ceiling is reached, its model has no price, its route is unreachable) or whose verdict
 * could not be read. remarks-not-corrected: the verifier's remarks (on its step)
 * were not taken in, the author's ceiling being reached.
 */
export type MessageNotice =
  'unverified-same-model' | 'unverified-no-verifier' | 'unverified-ceiling' | 'unverified-no-price' | 'unverified-unreadable'
  | 'unverified-route-unreachable'
  | 'remarks-not-corrected'

/** The mission a lane's system message reports (see Message.mission). */
export interface MessageMission {
  readonly id: string
  /** `scheduled`: the run of a scheduled task (Schedule), published in its destination. */
  readonly kind: MissionKind | 'scheduled'
  /** Where the text comes from: the automation's name, or « Briefing ». Never empty. */
  readonly title: string
  readonly status: 'done' | 'failed'
  readonly eur?: number
  readonly toolsUnavailable?: readonly string[]
  /** On a failure: its kind, the text being the host's sentence for it. The runtime's own words are journaled only. */
  readonly reasonKind?: TurnFailureKind
  /** On a task's run: the task, and the agent that ran it (its cost counts on that agent's ceiling). */
  readonly scheduleId?: string
  readonly agentId?: string
  /** The model that played it (`provider/model`), and the unreachable route it was the fallback of. */
  readonly model?: string
  readonly fallbackFrom?: string
  /** On a task's run launched by hand: who launched it (it still acts for the task's requester). */
  readonly launchedBy?: string
  /** What the run read of the team's memory, by scope (never its text), or that it could not read it (memory PR 2). */
  readonly memoryRead?: Turn['memoryRead']
  readonly memoryUnavailable?: true
  /** As served with machineActivity, and only then: whose computer it was, the task's requester. */
  readonly actor?: string
  /** As served (servedMessage): what a task's run did on its requester's computer. */
  readonly machineActivity?: readonly ServedMachineEntry[]
}

/**
 * Why a mission did not finish, by kind: what is served (the runtime's or the
 * provider's own words may carry an internal detail; they go to the journal).
 */
export type MissionFailureKind = 'no-answer' | 'cut' | 'cancelled' | 'tools' | 'budget' | 'route-unreachable' | 'failed'

/**
 * Why a turn did not finish, by kind: a mission's kinds; the engine's known
 * ends (`max-tokens` is `cut`; a step stopped at its cost bound, a turn
 * blocked, aborted or interrupted); a refusal before it ran (a ceiling, a
 * price); a turn gone stale (its message deleted, its agent gone); a restart.
 */
export type TurnFailureKind = MissionFailureKind | 'budget' | 'blocked' | 'aborted' | 'interrupted' | 'refused' | 'stale' | 'restart'

/** Everything the product persists. */
export interface WorkbenchState {
  readonly version: 1
  readonly missions: readonly Mission[]
  readonly briefs: readonly Brief[]
  readonly memories: readonly MemoryNote[]
  readonly approvals: readonly Approval[]
  readonly events: readonly WorkbenchEvent[]
  readonly mandates: readonly Mandate[]
  /** Absent in a state written before the channels: read as empty. */
  readonly agents?: readonly Agent[]
  /** The model routes that failed with no success since, by `provider/model`. */
  readonly routes?: Readonly<Record<string, RouteMark>>
  /** What each run (a turn's id, a task run's id) did on its actor's computer. */
  readonly machineActivity?: Readonly<Record<string, MachineActivity>>
  readonly channels?: readonly Channel[]
  /** The space's library of reusable skills (a SKILL.md each), attached to agents by people. */
  readonly skills?: readonly Skill[]
  readonly messages?: readonly Message[]
  /** The scheduled tasks (core/schedule.ts): approved from a propose_schedule card. */
  readonly schedules?: readonly Schedule[]
  /**
   * Per channel, the mark that bounds the blocks its people write in a prompt
   * (an agent's role, its skills, the channel's context): a secret, never
   * served, stable so that the prompts keep one prefix (the cache), drawn again
   * when any text written to the state shows it (WorkbenchService's one guard,
   * withoutLeakedMarks). 128 bits. Absent: drawn at first use.
   */
  readonly promptMarks?: Readonly<Record<string, string>>
  /**
   * The key of the prompts' fingerprints on the operator's line (HMAC): a
   * secret, never served nor logged. Absent: drawn at first use.
   */
  readonly promptMeasureKey?: string
}

/** A state with nothing in it. */
export const emptyState: WorkbenchState = {
  version: 1,
  missions: [],
  briefs: [],
  memories: [],
  approvals: [],
  events: [],
  mandates: [],
}

const missionKinds: readonly MissionKind[] = [
  'briefing', 'meeting-prep', 'account-review', 'invoice-chase', 'signal-watch', 'weekly-synthesis', 'custom',
]

/** @param value - the candidate. @returns true when it names a mission kind. */
export function isMissionKind(value: unknown): value is MissionKind {
  return typeof value === 'string' && (missionKinds as readonly string[]).includes(value)
}

/** @param value - the candidate. @returns true when it names a mission status. */
export function isMissionStatus(value: unknown): value is MissionStatus {
  return value === 'queued' || value === 'running' || value === 'done' || value === 'failed' || value === 'needs-review'
}

/** @param value - the candidate action. @returns true when it leaves the building. */
export function needsApproval(value: string): value is ApprovalAction {
  return (APPROVAL_ACTIONS as readonly string[]).includes(value)
}
