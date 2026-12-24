/**
 * Team channels, as the workbench serves them (lot 1 contract, `contrat_A1_lot1_routes_canaux.md`).
 *
 * The page renders what the Host returns and decides nothing: who is a member, which agents a
 * channel may mention, whether a turn runs or is refused, what an agent costs. A message never
 * decides anything; a card is decided only through its button.
 */

/** An agent declared on the workbench. */
/**
 * A card's state as the core serves it. `writing` (tenth jump): a memory card approved, its note being
 * written; it settles on approved, or back to pending if the write fails.
 */
export type CardState = 'pending' | 'approved' | 'rejected' | 'writing'

/**
 * @param raw - a card's state as served. @returns the state the screen knows: absent is pending (a card
 * read from the page state); any other value is `unknown`, shown without a button and said as such.
 */
export function cardStateOf(raw: unknown): CardState | 'unknown' {
  if (raw === undefined) return 'pending'
  return raw === 'pending' || raw === 'approved' || raw === 'rejected' || raw === 'writing' ? raw : 'unknown'
}

export interface ChatAgent {
  readonly id: string
  /** Written `@handle` in a message. */
  readonly handle: string
  readonly name: string
  readonly provider: string
  readonly model: string
  readonly instructions?: string
  readonly connectors: readonly string[]
  /** The monthly ceiling, in euros. */
  readonly eurPerMonth: number
  /** Spent since the first of the month (UTC), served by `GET /agents`. */
  readonly eurThisMonth?: number
  readonly createdBy: string
  readonly createdAt: string
  /** The space's skills it reads, by slug. */
  readonly skills?: readonly string[]
  readonly retiredAt?: string
  /** The role it carries (B6), by id: read as a string only, its name from the catalogue. */
  readonly role?: unknown
  /** Its model route does not answer (served only while it lasts): read by `routeDown`. */
  readonly routeUnreachable?: unknown
}

/** Whose a note is: a person's, a channel's, the company's, an agent's. */
export type MemoryScope = 'person' | 'group' | 'company' | 'agent'

/** Which tasks to read: a channel's, an agent's, or every one the reader may read (`{}`). */
export type ScheduleQuery = { readonly channelId: string } | { readonly agentId: string } | Record<string, never>

/** A channel: a team one, or the person's own lane (`solo`). */
export interface ChatChannel {
  readonly id: string
  /** Unique identifier form. */
  readonly name: string
  readonly title: string
  /** `direct`: a conversation of two or a few people, readable by its members alone (B5). */
  readonly kind: 'team' | 'solo' | 'direct'
  /** Members' e-mails. */
  readonly members: readonly string[]
  /** Ids of the agents that may be mentioned here. */
  readonly agents: readonly string[]
  readonly connectors: readonly string[]
  readonly createdBy: string
  readonly createdAt: string
  /** « Auteur puis vérificateur » (#84), read through `coordinationOf`, never trusted as is. */
  readonly coordination?: unknown
  /** What the channel's agents read before answering (lot 3), read through `contextOf`. Members only. */
  readonly context?: unknown
  /**
   * What the reader may write on this channel (`{ context, coordination }`, contrat-contexte-get, A3),
   * read through `channelWritesOf`. Absent or malformed: no write is offered (absence is refusal).
   */
  readonly can?: unknown
  /** The agents' space only (B7): whether it is paused, read through `pausedOf`; absent, no gesture. */
  readonly paused?: unknown
}

/** Who wrote a message. */
export type ChatAuthor =
  | { readonly kind: 'human'; readonly email: string }
  | { readonly kind: 'agent'; readonly agentId: string }
  | { readonly kind: 'system' }

/** What a channel's coordination is set to: alone, or an author then a verifier. */
export type CoordinationChange =
  | { readonly mode: 'solo' }
  | { readonly mode: 'author-verifier'; readonly author: string; readonly verifier: string }
  | {
    readonly mode: 'parallel-synthesis'
    readonly workers: readonly string[]
    readonly synthesizer: string
    readonly maxEurPerTurn?: number
  }
  | {
    readonly mode: 'council'
    /** 2 to 4 agents; the first chairs (its turn calls the council). */
    readonly members: readonly string[]
    readonly decision: 'vote' | 'synthesis'
    readonly synthesizer?: string
    readonly maxEurPerTurn?: number
  }

