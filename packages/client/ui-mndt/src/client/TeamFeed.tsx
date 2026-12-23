/**
 * A channel's feed as mndt-web draws it (`ChannelFeed`, `MessageItem`, `TurnLine`,
 * `ApprovalDecision`): a day separator, one row per message with its author's icon, name and time,
 * the turns a mention started, and the cards they asked for, decided only by their buttons.
 *
 * What differs from mndt-web is said, not hidden: a turn shows on the message that started it (the
 * core keeps it there), and a decision is approve or refuse with its reason, which is what the core
 * accepts; there is no « changes requested » to show.
 */
import { domainsMasked, MemoryProposalSheet, MemoryScopeSheet, memoryProposalOf, memoryRefusedWords, memoryScopeProposalOf, memoryWhereOf, noteTextIn } from './memory.tsx'
import type { MemoryNote } from './memory.tsx'
import { MachineActivity, machinesWereBusy, scheduledRunOf } from './machineActivity.tsx'
import { fallbackWords, memoryWords, noticeWords, playedModel, routesLeft } from './notice.ts'
import type { Noticed } from './notice.ts'
import { Fragment, useContext, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { cardStateOf } from './chat.ts'
import type { ChatAgent, ChatChannel, ChatMessage, ChatTurn, MountedConnector, OfferedModel, OpenEscalation } from './chat.ts'
import { ADMIN_CEILING_EUR, AgentSheetView, proposalOf } from './TeamAgentForm.tsx'
import type { ChatTranslate } from './chatLocales.ts'
import type { DecideOptions } from './face.ts'
import type { ThreadCard } from './ChannelView.tsx'
import { clock, dayLong, euros, pageLanguage, when } from './format.ts'
import { ContextFrame, contextOf, contextProposalOf } from './channelContext.tsx'
import { HelpThread, helpOf } from './help.tsx'
import { PendingQuestion } from './pendingQuestion.tsx'
import { CouncilThread, councilOf } from './council.tsx'
import { coordinatedTurn, turnSteps } from './coordination.tsx'
import { Icon } from './Icons.tsx'
import { RoleProposalSheet, roleProposalBlock, roleProposalOf, roleProposalTitle } from './roles.tsx'
import type { Role } from './roles.tsx'
import { renderBrief } from './markdown.tsx'
import { endWordOf, turnEndWords } from './turnReason.ts'
import { ScheduleSheet, scheduleProposalOf } from './schedule.tsx'
import { shownName } from './names.ts'
import { ConnectionsContext, MissingConnection, connectableHere, connectionCardIsYours, connectionLabel, disconnectableHere } from './connections.tsx'
import { traceStepsOf } from './turnTrace.tsx'

// Re-exported for the screens that already read it here; it lives in names.ts (no import cycle).
export { shownName }

/** How long the same author's next message joins the previous one without its own header. */
const GROUP_MS = 5 * 60 * 1000


/**
 * Who left a direct, on the system message that says so (`systemEvent: { kind: 'left', who }`).
 * @param m - a message. @returns the address, or undefined for any other message.
 */
export function leftOf(m: ChatMessage): string | undefined {
  if (m.author.kind !== 'system') return undefined
  const raw: unknown = m.systemEvent
  if (typeof raw !== 'object' || raw === null) return undefined
  const { kind, who } = raw as { readonly kind?: unknown; readonly who?: unknown }
  return kind === 'left' && typeof who === 'string' && who.trim() !== '' ? who.trim() : undefined
}

/** @param m - a message. @returns who wrote it, as a stable key (to group messages). */
function authorKey(m: ChatMessage): string {
  // A mission's report never joins the row above: its origin label must show on each one.
  if (m.author.kind === 'system' && 'mission' in m) return `m:${m.id}`
  return m.author.kind === 'human' ? `h:${m.author.email}` : m.author.kind === 'agent' ? `a:${m.author.agentId}` : 's'
}

/**
 * @param previous - the message before, if any. @param m - this message.
 * @returns whether it opens a new day, and whether it shows its own header.
 */
export function placeOf(previous: ChatMessage | undefined, m: ChatMessage): { readonly newDay: boolean; readonly header: boolean } {
  if (previous === undefined) return { newDay: true, header: true }
  const newDay = dayLong(previous.createdAt) !== dayLong(m.createdAt)
  const close = Date.parse(m.createdAt) - Date.parse(previous.createdAt) < GROUP_MS
  return { newDay, header: newDay || authorKey(previous) !== authorKey(m) || !close }
}

/** @param props - the day to say. @returns the separator mndt-web draws between days. */
export function DaySeparator(props: { readonly at: string }): ReactNode {
  return (
    <div className="mw-day" role="separator">
      <span className="mw-day-line" />
      <span>{dayLong(props.at)}</span>
      <span className="mw-day-line" />
    </div>
  )
}

/**
 * Where a page follows its turns (the advanced page): the session's trace, opened where this
 * workstation can show it, or else its id to look up. The team page asks for none.
 */
export interface TurnTrace {
  readonly open?: ((sessionId: string) => void) | undefined
  /**
   * The core serves the new trace (`turnTrace`): a turn with recorded steps shows it alone, and the
   * older link is kept for a turn kept before the steps were recorded. Never both, never none.
   */
  readonly served?: boolean | undefined
}

/** @param turn - a turn. @returns whether its trace steps were recorded: read as the trace line reads them. */
function stepsRecorded(turn: ChatTurn): boolean {
  return traceStepsOf(turn) > 0
}

/** A turn's trace, when the page follows its turns and the turn has a session. */
function TraceOf(props: { readonly turn: ChatTurn; readonly trace?: TurnTrace | undefined; readonly t: ChatTranslate }): ReactNode {
  const { turn, trace, t } = props
  const id = typeof turn.sessionId === 'string' && turn.sessionId !== '' ? turn.sessionId : undefined
  if (trace === undefined || id === undefined) return undefined
  // Its steps recorded and the new trace served: the new block is its one way in.
  if (trace.served === true && stepsRecorded(turn)) return undefined
  return trace.open === undefined ? (
    <code className="mw-turn-trace" data-testid="turn-trace">{t('traceId', { id })}</code>
  ) : (
    <button type="button" className="mw-text-button" data-testid="turn-trace" onClick={() => { trace.open?.(id) }}>{t('trace')}</button>
  )
}

/**
 * One turn's line: under the message that started it, or under its answer when its trace is shown there
 * (then without its folded steps: the trace is the one detail).
 */
export function WebTurn(props: {
  readonly turn: ChatTurn
  readonly agent: ChatAgent | undefined
  readonly agents: ReadonlyMap<string, ChatAgent>
  readonly noticed?: Noticed | undefined
  readonly trace?: TurnTrace | undefined
  readonly withSteps?: boolean | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { turn, agent, t } = props
  const traced = <TraceOf turn={turn} trace={props.trace} t={t} />
  if (turn.status === 'queued' || turn.status === 'running') {
    return (
      <p className="mw-turn-live" role="status" data-testid="chat-turn" data-status={turn.status}>
        <span className="mw-dots" aria-hidden="true"><span /><span /><span /></span>
        {turn.status === 'queued' ? t('webTurnQueued') : t('webTurnRunning')}
      </p>
    )
  }
  if (turn.status !== 'done') {
    const word = turn.status === 'failed' ? 'webTurnFailed' : turn.status === 'refused' ? 'webTurnRefused' : 'webTurnCancelled'
    // Read once; an empty or blank cause is no cause: the line ends on its word, never on « : ».
    const why = turnEndWords(turn, t)?.trim()
    const line = (
      <p className="mw-turn-failed" data-testid="chat-turn" data-status={turn.status}>
        <Icon name="AlertTriangle" size={14} />
        <span>
          {t(word)}
          {why === undefined || why === '' ? undefined : (
            <>{' : '}<span data-testid="chat-turn-reason">{why}</span></>
          )}
          {turn.eur === undefined ? '' : ` · ${euros(turn.eur)}`}
        </span>
        {traced}
      </p>
    )
    // A stopped coordinated turn keeps its steps, its cost and its parts (#85).
    const steps = turnSteps(turn, props.agents, t)
    return steps === undefined ? line : <div className="mw-turn-coord">{line}{steps}</div>
  }
  // A coordinated turn (#84) says who wrote and who checked; unreadable steps fall back to the plain line.
  const coordinated = coordinatedTurn(turn, props.agents, t, props.noticed, props.withSteps !== false)
  if (coordinated !== undefined) return props.trace === undefined ? coordinated : <div className="mw-turn-coord">{coordinated}{traced}</div>
  const seconds = turn.startedAt === undefined || turn.finishedAt === undefined
    ? undefined
    : (Date.parse(turn.finishedAt) - Date.parse(turn.startedAt)) / 1000
  const tokens = turn.tokens === undefined ? undefined : turn.tokens.input + turn.tokens.output
  // Who answered and what it cost, on the line; the duration, tokens and model on hover only.
  const parts = [
    `@${agent?.handle ?? turn.agentId}`,
    turn.eur === undefined ? undefined : euros(turn.eur),
  ].filter((part): part is string => part !== undefined)
  const detail = [
    seconds === undefined || Number.isNaN(seconds) ? undefined : t('webSeconds', { n: seconds.toLocaleString(pageLanguage() ?? 'fr', { maximumFractionDigits: 1 }) }),
    tokens === undefined ? undefined : t('webTokens', { n: tokens.toLocaleString(pageLanguage() ?? 'fr') }),
    // The model that answered, as served; an older turn, its agent's.
    playedModel(turn.model)?.model ?? agent?.model,
  ].filter((part): part is string => part !== undefined).join(' · ')
  return (
    <p className="mw-turn" data-testid="chat-turn" data-status="done">
      <span className="mw-chip mw-chip-strong">{t('webTurn')}</span>
      <span data-testid="chat-turn-cost" title={detail === '' ? undefined : detail}>{parts.join(' · ')}</span>
      {traced}
    </p>
  )
}

/**
 * The servers a turn ran without (#126): said under its line, in orange, so a reader knows the
 * answer did not consult them. Read defensively: server names only, nothing shown otherwise.
 */
function ToolsUnavailable(props: { readonly turn: ChatTurn; readonly t: ChatTranslate }): ReactNode {
  const raw: unknown = props.turn.toolsUnavailable
  const servers = Array.isArray(raw)
    ? raw.filter((s): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(s))
    : []
  if (servers.length === 0) return undefined
  return (
    <p className="mw-turn-unchecked" role="note" data-testid="tools-unavailable">
      {props.t('toolsUnavailable', { servers: servers.join(', ') })}
    </p>
  )
}

/**
 * @param card - a card as served.
 * @returns the handle of the agent whose turn asked for it, only when the API served a non-empty
 * text: `null`, `{}`, an empty or non-text handle all fall back to the person's line.
 */
export function agentHandleOf(card: ThreadCard): string | undefined {
  const agent: unknown = card.requestedByAgent
  if (typeof agent !== 'object' || agent === null) return undefined
  const handle = (agent as { handle?: unknown }).handle
  return typeof handle === 'string' && handle !== '' ? handle : undefined
}

/** The verdict of a card, coloured as mndt-web colours it. */
function StatusBadge(props: { readonly state: unknown; readonly t: ChatTranslate }): ReactNode {
  const state = cardStateOf(props.state)
  const [icon, word] = state === 'approved' ? ['CheckCircle2', 'webApproved'] as const
    : state === 'rejected' ? ['XCircle', 'webRejected'] as const
      : state === 'writing' ? ['Clock', 'webWriting'] as const
        : state === 'unknown' ? ['AlertTriangle', 'webStateUnknown'] as const : ['UserRound', 'webPending'] as const
  return (
    <span className="mw-status" data-state={state}>
      <Icon name={icon} size={14} />
      {props.t(word)}
    </span>
  )
}

/**
 * A card a turn asked for. Pending, it is decided by its buttons: approve, or refuse with a reason,
 * which the core requires too (a refusal without one is refused). Decided, it says who and when.
 */
export interface WebCardProps {
  /** The reader's address (undefined while unknown): a proposed connection is acted on by its requester alone. */
  readonly you: string | undefined
  readonly card: ThreadCard
  readonly canDecide: boolean
  readonly onDecide: (id: string, decision: 'approved' | 'rejected', reason?: string, options?: DecideOptions) => Promise<string | undefined>
  readonly names?: Readonly<Record<string, string>> | undefined
  /** The connectors mounted, to say which ones a proposed agent would carry but cannot use. */
  readonly mounted?: readonly MountedConnector[] | undefined
  /** Whether the reader owns the team: only the owner validates a proposed ceiling above 5 EUR. */
  readonly isOwner?: boolean | undefined
  /** The models the core offers (`GET /models`); undefined while unknown. */
  readonly offered?: readonly OfferedModel[] | undefined
  /** The tenant's roles (B6), to show a proposed role's gap and name an agent's role; undefined while unknown. */
  readonly roles?: readonly Role[] | undefined
  /** The card's channel as the reader sees it, for a proposed context: its context now. */
  readonly channel?: ChatChannel | undefined
  /** The card was asked for after the agent read its peers' help. */
  readonly fromHelp?: boolean | undefined
  /** The space's agents, to name the one a proposed task would run on. */
  readonly agents?: ReadonlyMap<string, ChatAgent> | undefined
  /**
   * Drawn in a channel's thread (ChannelThread says so): a proposed role is never validated there,
   * « Refuser » only; it is read and validated in « À traiter », its gap shown (C on integ, 11/12).
   */
  readonly inThread?: boolean | undefined
  /** Every note the reader may read (`GET /memory`, no scope): a proposed move shows its note's text. */
  readonly readNotes?: (() => Promise<unknown>) | undefined
  readonly t: ChatTranslate
}

/**
 * Whether a card belongs in the reader's « À traiter »: pending, and theirs to decide as the API says
 * (`canDecide`, else whoever administers). A proposed connection is a person's account, never a
 * decision of the space: only its requester has it to do, whatever their role.
 * @param card - a card. @param you - the reader. @param canAdmin - whether they administer.
 */
export function awaitsReader(card: ThreadCard, you: string | undefined, canAdmin: boolean): boolean {
  if (card.state !== undefined && card.state !== 'pending') return false
  if (card.kind === 'propose_connection') return connectionCardIsYours(card, you)
  return card.canDecide ?? canAdmin
}

/**
 * A card a turn asked for: a proposed connection has its own gestures (the person's account, never
 * a decision of the space); every other card is decided by its buttons.
 */
export function WebCard(props: WebCardProps): ReactNode {
  const state = cardStateOf(props.card.state)
  const [open, setOpen] = useState(false)
  const whole = props.card.kind === 'propose_connection' ? <ConnectionCard {...props} /> : <DecisionCard {...props} />
  // In the thread, a decided card is one line at its place, opened on a click: the thread stays a
  // conversation. Waiting, it stays whole; elsewhere (À traiter, Mémoire) it is always whole.
  if (props.inThread !== true || (state !== 'approved' && state !== 'rejected')) return whole
  return (
    <div className="mw-card-folded" data-testid="card-decided" data-card-id={props.card.id} data-state={state}>
      <button
        type="button"
        className="mw-card-line"
        aria-expanded={open}
        data-testid="card-decided-line"
        onClick={() => { setOpen(!open) }}
      >
        <Icon name={state === 'approved' ? 'CheckCircle2' : 'XCircle'} size={14} />
        <span>{decidedLineOf(props.card, state, props)}</span>
      </button>
      {open ? whole : undefined}
    </div>
  )
}

/**
 * The one line of a decided card: who decided, when, and what (its note's text, or its fixed title).
 * @returns « Validée par duke · 22 déc. 2026, 10:20 — Stéphane relit les factures le vendredi. »
 */
export function decidedLineOf(card: ThreadCard, state: 'approved' | 'rejected', props: Pick<WebCardProps, 'names' | 'roles' | 't'>): string {
  const { t } = props
  const by = card.decidedBy === undefined || card.decidedBy === '' ? undefined : shownName(card.decidedBy, props.names)
  const date = when(card.decidedAt ?? '')
  // A connection card is settled by the gesture itself: « Fait », as its whole card says.
  if (card.kind === 'propose_connection' && state === 'approved') {
    const done = t('proposeConnectionDone', { date })
    const headline = cardHeadlineOf(card, props).trim()
    return headline === '' ? done : `${done} — ${headline}`
  }
  const who = by === undefined
    ? t(state === 'approved' ? 'cardLineApproved' : 'cardLineRejected', { date })
    : t(state === 'approved' ? 'cardLineApprovedBy' : 'cardLineRejectedBy', { name: by, date })
  const headline = cardHeadlineOf(card, props).trim()
  // An empty title: the decision alone, never a dangling dash.
  return headline === '' ? who : `${who} — ${headline}`
}

/** What a card is about, short: a note's own text, else the card's fixed title. */
function cardHeadlineOf(card: ThreadCard, props: Pick<WebCardProps, 'roles' | 't'>): string {
  const { t } = props
  const memory = memoryProposalOf(card)
  if (memory !== undefined) return memory.text.length > 140 ? `${memory.text.slice(0, 139).trimEnd()}…` : memory.text
  if (card.kind === 'propose_agent') {
    const proposal = proposalOf(card.proposal)
    return proposal === undefined ? t('proposeAgentTitle', { name: '' }).trim() : t('proposeAgentTitle', { name: proposal.name })
  }
  if (card.kind === 'propose_role') return roleProposalTitle(roleProposalOf(card.roleProposal), props.roles, t)
  if (card.kind === 'propose_schedule') return t('proposeScheduleTitle')
  if (card.kind === 'propose_memory_scope') return t('proposeMemoryScopeTitle')
  if (card.kind === 'propose_connection') return t('proposeConnectionTitle')
  return card.title
}

/**
 * A proposed connection (B2): its requester alone acts on it. « Connecter » leads to Réglages →
 * Mes connecteurs, the key field open (a key is never typed in the thread); « Déconnecter » is
 * confirmed on the card; « Pas maintenant » sets it aside, without a reason to give. The core marks
 * it done once it sees the connection change: the card never says done on a click.
 */
function ConnectionCard(props: WebCardProps): ReactNode {
  const { card, t } = props
  const reach = useContext(ConnectionsContext)
  const state = cardStateOf(card.state)
  const proposal = connectionProposalOf(card)
  const label = proposal === undefined ? undefined : connectionLabel(reach, proposal.connector)
  const yours = connectionCardIsYours(card, props.you)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const handle = agentHandleOf(card)
  const askedBy = handle === undefined
    ? t('webAskedBy', { name: shownName(card.requestedBy, props.names) })
    : t('webAskedByAgent', { agent: `@${handle}`, name: shownName(card.requestedBy, props.names) })
  const act = async (gesture: () => Promise<string | undefined>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(await gesture())
    setBusy(false)
  }
  const connectable = proposal?.action === 'connect' ? connectableHere(reach, proposal.connector) : undefined
  const disconnectable = proposal?.action === 'disconnect' ? disconnectableHere(reach, proposal.connector) : undefined
  return (
    <article className="mw-card-box" data-testid="chat-card" data-card-id={props.card.id} data-state={state} data-kind="propose_connection">
      <div className="mw-card-head">
        <p className="mw-card-title">
          {proposal === undefined || label === undefined ? t('proposeConnectionTitle')
            : t(proposal.action === 'connect' ? 'proposeConnectTitle' : 'proposeDisconnectTitle', { label })}
        </p>
        <StatusBadge state={card.state} t={t} />
      </div>
      <p className="mw-card-meta">{askedBy} · {when(card.requestedAt)}</p>
      {proposal === undefined ? <p className="mw-decide-error" data-testid="connection-unreadable">{t('proposeConnectionUnreadable')}</p> : undefined}
      {state === 'approved' || state === 'rejected' ? (
        <p className="mw-decided" data-testid="chat-card-decision">
          {t(state === 'approved' ? 'proposeConnectionDone' : 'proposeConnectionDeclined', { date: when(card.decidedAt ?? '') })}
        </p>
      ) : state !== 'pending' ? (
        <p className="mw-cannot" data-testid="card-state-unknown">{t('cardStateUnknown')}</p>
      ) : !yours || reach === undefined ? (
        <p className="mw-cannot" data-testid="card-raised">{t('webCannotDecide')}</p>
      ) : (
        <div className="mw-decide">
          {proposal?.action === 'connect' ? (
            <p className="mw-ctx-muted">{connectable === undefined ? t('proposeConnectNotHere') : t('proposeConnectionHint')}</p>
          ) : undefined}
          {proposal?.action === 'disconnect' && disconnectable === undefined ? <p className="mw-ctx-muted">{t('proposeConnectNotHere')}</p> : undefined}
          {confirming && proposal !== undefined && label !== undefined ? (
            <div className="mw-decide-buttons" data-testid="connection-card-leave">
              <p className="mw-ctx-small">{t('myConnConfirmDisconnect', { label })}</p>
              <button type="button" className="mw-primary" disabled={busy || reach.disconnect === undefined} onClick={() => { const leave = reach.disconnect; if (leave !== undefined) void act(() => leave(proposal.connector)).then(() => { setConfirming(false) }) }}>
                {t('myConnDisconnect')}
              </button>
              <button type="button" className="mw-secondary" disabled={busy} onClick={() => { setConfirming(false) }}>{t('cancel')}</button>
            </div>
          ) : (
            <div className="mw-decide-buttons">
              {connectable === undefined || proposal === undefined ? undefined : (
                <button type="button" className="mw-primary" disabled={busy} onClick={() => { reach.open(proposal.connector) }}>{t('myConnConnect')}</button>
              )}
              {disconnectable === undefined ? undefined : (
                <button type="button" className="mw-primary" disabled={busy} onClick={() => { setConfirming(true) }}>{t('myConnDisconnect')}</button>
              )}
              <button type="button" className="mw-secondary" disabled={busy} onClick={() => { void act(() => props.onDecide(card.id, 'rejected')) }}>
                {t('proposeConnectionNotNow')}
              </button>
            </div>
          )}
          {error === undefined ? undefined : <p role="alert" className="mw-decide-error">{error}</p>}
        </div>
      )}
    </article>
  )
}

/**
 * What a propose_connection card proposes, read field by field.
 * @param card - a card. @returns the connector and the action, or undefined when unreadable.
 */
export function connectionProposalOf(card: ThreadCard): { readonly connector: string; readonly action: 'connect' | 'disconnect' } | undefined {
  if (card.kind !== 'propose_connection') return undefined
  const raw: unknown = card.connectionProposal
  if (typeof raw !== 'object' || raw === null) return undefined
  const { connector, action } = raw as { readonly connector?: unknown; readonly action?: unknown }
  if (typeof connector !== 'string' || connector.trim() === '') return undefined
  return action === 'connect' || action === 'disconnect' ? { connector: connector.trim(), action } : undefined
}

/** Any card but a proposed connection: decided by its buttons. */
function DecisionCard(props: WebCardProps): ReactNode {
  const { card, t } = props
  const state = cardStateOf(card.state)
  const proposal = card.kind === 'propose_agent' ? proposalOf(card.proposal) : undefined
  // The core accepts a proposed ceiling above 5 EUR only from the owner: an admin is told before
  // clicking, and only « Refuser » stays offered to them.
  const ownerOnly = proposal !== undefined && (proposal.eurPerMonth ?? 0) > ADMIN_CEILING_EUR && props.isOwner !== true
  // A proposal the page cannot read is never validated blind: only « Refuser » is offered, and why.
  const unreadable = card.kind === 'propose_agent' && proposal === undefined
  // What the proposal needs and the workbench no longer has: the core would refuse it, so only
  // « Refuser » is offered, and why. Unknown lists block nothing; the core still checks.
  const modelGone = proposal !== undefined && props.offered !== undefined
    && !props.offered.some(m => m.provider === proposal.provider && m.model === proposal.model)
  const unmountedNow = proposal === undefined || props.mounted === undefined ? []
    : (proposal.connectors ?? []).filter(server => !props.mounted?.some(m => m.server === server && m.enabled))
  // A proposed channel context (lot 3): the whole text, and what it replaces. Unreadable, or the
  // context changed since it was proposed (a known channel only): « Refuser » only, and why.
  const contextProposal = card.kind === 'propose_context' ? contextProposalOf(card.contextProposal) : undefined
  const contextUnreadable = card.kind === 'propose_context' && contextProposal === undefined
  const contextNow = props.channel === undefined ? undefined : contextOf(props.channel)
  const contextStale = contextProposal !== undefined && props.channel !== undefined
    && contextProposal.baseVersion !== (contextNow?.version ?? 0)
  // A proposed task (on A1's names): the whole proposal, read field by field; unreadable, « Refuser » only.
  const schedule = scheduleProposalOf(card)
  const scheduleUnreadable = card.kind === 'propose_schedule' && schedule === undefined
  // A fact to remember (tenth jump): the whole proposal; unreadable, « Refuser » only.
  const memory = memoryProposalOf(card)
  const memoryUnreadable = card.kind === 'propose_memory' && memory === undefined
  // A note to move (tenth jump): where it goes; unreadable, « Refuser » only.
  const move = memoryScopeProposalOf(card)
  const moveUnreadable = card.kind === 'propose_memory_scope' && move === undefined
  // The note a move is about, read as the reader may read it: its text, or why it is not shown.
  const moveNote = move?.noteId
  const { readNotes } = props
  const [moved, setMoved] = useState<{ readonly text: string | undefined } | undefined>(undefined)
  useEffect(() => {
    if (moveNote === undefined || readNotes === undefined) return undefined
    let live = true
    setMoved(undefined)
    readNotes().then(
      (raw) => {
        if (!live) return
        // Not among the notes this reader may read (an admin closing an abandoned card): nothing said.
        const read = noteTextIn(raw, moveNote)
        setMoved(read.text === undefined && read.listed ? undefined : { text: read.text })
      },
      () => { if (live) setMoved({ text: undefined }) },
    )
    return () => { live = false }
  }, [moveNote, readNotes])
  const memoryRefused = memory !== undefined ? memoryRefusedWords(card, memory.audience, t, props.isOwner)
    : move !== undefined ? memoryRefusedWords(card, move.audience, t, props.isOwner) : undefined
  const masked = domainsMasked(card, props.isOwner)
  const memoryWhere = (scope: MemoryNote['scope']): string => memoryWhereOf(scope, props, t)
  // A proposed role (B6): the whole role, and its gap with the version in force; unreadable, unknown
  // or changed since, « Refuser » only, and why. A proposed agent's role must be in the catalogue.
  const roleProposal = card.kind === 'propose_role' ? roleProposalOf(card.roleProposal) : undefined
  const roleBlocked = card.kind === 'propose_role' && roleProposalBlock(roleProposal, props.roles) !== undefined
  const agentRole = proposal?.role === undefined ? undefined : props.roles?.find(r => r.id === proposal.role)
  const agentRoleUnknown = proposal?.role !== undefined && agentRole === undefined
  const roleElsewhere = card.kind === 'propose_role' && props.inThread === true
  const refuseOnly = roleElsewhere || roleBlocked || agentRoleUnknown || unreadable || modelGone || unmountedNow.length > 0
    || contextUnreadable || contextStale || scheduleUnreadable || memoryUnreadable || moveUnreadable
  // The turn's agent asked, on behalf of the person who mentioned it and holds the rights; a field
  // the screen cannot read falls back to the person's line.
  const handle = agentHandleOf(card)
  const askedBy = handle === undefined
    ? t('webAskedBy', { name: shownName(card.requestedBy, props.names) })
    : t('webAskedByAgent', { agent: `@${handle}`, name: shownName(card.requestedBy, props.names) })
  const [reason, setReason] = useState('')
  const [missing, setMissing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const decide = async (decision: 'approved' | 'rejected'): Promise<void> => {
    if (decision === 'rejected' && reason.trim() === '') {
      setMissing(true)
      return
    }
    setMissing(false)
    setBusy(true)
    // The sheet above is the whole proposal: only then does the page say it shows it.
    const why = decision === 'rejected' ? reason.trim() : undefined
    const plain = proposal === undefined && contextProposal === undefined && schedule === undefined && memory === undefined
      && move === undefined && roleProposal === undefined
    setError(await (plain
      ? props.onDecide(card.id, decision, why)
      : props.onDecide(card.id, decision, why, { showsProposal: true })))
    setBusy(false)
  }
  return (
    <article className="mw-card-box" data-testid="chat-card" data-card-id={props.card.id} data-state={state}>
      <div className="mw-card-head">
        <p className="mw-card-title">
          {card.kind === 'propose_role' ? roleProposalTitle(roleProposal, props.roles, t)
            : proposal !== undefined ? t('proposeAgentTitle', { name: proposal.name })
            // The task's title is the model's: a fixed heading here, its title inside the sheet.
              : card.kind === 'propose_schedule' ? t('proposeScheduleTitle')
                : card.kind === 'propose_memory' ? t('proposeMemoryTitle')
                  : card.kind === 'propose_memory_scope' ? t('proposeMemoryScopeTitle') : card.title}
        </p>
        <StatusBadge state={card.state} t={t} />
      </div>
      <p className="mw-card-meta">
        {askedBy} · {when(card.requestedAt)}
        {props.fromHelp === true ? <span className="mw-chip mw-help-chip" data-testid="card-from-help">{t('helpFromHelp')}</span> : undefined}
      </p>
      {/* An agent proposes an agent: the whole sheet, read-only, so one click validates what was read. */}
      {proposal === undefined ? undefined : (
        <AgentSheetView proposal={proposal} mounted={props.mounted ?? []} roleName={agentRole?.name} t={t} />
      )}
      {agentRoleUnknown ? <p className="mw-decide-error" data-testid="proposal-role-unknown">{t('agentRoleUnknown')}</p> : undefined}
      {card.kind === 'propose_role' ? (
        <RoleProposalSheet
          proposal={roleProposal}
          roles={props.roles}
          proposedBy={handle === undefined
            ? t('roleProposedPendingPerson', { name: shownName(card.requestedBy, props.names) })
            : t('roleProposedPending', { handle })}
          nameOf={subject => shownName(subject, props.names)}
          t={t}
        />
      ) : undefined}
      {schedule === undefined ? undefined : (
        <ScheduleSheet
          proposal={schedule}
          agentHandle={props.agents?.get(schedule.agentId)?.handle}
          where={schedule.destination.kind === 'lane'
            ? t('scheduleLaneOf', { name: shownName(schedule.destination.member, props.names) })
            : props.channel !== undefined && props.channel.id === schedule.destination.channelId
              ? `# ${props.channel.title || props.channel.name}` : t('scheduleUnreadChannel')}
          t={t}
        />
      )}
      {memory === undefined ? undefined : <MemoryProposalSheet proposal={memory} where={memoryWhere(memory.scope)} masked={masked} t={t} />}
      {move === undefined ? undefined : (
        <MemoryScopeSheet proposal={move} where={memoryWhere(move.scope)} masked={masked} note={moved} t={t} />
      )}
      {memoryUnreadable || moveUnreadable
        ? <p className="mw-decide-error" data-testid="memory-unreadable">{t('proposeMemoryUnreadable')}</p> : undefined}
      {scheduleUnreadable ? <p className="mw-decide-error" data-testid="schedule-unreadable">{t('proposeScheduleUnreadable')}</p> : undefined}
      {contextProposal === undefined ? undefined : (
        <div className="mw-context" data-testid="context-proposal">
          {contextProposal.text === '' ? <p className="mw-ctx-muted" data-testid="context-proposed">{t('proposeContextErase')}</p> : (
            <ContextFrame
              context={{ text: contextProposal.text, version: contextProposal.baseVersion + 1 }}
              names={props.names}
              t={t}
              testId="context-proposed"
              whole
            />
          )}
          {props.channel === undefined ? undefined : (
            <details className="mw-turn-steps" data-testid="context-replaced">
              <summary>{t('proposeContextReplaces')}</summary>
              {contextNow === undefined || contextNow.text === '' ? <p className="mw-ctx-muted">{t('proposeContextNone')}</p> : <ContextFrame context={contextNow} names={props.names} t={t} testId="context-current" />}
            </details>
          )}
        </div>
      )}
      {state === 'writing' ? (
        // Approved, its note being written: no button, nothing to decide twice.
        <p className="mw-cannot" data-testid="card-writing">{t('cardWriting')}</p>
      ) : state === 'unknown' ? (
        // A state this page does not know: never a button on it, and said.
        <p className="mw-cannot" data-testid="card-state-unknown">{t('cardStateUnknown')}</p>
      ) : state !== 'pending' ? (
        <div className="mw-decided" data-testid="chat-card-decision">
          <p>
            <b>{state === 'approved' ? t('webApproved') : t('webRejected')}</b>
            {t('webDecidedBy', { name: shownName(card.decidedBy ?? '', props.names), date: when(card.decidedAt ?? '') })}
          </p>
          {card.reason === undefined ? undefined : <p className="mw-decided-reason">{card.reason}</p>}
        </div>
      ) : props.canDecide ? (
        <div className="mw-decide">
          <label className="mw-decide-label">
            {t('webComment')}
            <textarea
              className="mw-decide-input"
              rows={1}
              value={reason}
              onChange={(event) => { setReason(event.target.value); setMissing(false) }}
            />
          </label>
          {missing ? <p role="alert" className="mw-decide-error">{t('webReasonMissing')}</p> : undefined}
          {unreadable || contextUnreadable ? <p className="mw-decide-error" data-testid="proposal-unreadable">{t('proposeAgentUnreadable')}</p> : undefined}
          {contextStale ? <p className="mw-decide-error" data-testid="context-stale">{t('proposeContextStale')}</p> : undefined}
          {modelGone ? (
            <p className="mw-decide-error" data-testid="proposal-model-gone">{t('proposeAgentModelGone', { model: `${proposal.provider}/${proposal.model}` })}</p>
          ) : undefined}
          {unmountedNow.length === 0 ? undefined : (
            <p className="mw-decide-error" data-testid="proposal-unmounted">{t('proposeAgentUnmounted', { names: unmountedNow.join(', ') })}</p>
          )}
          {ownerOnly ? <p className="mw-decide-error" data-testid="proposal-owner-only">{t('proposeAgentOwnerOnly', { max: ADMIN_CEILING_EUR })}</p> : undefined}
          {memoryRefused === undefined ? undefined : <p className="mw-decide-error" data-testid="memory-refused">{memoryRefused}</p>}
          {roleElsewhere ? <p className="mw-decide-error" data-testid="role-elsewhere">{t('roleProposalElsewhere')}</p> : undefined}
          <div className="mw-decide-buttons">
            {refuseOnly ? undefined : (
              <button type="button" className="mw-primary" disabled={busy || ownerOnly || memoryRefused !== undefined} onClick={() => { void decide('approved') }}>{t('webValidate')}</button>
            )}
            <button type="button" className="mw-secondary" disabled={busy} onClick={() => { void decide('rejected') }}>{t('webRefuse')}</button>
          </div>
          {error === undefined ? undefined : <p role="alert" className="mw-decide-error">{error}</p>}
        </div>
      ) : (
        // In a lane nobody but its member reads, the card goes up to the owners and admins (À traiter).
        <p className="mw-cannot" data-testid="card-raised">
          {/* The member who waits reads « en attente »; a decider never does (an origin is served to deciders only). */}
          {originOf(card) !== undefined ? t('webToDecide') : props.channel?.kind === 'solo' ? t('webAwaitsDecider') : t('webCannotDecide')}
        </p>
      )}
    </article>
  )
}

/** One message of the feed, its turns and the cards they asked for. */
/**
 * Where a card raised to the deciders comes from, as the core serves it: a lane or a channel no decider
 * is in. Never a title: a reader outside the channel gets none of its metadata.
 * @param card - a card. @returns its origin, or undefined.
 */
export function originOf(card: ThreadCard): 'lane' | 'channel' | undefined {
  const raw: unknown = (card as { readonly origin?: unknown }).origin
  const kind = typeof raw === 'object' && raw !== null ? (raw as { readonly kind?: unknown }).kind : undefined
  return kind === 'lane' || kind === 'channel' ? kind : undefined
}

/** A failed mission's own categories, in its words; a turn's categories (a scheduled run) after them. */
const REASON_WORDS: ReadonlyMap<string, 'missionReasonNoAnswer' | 'missionReasonCut' | 'missionReasonCancelled' | 'missionReasonTools' | 'missionReasonFailed' | 'missionReasonBudget' | 'missionReasonRoute'> = new Map([
  ['no-answer', 'missionReasonNoAnswer'], ['cut', 'missionReasonCut'], ['cancelled', 'missionReasonCancelled'],
  ['tools', 'missionReasonTools'], ['failed', 'missionReasonFailed'], ['budget', 'missionReasonBudget'],
  ['route-unreachable', 'missionReasonRoute'],
] as const)

/** @param kind - a served category. @param t - the copy. @returns its words; an unknown one, the generic failure. */
function missionReasonWords(kind: string | undefined, t: ChatTranslate): string {
  const own = kind === undefined ? undefined : REASON_WORDS.get(kind)
  if (own !== undefined) return t(own)
  return endWordOf(kind, t) ?? t('missionReasonFailed')
}

/** A mission's report published in a lane, as the page reads it. */
interface PublishedMission {
  readonly title: string
  /**
   * A run of a scheduled task or of any automation but the briefing (#166 publishes them all in the
   * owner's lane): « Tâche planifiée »; a briefing, or a kind the page cannot read, stays « Briefing ».
   */
  readonly scheduled: boolean
  readonly failed: boolean
  /** Who ran the task by hand (PR 3); absent on a run of its cadence. */
  readonly launchedBy?: string
  /** The unreachable route it was played on the fallback of, and the model that played it (#182). */
  readonly fallbackFrom?: string
  readonly model?: string | undefined
  /** Why it failed, as the host's category (never the provider's text); any string, read by lookup. */
  readonly reasonKind?: string
  readonly eur?: number
  readonly servers: readonly string[]
}

/** What a run did with the memory (#191): a count read, or the outage, said; nothing else. */
function MemoryUse(props: { readonly run: Parameters<typeof memoryWords>[0]; readonly t: ChatTranslate }): ReactNode {
  const said = memoryWords(props.run, props.t)
  if (said === undefined) return undefined
  return said.warns
    ? <p className="mw-turn-unchecked" role="note" data-testid="memory-unavailable-turn">{said.text}</p>
    : <p className="mw-ctx-small mw-ctx-muted" data-testid="memory-read">{said.text}</p>
}

/**
 * The mission a system message publishes (a briefing's report in its owner's lane), read defensively.
 * Absent: an ordinary system message. Present but unreadable: still a model's text, never the host's.
 * @param m - a message. @returns what it publishes, or undefined.
 */
export function publishedMissionOf(m: ChatMessage): PublishedMission | undefined {
  if (m.author.kind !== 'system' || !('mission' in m)) return undefined
  const raw: unknown = (m as { readonly mission?: unknown }).mission
  const at = (key: string): unknown => (typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)[key] : undefined)
  const title = at('title')
  const eur = at('eur')
  const tools = at('toolsUnavailable')
  return {
    title: typeof title === 'string' && title.trim() !== '' && title.length <= 120 ? title.trim() : '',
    scheduled: typeof at('kind') === 'string' && at('kind') !== '' && at('kind') !== 'briefing',
    failed: at('status') === 'failed',
    ...(typeof at('reasonKind') === 'string' ? { reasonKind: at('reasonKind') as string } : {}),
    ...(typeof eur === 'number' && Number.isFinite(eur) && eur >= 0 ? { eur } : {}),
    ...(typeof at('launchedBy') === 'string' && at('kind') === 'scheduled' && /^[^\s@]{1,64}@[^\s@]{1,190}$/u.test(at('launchedBy') as string)
      ? { launchedBy: at('launchedBy') as string } : {}),
    // Server names only (a technical format), as on a turn.
    ...(typeof at('fallbackFrom') === 'string' && routesLeft(at('fallbackFrom')).length === 1 ? { fallbackFrom: at('fallbackFrom') as string } : {}),
    ...(playedModel(at('model')) === undefined ? {} : { model: playedModel(at('model'))?.model }),
    servers: Array.isArray(tools) ? tools.filter((s): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(s)) : [],
  }
}

/**
 * The agents a message names that got no turn (#171), read defensively: a row of another shape, or of
 * a reason the page does not know, is not shown.
 * @param m - a message. @returns each handle with the key of its sentence.
 */
export function ignoredMentionsOf(m: ChatMessage): readonly { readonly handle: string; readonly key: 'mentionNotHere' | 'mentionRetired' }[] {
  if (!Array.isArray(m.mentionsIgnored)) return []
  return m.mentionsIgnored.flatMap((row: unknown) => {
    if (typeof row !== 'object' || row === null) return []
    const { handle, reason } = row as { readonly handle?: unknown; readonly reason?: unknown }
    if (typeof handle !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(handle)) return []
    const key: 'mentionNotHere' | 'mentionRetired' | undefined = reason === 'not-in-channel' ? 'mentionNotHere'
      : reason === 'retired' ? 'mentionRetired' : undefined
    return key === undefined ? [] : [{ handle, key }]
  })
}

export function WebMessage(props: {
  readonly message: ChatMessage
  /** Under the message, a fixed line of the page's (the agents' space: the cards it produced). */
  readonly foot?: ReactNode
  /** An agent's answer whose turn then failed: shown greyed, with what it announced said void. */
  readonly staleAfterFailure?: boolean | undefined
  /** Drawn in a channel's thread: its cards are told so (a proposed role is not validated there). */
  readonly inThread?: boolean | undefined
  /** The reader's address: what their own computer did unfolds for them alone. */
  readonly you?: string | undefined
  /** By agent, what the notice of its answer to this message already says. */
  readonly noticed?: Noticed | undefined
  readonly header: boolean
  readonly agents: ReadonlyMap<string, ChatAgent>
  readonly cards: readonly ThreadCard[]
  readonly canDecide: boolean
  readonly onDecide: (id: string, decision: 'approved' | 'rejected', reason?: string, options?: DecideOptions) => Promise<string | undefined>
  /** The author may delete their own message; the Host still decides. */
  readonly onRemove?: (() => Promise<string | undefined>) | undefined
  /** Open À traiter, where the waiting cards are. */
  readonly onPending?: (() => void) | undefined
  readonly names?: Readonly<Record<string, string>> | undefined
  readonly mounted?: readonly MountedConnector[] | undefined
  readonly isOwner?: boolean | undefined
  readonly roles?: readonly Role[] | undefined
  /** Passed to each card: a proposed move shows its note's text. */
  readonly readNotes?: (() => Promise<unknown>) | undefined
  /** Whether the reader's answer to an agent counts (workflows.write). */
  readonly canAnswer?: boolean | undefined
  /** Post a person's answer to an agent's question, as a reply to it. */
  readonly onAnswer?: ((text: string, replyTo: string) => Promise<string | undefined>) | undefined
  /** The question this message publishes (after a help or a council), answered under it. */
  readonly asks?: OpenEscalation | undefined
  /** The messages of the thread that publish a question: a turn whose question is one of them says so, not twice. */
  readonly askedIds?: ReadonlyMap<string, OpenEscalation> | undefined
  readonly channel?: ChatChannel | undefined
  readonly offered?: readonly OfferedModel[] | undefined
  /** Where the page follows its turns: each turn's trace (the advanced page). */
  readonly trace?: TurnTrace | undefined
  /** On an agent's answer: its turn's thinking and trajectory, folded under it (traces, 23/12). */
  readonly answerTrace?: ReactNode
  /** On a message that mentioned agents: a turn's trace when its answer is not in the thread (running, or not loaded). */
  readonly turnTrace?: ((turn: ChatTurn) => ReactNode) | undefined
  /** The turns whose line is drawn under their answer (with their trace): not drawn here again. */
  readonly moved?: ReadonlySet<string> | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { message: m, agents, t } = props
  // The cards a turn of this message asked for after reading its peers' help.
  const fromHelp = (m.turns ?? []).some(turn => helpOf(turn)?.reading?.verdict === 'card')
  const agent = m.author.kind === 'agent' ? agents.get(m.author.agentId) : undefined
  // A mission's report is a model's text: labelled by its origin, never shown as the host's word.
  const published = publishedMissionOf(m)
  const scheduledRun = scheduledRunOf(m)
  const name = m.author.kind === 'human'
    ? shownName(m.author.email, props.names)
    : m.author.kind === 'agent' ? agent?.name ?? `@${m.author.agentId}`
      : published !== undefined ? t(published.scheduled ? 'scheduleResultLabel' : 'briefingLabel') : 'mndt'
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  // The same rule as « À traiter »'s counter: the cards this reader has to decide, never one they only see.
  const waiting = props.cards.filter(card => awaitsReader(card, props.you, props.canDecide)).length
  return (
    <article className="mw-message" data-author={m.author.kind} data-testid="chat-message" data-id={m.id}>
      {/* Deleting one's own message stays possible on a joined row, which has no header. */}
      {props.onRemove === undefined || m.deletedAt !== undefined ? undefined : confirming ? (
        <span className="mw-message-actions">
          <button
            type="button"
            className="mw-text-button"
            data-tone="danger"
            onClick={() => { void props.onRemove?.().then((refused) => { setError(refused); setConfirming(false) }) }}
          >
            {t('confirmDelete')}
          </button>
          <button type="button" className="mw-text-button" onClick={() => { setConfirming(false) }}>{t('cancel')}</button>
        </span>
      ) : (
        <button type="button" className="mw-text-button mw-message-actions" onClick={() => { setConfirming(true) }}>{t('delete')}</button>
      )}
      {!props.header ? undefined : (
        <div className="mw-message-head">
          <Icon name={m.author.kind === 'agent' || published !== undefined ? 'Bot' : m.author.kind === 'human' ? 'User' : 'ShieldCheck'} className="mw-slate" />
          <span className="mw-message-name" title={published === undefined ? undefined : t('briefingByModel')}>{name}</span>
          {m.author.kind === 'agent' ? <span className="mw-chip mw-chip-strong">{t('webAgent')}</span> : undefined}
          {published === undefined ? undefined : <span className="mw-chip" data-testid="mission-origin">{t('briefingChip')}</span>}
          {/* The title is the model's (its first heading): second-tier text, never the author's name. */}
          {published === undefined || published.title === '' ? undefined : (
            <span className="mw-message-time" data-testid="mission-title">{published.title}</span>
          )}
          {published?.launchedBy === undefined ? undefined : (
            <span className="mw-message-time" data-testid="mission-launched-by">
              {t('scheduleLaunchedBy', { name: shownName(published.launchedBy, props.names) })}
            </span>
          )}
          {published?.eur === undefined ? undefined : <span className="mw-message-time" data-testid="mission-eur" title={published.model}>{euros(published.eur)}</span>}
          <span className="mw-message-time">{clock(m.createdAt)}</span>
        </div>
      )}
      {error === undefined ? undefined : <p role="alert" className="mw-decide-error">{error}</p>}
      {m.deletedAt !== undefined ? (
        <p className="mw-message-removed">{t('webRemoved')}</p>
      ) : m.author.kind === 'agent' ? (
        // An agent writes Markdown (tables, lists, bold): read, never shown as raw markers. Its turn
        // failed afterwards: what it announces (« je serai relancé ») will not happen, and is said so.
        props.staleAfterFailure === true ? (
          <div className="mw-message-body mw-agent-text mw-ctx-muted" data-testid="chat-markdown" data-stale="true">
            {renderBrief(m.text)}
            <p className="mw-ctx-small" data-testid="stale-after-failure">{t('staleAfterFailure')}</p>
          </div>
        ) : <div className="mw-message-body mw-agent-text" data-testid="chat-markdown">{renderBrief(m.text)}</div>
      ) : leftOf(m) !== undefined ? (
        // A system line: put in words by the screen from what happened, never its text.
        <p className="mw-message-body mw-ctx-muted" data-testid="direct-left">{t('directLeft', { name: shownName(leftOf(m) ?? '', props.names) })}</p>
      ) : m.author.kind === 'system' && m.systemEvent !== undefined ? (
        // An event of the host this screen does not know: nothing, never its text (as the legacy thread did, B5).
        undefined
      ) : published !== undefined && published.failed ? (
        // The host's one line on a failed mission; its reason is the runtime's: plain text, no Markdown.
        <p className="mw-message-body mw-decide-error" data-testid="mission-failed">
          {/* Never m.text: before the core's category is installed it may carry the provider's raw reason. */}
          {t(published.scheduled ? 'scheduleFailedBecause' : 'missionFailedBecause', { reason: missionReasonWords(published.reasonKind, t) })}
        </p>
      ) : published !== undefined ? (
        // A model wrote it: read as an agent's text, its headings kept plain.
        m.text.trim() === ''
          ? <p className="mw-message-body mw-ctx-muted">{t('briefingEmpty')}</p>
          : <div className="mw-message-body mw-agent-text" data-testid="mission-report">{renderBrief(m.text, { plainHeadings: true })}</div>
      ) : m.author.kind === 'system' ? (
        // A host message this screen cannot read (no event, no published mission): nothing, never its text (C, 11/12).
        undefined
      ) : (
        <p className="mw-message-body">{m.text}</p>
      )}
      {m.deletedAt === undefined ? props.answerTrace : undefined}
      {published === undefined || published.servers.length === 0 ? undefined : (
        <p className="mw-turn-unchecked" role="note" data-testid="mission-tools-unavailable">
          {t('missionToolsUnavailable', { servers: published.servers.join(', ') })}
        </p>
      )}
      {published?.fallbackFrom === undefined ? undefined : (
        <p className="mw-ctx-small mw-ctx-muted" data-testid="mission-fallback">{fallbackWords(published.fallbackFrom, t)}</p>
      )}
      {scheduledRun === undefined ? undefined : <MemoryUse run={scheduledRun} t={t} />}
      {scheduledRun === undefined ? undefined : <MachineActivity run={scheduledRun} you={props.you} names={props.names} t={t} />}
      {/* Not verified, and why: said under the answer, which stays valid and is not greyed. */}
      {noticeWords(m, t) === undefined ? undefined : (
        <p className="mw-turn-unchecked" role="note" data-testid="answer-notice">{noticeWords(m, t)}</p>
      )}
      {/* An agent named that got no turn: said, so nobody waits for an answer that cannot come. */}
      {m.deletedAt !== undefined ? undefined : ignoredMentionsOf(m).map(({ handle, key }) => (
        <p key={`${key}-${handle}`} className="mw-turn-unchecked" role="note" data-testid="mention-ignored">{t(key, { handle })}</p>
      ))}
      {props.asks === undefined ? undefined : (
        <PendingQuestion
          escalation={props.asks}
          onAnswer={props.onAnswer === undefined || props.canAnswer !== true
            ? undefined
            : text => props.onAnswer?.(text, m.id) ?? Promise.resolve(undefined)}
          t={t}
        />
      )}
      {(m.turns ?? []).map((turn) => {
        // A turn whose agent asked its peers: the help shows in place, under the turn's line.
        const help = helpOf(turn)
        // A council's deliberation shows in place too, under the chair's turn.
        const council = councilOf(turn)
        return (
          <Fragment key={turn.id}>
            {props.moved?.has(turn.id) === true ? undefined : (
              <WebTurn turn={turn} agent={agents.get(turn.agentId)} agents={agents} noticed={props.noticed} trace={props.trace} t={t} />
            )}
            {props.turnTrace?.(turn)}
            <ToolsUnavailable turn={turn} t={t} />
            <MissingConnection turn={turn} you={props.you} names={props.names} t={t} />
            {fallbackWords(turn.fallbackFrom, t) === undefined ? undefined : (
              <p className="mw-ctx-small mw-ctx-muted" data-testid="turn-fallback">{fallbackWords(turn.fallbackFrom, t)}</p>
            )}
            <MemoryUse run={turn} t={t} />
            <MachineActivity run={turn} you={props.you} names={props.names} t={t} />
            {machinesWereBusy(turn) ? <p className="mw-turn-unchecked" role="note" data-testid="machines-busy">{t('machinesWereBusy')}</p> : undefined}
            {council === undefined ? undefined : (
              <CouncilThread
                turn={turn}
                council={council}
                agents={agents}
                onAnswer={props.onAnswer}
                canAnswer={props.canAnswer}
                questionBelow={council.escalation?.messageId !== undefined && props.askedIds?.has(council.escalation.messageId) === true}
                t={t}
              />
            )}
            {help === undefined ? undefined : (
              <HelpThread
                help={help}
                agents={agents}
                onAnswer={props.onAnswer}
                originMessageId={m.id}
                canAnswer={props.canAnswer}
                names={props.names}
                questionBelow={help.escalation?.messageId !== undefined && props.askedIds?.has(help.escalation.messageId) === true}
                t={t}
              />
            )}
          </Fragment>
        )
      })}
      {waiting === 0 || props.onPending === undefined ? undefined : (
        <p className="mw-waiting">
          <Icon name="Inbox" size={14} />
          <button type="button" className="mw-text-button" onClick={props.onPending}>
            {waiting === 1 ? t('webCardWaiting') : t('webCardsWaiting', { n: waiting })}
          </button>
        </p>
      )}
      {props.cards.map(card => (
        <WebCard
          key={card.id}
          card={card}
          you={props.you}
          canDecide={card.canDecide ?? props.canDecide}
          onDecide={props.onDecide}
          names={props.names}
          mounted={props.mounted}
          isOwner={props.isOwner}
          offered={props.offered}
          roles={props.roles}
          channel={props.channel}
          inThread={props.inThread}
          readNotes={props.readNotes}
          fromHelp={fromHelp}
          agents={agents}
          t={t}
        />
      ))}
      {props.foot}
    </article>
  )
}