/** One agent turn started by a mention. */
export interface ChatTurn {
  readonly id: string
  readonly agentId: string
  readonly status:
    'queued' | 'running' | 'done' | 'failed' | 'refused' | 'cancelled'
  /** The DSH session of the turn: its trace. */
  readonly sessionId?: string
  readonly tokens?: {
    readonly input: number
    readonly output: number
    readonly cacheRead?: number
    readonly cacheWrite?: number
  }
  readonly eur?: number
  /** In French: why it was refused, failed or stopped. */
  readonly reason?: string
  /** Why a failed turn ended, as the core's category (no-answer, cut, cancelled, tools, failed). */
  readonly reasonKind?: string
  readonly startedAt?: string
  readonly finishedAt?: string
  /** The steps of a coordinated turn (#84), read through `stepsOf`, never trusted as is. */
  readonly steps?: unknown
  /** The routes a step found unreachable and left for their fallback (#182): read by `routesLeft`. */
  readonly fallbackFrom?: unknown
  /** Who the turn acts for (#180): read with `machineActivity`. */
  readonly actor?: unknown
  /** What it did on its actor's computer, as served to this reader (#180): read by `actionsOf`. */
  readonly machineActivity?: unknown
  /** How many memory notes it read, by scope (#191): read by `memoryWords`. Never ids nor texts. */
  readonly memoryRead?: unknown
  /** `true`: the memory could not be read for it, and it ran without (#191): read by `memoryWords`. */
  readonly memoryUnavailable?: unknown
  /** The tools refused during it, by kind: read by `machinesWereBusy`. */
  readonly toolRefusals?: unknown
  /** The model that answered (« provider/model »), for a turn of one call (#178): read by `playedModel`. */
  readonly model?: unknown
  /** Its agent's help from its peers (`ask_peers`), read through `helpOf`, never trusted as is. */
  readonly help?: unknown
  /** The channel's servers whose tools were not ready when the turn ran (#126): it ran without them. */
  readonly toolsUnavailable?: unknown
  /** The connectors it needed and its actor had no live connection for: read by `missingOf`. */
  readonly missingConnection?: unknown
  /** A council's deliberation on this turn, read through `councilOf`, never trusted as is. */
  readonly council?: unknown
  /** How many steps of its trace were kept (traces, 23/12): absent or 0, no trace to show. Read by `traceStepsOf`. */
  readonly traceSteps?: unknown
  /** Whether the turn's trace kept a reasoning step: the line says « Réflexion » only then (A3). */
  readonly traceReasoning?: unknown
}

/** One message of a channel. */
export interface ChatMessage {
  readonly id: string
  readonly channelId: string
  readonly author: ChatAuthor
  /** Empty once deleted. */
  readonly text: string
  /** Ids of the agents mentioned. */
  readonly mentions: readonly string[]
  /** On an agent's answer, a code of the host (#178), put in words by `noticeWords`. */
  readonly notice?: unknown
  /** The agents the text names that got no turn, and why (#171): read by `ignoredMentionsOf`. */
  readonly mentionsIgnored?: unknown
  /** An agent's answer points to the message that mentioned it. */
  readonly replyTo?: string
  /** On a system message, what happened (`{ kind: 'left', who }`), put in words by the screen: never its text. */
  readonly systemEvent?: unknown
  /** On a human message: one turn per agent mentioned. */
  readonly turns?: readonly ChatTurn[]
  readonly createdAt: string
  /** Moves at the creation, at each step of a turn and at the deletion. */
  readonly updatedAt: string
  readonly deletedAt?: string
  /** In the agents' space (B7): the cards this message produced, read through `cardRefsOf`. */
  readonly cardRefs?: unknown
}

/** A card a turn asked for, decided or not, as `GET /approvals?state=all` serves it. */
export interface ChatCard {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly requestedBy: string
  readonly requestedAt: string
  readonly channelId?: string
  readonly messageId?: string
  /** `pending` until a person decides it with its button; read through `cardStateOf`, never trusted as is. */
  readonly state: CardState
  readonly decidedBy?: string
  readonly decidedAt?: string
  /** Why it was refused, kept in the log. */
  readonly reason?: string
  /** Whether the reader may decide it, as the API says for them (pending cards only). */
  readonly canDecide?: boolean
  /**
   * What the card proposes to declare, when an agent proposes an agent (`propose_agent`, lot 1b):
   * read through `proposalOf`, never trusted as is.
   */
  readonly proposal?: unknown
  /** What a propose_context card proposes (`{ text, baseVersion }`, #109), read through `contextProposalOf`. */
  readonly contextProposal?: unknown
  /** What a propose_connection card proposes (`{ connector, action }`), read through `connectionProposalOf`. */
  readonly connectionProposal?: unknown
  /** What a propose_memory card proposes to remember (tenth jump), read through `memoryProposalOf`. */
  readonly memoryProposal?: unknown
  /** What a propose_role card proposes (B6), read through `roleProposalOf`, never trusted as is. */
  readonly roleProposal?: unknown
  /** Whether this reader may validate it, and why not, as the core says. */
  readonly canApprove?: unknown
  /**
   * Where a personal card was asked (`{ channelId, messageId }`, A3 d5cdaf9bfd): served to the card's
   * person alone, while they read that message; read through `askedInOf`, never trusted as is.
   */
  readonly askedIn?: unknown
  readonly refusedBecause?: unknown
  /** The mission that asked for it, when one did (such a card belongs to no channel). */
  readonly missionId?: string
  /** The agent whose turn asked for it; `requestedBy` stays the person accountable for the turn. */
  readonly requestedByAgent?: { readonly id: string; readonly handle: string; readonly name?: string }
}

/** A page of older messages: oldest first, and whether older ones remain. */
export interface OlderMessages {
  readonly messages: readonly ChatMessage[]
  readonly more: boolean
}

/** A page of changes: every message created or changed since an instant, and the next instant. */
export interface ChatChanges {
  readonly messages: readonly ChatMessage[]
  readonly cursor: string
  /** On the first page only, when the core says it: whether older messages remain before it. */
  readonly more?: boolean
}

/**
 * A channel to create: its title is enough; the Host derives the identifier from it (lowercase,
 * accents dropped, hyphens) and takes the first free `-n` suffix. A `name` given stays the person's.
 */
export interface ChannelCreate {
  readonly title: string
  readonly name?: string
  readonly members?: readonly string[]
  readonly agents?: readonly string[]
  readonly connectors?: readonly string[]
}

/** A call the Host refused: its reason as served, and the HTTP status that tells its kind. */
export class ChatRefusal extends Error {
  /**
   * @param message - the Host's `{ error }`.
   * @param status - the HTTP status.
   * @param code - the Host's `{ code }`, when it serves one.
   */
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = 'ChatRefusal'
  }
}

/**
 * The tasks as `GET /schedules` serves them, and the space's zone served beside the list (open to every
 * member, even with no task): read through `timeZone`, unknown until checked (zoneOf).
 */
export type ScheduleListing = readonly unknown[] & { readonly timeZone?: unknown }

/** The channel routes the page uses. Each call throws with the Host's reason when refused. */
export interface ChatFace {
  /** The reader's channels, the solo lane first. */
  channels(): Promise<readonly ChatChannel[]>
  createChannel(input: ChannelCreate): Promise<ChatChannel>
  /** Open the direct of exactly these people, the reader included (`POST /directs`): the existing one, else a new one. */
  openDirect?(members: readonly string[]): Promise<ChatChannel>
  /** How many people a direct may hold (`GET /directs/limits`), read by `directLimitOf`. */
  directLimits?(): Promise<unknown>
  /** Leave a direct (`POST /channels/:id/leave`). */
  leaveChannel?(channelId: string): Promise<void>
  /** The first page of a channel, oldest first, with the cursor to read changes from. */
  messages(channelId: string): Promise<ChatChanges>
  /** Every message created or changed since `since` (inclusive), and the next cursor. */
  changes(channelId: string, since: string): Promise<ChatChanges>
  /**
   * The messages strictly before `before`, oldest first, at most `limit` (`GET …/messages?before=`):
   * the history beyond the first page. `more` says whether older ones remain. Optional: a face without it has no history.
   */
  older?(channelId: string, before: string, limit?: number): Promise<OlderMessages>
  /**
   * A turn's trace as this reader may read it now (`GET …/messages/:mid/turns/:tid/trace`), read
   * through `traceOf`, never trusted as is. Optional: a face without it shows no trace.
   */
  turnTrace?(channelId: string, messageId: string, turnId: string): Promise<unknown>
  /** Answers at once; its turns start queued. */
  post(channelId: string, text: string, replyTo?: string): Promise<ChatMessage>
  remove(channelId: string, messageId: string): Promise<ChatMessage>
  /** Every card, the decided ones included: a decided card stays in its thread with who and when. */
  cards(): Promise<readonly ChatCard[]>
  /** The declared agents, with what they spent this month. */
  agents(): Promise<readonly ChatAgent[]>
  /**
   * This month's spend of councils closed without naming their members, for the whole space
   * (`GET /agents` → `eurUnattributedThisMonth`, #119): never an agent's. Optional: the team page only.
   */
  unattributedEur?(): Promise<number | undefined>
  addAgents(
    channelId: string,
    agentIds: readonly string[],
  ): Promise<ChatChannel>
  /** Take agents out of a channel; they stop answering there. Optional: the team page only. */
  removeAgents?(channelId: string, agentIds: readonly string[]): Promise<ChatChannel>
  /** Pause the agents' space (`POST /channels/:id/pause`, owners, B7): no turn starts there until resumed. */
  pauseChannel?(channelId: string): Promise<void>
  /** Resume the agents' space (`POST /channels/:id/resume`, owners). */
  resumeChannel?(channelId: string): Promise<void>
  /** Set a channel's connectors, the whole list. Optional: the team page only. */
  setConnectors?(channelId: string, servers: readonly string[]): Promise<ChatChannel>
  /**
   * Set a channel's coordination (`POST /channels/:id/coordination`, #84): alone, or an author
   * then a verifier of another model. Optional: the team page only.
   */
  setCoordination?(channelId: string, change: CoordinationChange): Promise<ChatChannel>
  /**
   * Write the channel's context (`POST /channels/:id/context`, owners and admins): the text, and the
   * version it replaces (a change since is refused 409 `context-changed`). Optional: the team page only.
   */
  setContext?(channelId: string, change: { readonly text: string; readonly version: number }): Promise<ChatChannel>
  /** The connectors mounted on this workbench (`GET /connectors`). Optional: the team page only. */
  mounted?(): Promise<readonly MountedConnector[]>
  /** The open questions of agents after their peers' help, in the reader's channels (`GET /escalations`). */
  escalations?(): Promise<readonly OpenEscalation[]>
  /** The models offered to agents (`GET /models`, #82). Optional: the team page only. */
  models?(): Promise<readonly OfferedModel[]>
  /** Declare an agent (`POST /agents`, agents.write). Optional: the team page only. */
  createAgent?(input: AgentInput): Promise<ChatAgent>
  /** Change an agent; its handle never changes (`POST /agents/:id`). Optional: the team page only. */
  updateAgent?(id: string, patch: Partial<Omit<AgentInput, 'handle'>>): Promise<ChatAgent>
  /**
   * Attach one skill to an agent or detach it (`POST /agents/:id/skills`, #145): applied by the core
   * on the agent as it is when written, so two changes at once never undo each other.
   * Optional: the team page only.
   */
  changeSkill?(agentId: string, change: { readonly add: string } | { readonly remove: string }): Promise<ChatAgent>
  /**
   * The scheduled tasks a channel receives, or an agent runs (`GET /schedules?channelId=` or
   * `?agentId=`), as served: read row by row by the page. Optional: the team page only.
   */
  schedules?(query: ScheduleQuery): Promise<ScheduleListing>
  /** Pause, resume or delete a task (`POST /schedules/:id/pause|resume`, `DELETE /schedules/:id`). */
  pauseSchedule?(id: string): Promise<void>
  resumeSchedule?(id: string): Promise<void>
  deleteSchedule?(id: string): Promise<void>
  /** Run a task now (`POST /schedules/:id/run`, 202): its result is published in its destination. */
  runSchedule?(id: string): Promise<void>
  /**
   * The person's own computer (« Ordinateur des agents », #163): its state as served (`GET /me/machine`),
   * read row by row by the page; start and stop it; the owner's list of who has one on
   * (`GET /machines/members`, rights.write), never what another's shows. Optional: the team page only.
   */
  machine?(): Promise<unknown>
  /**
   * The notes this reader may read in a scope (`GET /memory`, tenth jump), as served: read note by
   * note by the page. Optional: the team page only.
   */
  /** Erase a note for good (`DELETE /memory/:id`, owner). */
  eraseMemory?(id: string): Promise<void>
  /**
   * Share the reader's own personal note with a channel they are a member of (`POST /memory/:id/scope`,
   * `{ scope: { kind: 'group', id } }`): it becomes the channel's note. Refusals by code (not-personal,
   * not-author, unknown-channel, not-a-member, not-found).
   */
  shareNote?(noteId: string, channelId: string): Promise<void>
  /**
   * The reader's own connections (`GET /me/connections`, personal connectors), as served: read row
   * by row by connections.tsx. Never a value. Optional: the team page only.
   */
  connections?(): Promise<unknown>
  /** Connect with a key (`POST /me/connections/:connector/key`): sent once, never read back. */
  connectKey?(connector: string, key: string): Promise<void>
  /** Take a connection away (`DELETE /me/connections/:connector`). */
  disconnect?(connector: string): Promise<void>
  /** Who has connected which connector (`GET /connections`, deciders): never an account nor a value. */
  teamConnections?(): Promise<unknown>
  /** The space's domains and who has which (tenth jump, owner), as served: read by domains.tsx. */
  domains?(): Promise<unknown>
  addDomain?(id: string): Promise<void>
  domainImpact?(id: string): Promise<unknown>
  removeDomain?(id: string): Promise<void>
  memberDomains?(): Promise<unknown>
  setMemberDomains?(subject: string, change: { readonly domains: readonly string[]; readonly version: number }): Promise<void>
  /** The tenant's roles (`GET /roles`, B6), as served: read by roles.tsx. Optional: absent, no tile. */
  roles?(): Promise<unknown>
  /** The starting templates the core offers (`GET /roles/templates`); may be empty. */
  roleTemplates?(): Promise<unknown>
  /** Ask the core to put a `propose_role` card from a template in the reader's lane (creates nothing). */
  proposeRoleTemplate?(templateId: string): Promise<void>
  memory?(query: {
    /** Absent: every note the reader may read (the core's GET /memory without a scope). */
    readonly scope?: MemoryScope
    readonly channelId?: string
    readonly agentId?: string
    readonly q?: string
  }): Promise<unknown>
  startMachine?(): Promise<unknown>
  stopMachine?(): Promise<unknown>
  machineMembers?(): Promise<unknown>
  /** The space's skills (`GET /skills`). Optional: the team page only. */
  skills?(): Promise<readonly ChatSkill[]>
  /** Add a skill from a pasted SKILL.md (owners and admins). */
  createSkill?(markdown: string): Promise<SkillWritten>
  /** Change a skill; `version` is the one read (409 `skill-changed` otherwise). */
  updateSkill?(slug: string, change: { readonly markdown: string; readonly version: number }): Promise<SkillWritten>
  /** Remove a skill (owners and admins). */
  deleteSkill?(slug: string): Promise<void>
}

/** What declares an agent: the API's fields, its handle written once. */
export interface AgentInput {
  readonly handle: string
  readonly name: string
  readonly provider: string
  readonly model: string
  /** What it is for, in a sentence: its standing instructions. */
  readonly instructions?: string
  readonly connectors?: readonly string[]
  /** The monthly ceiling, in euros (5 by default on the server). */
  readonly eurPerMonth?: number
  /** The space's skills the agent reads, by slug: three at most. */
  readonly skills?: readonly string[]
  /** The role it would carry (B6), by id in the tenant's catalogue. */
  readonly role?: string
}

/** A reusable skill of the space (`GET /skills`): read by every member, written by owners and admins. */
export interface ChatSkill {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly body: string
  readonly version: number
  readonly updatedBy?: string
  readonly updatedAt?: string
}

/** A skill written: the skill, and the SKILL.md fields that have no effect here. */
export interface SkillWritten {
  readonly skill: ChatSkill
  readonly ignoredFields: readonly string[]
}

/** An agent's open question after its peers' help, as `GET /escalations` serves it. */
export interface OpenEscalation {
  readonly channelId: string
  readonly turnId: string
  /** The message whose turn asked. */
  readonly messageId: string
  /** The message that publishes the question: a reply to it answers. */
  readonly questionMessageId: string
  readonly question: string
  readonly summary?: string
  /**
   * After a help with no advice: who could not answer, in words (« @qwen n'a pas pu répondre »), shown
   * instead of a summary that only restates the question.
   */
  readonly unanswered?: readonly string[]
  readonly at?: string
  /** Asked after a mutual help or by a council (#119). */
  readonly kind?: 'help' | 'council'
}

/** A model the core offers to agents: one line of `GET /models`. */
export interface OfferedModel {
  readonly provider: string
  readonly model: string
}

/** A connector as the workbench reports it: an MCP server, and whether it is switched on. */
export interface MountedConnector {
  readonly module: string
  readonly server: string
  readonly enabled: boolean
}
