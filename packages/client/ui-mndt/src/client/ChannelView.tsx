/**
 * The team channels of lot 1: their list with creation from one field, a channel's thread read
 * every two seconds through `?since=`, the composer with `@` completion, the cards a turn asked for,
 * and the channel's agents with what they spent this month.
 *
 * Everything shown is what the workbench served: who may write, which agents a message mentions,
 * whether a turn runs or is refused, what it cost. A message never decides anything; a card is
 * decided only through its button. A refusal is shown with the Host's reason, never as emptiness.
 */
import { scheduledRunOf } from './machineActivity.tsx'
import { domainsMasked, MemoryProposalSheet, MemoryScopeSheet, memoryProposalOf, memoryRefusedWords, memoryScopeProposalOf, memoryWhereOf } from './memory.tsx'
import { fallbackWords, memoryWords, noticeWords, noticedBy } from './notice.ts'
import { routeDown } from './agentRoute.ts'
import type { TurnHelp } from './help.tsx'
import { endWordOf, turnEndWords } from './turnReason.ts'
import { helpOf } from './help.tsx'
import { councilOf } from './council.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { cardStateOf, ChatRefusal } from './chat.ts'
import type { CardState, ChatAgent, ChatChannel, ChatFace, ChatMessage, ChatTurn, MountedConnector, OfferedModel, OpenEscalation } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'
import type { DecideOptions } from './face.ts'
import type { ApprovalRow } from './face.ts'
import { completeMention, mentionAt, mentionChoices } from './mention.ts'
import type { MentionQuery } from './mention.ts'
import { isHostDown } from './hostDown.ts'
import { renderBrief } from './markdown.tsx'
import { authorName, mergeThread, personName, settledTurns } from './thread.ts'
import { clock, euros, pageLanguage } from './format.ts'
import { DaySeparator, WebCard, WebMessage, leftOf, placeOf, publishedMissionOf, shownName } from './TeamFeed.tsx'

export { euros } from './format.ts'

/** How often the thread is read again, in milliseconds. */
export const POLL_MS = 2000

/** How close to the bottom, in pixels, the reader still follows the newest message. */
const FOLLOW_PX = 80

/** A card a turn asked for: the approval, with where it was asked and, once decided, by whom. */
export interface ThreadCard extends ApprovalRow {
  readonly channelId?: string
  readonly messageId?: string
  /** Absent on a pending card read from the page state. */
  readonly state?: CardState
  readonly decidedBy?: string
  readonly decidedAt?: string
  readonly reason?: string
  /** Whether the reader may decide it, as the API says for them. */
  readonly canDecide?: boolean
  /** What the card proposes to declare, when an agent proposes an agent. */
  readonly proposal?: unknown
  /** What a propose_context card proposes (`{ text, baseVersion }`, #109), read through `contextProposalOf`. */
  readonly contextProposal?: unknown
  /** What a propose_memory card proposes to remember (tenth jump), read through `memoryProposalOf`. */
  readonly memoryProposal?: unknown
  /** Whether this reader may validate it, and why not, as the core says. */
  readonly canApprove?: unknown
  readonly refusedBecause?: unknown
  /** The mission that asked for it, when one did. */
  readonly missionId?: string
  /** The agent whose turn asked for it, when one did. */
  readonly requestedByAgent?: { readonly id: string; readonly handle: string; readonly name?: string }
}

/**
 * What to say of a refusal.
 * @param error - a thrown value.
 * @param t - the channels' copy.
 * @returns the Host's reason, or the page's own sentence for a refused right.
 */
export function reasonOf(error: unknown, t: ChatTranslate): string {
  // A 403 says the reader's role: the Host's English sentence is replaced by the page's own.
  if (error instanceof ChatRefusal && error.status === 403) return t('forbidden')
  // The API names a connector that is not mounted in English: said in the page's words.
  if (error instanceof ChatRefusal && error.status === 400 && error.message.startsWith('connector not mounted: ')) {
    return t('connNotMounted', { names: error.message.slice('connector not mounted: '.length) })
  }
  if (isHostDown(error)) return t('hostDown')
  return error instanceof Error ? error.message : String(error)
}

/* ------------------------------------------------------------------ the list */

/**
 * The channels group of the rail: the solo lane first, then the team channels, and a channel
 * created from its title alone.
 */
export function ChannelList(props: {
  readonly channels: readonly ChatChannel[]
  readonly selected: string | undefined
  readonly onSelect: (id: string) => void
  readonly onCreate: (title: string) => Promise<string | undefined>
  readonly t: ChatTranslate
}): ReactNode {
  const { channels, selected, t } = props
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const ready = title.trim() !== ''
  const submit = async (): Promise<void> => {
    if (!ready || busy) return
    setBusy(true)
    const refused = await props.onCreate(title.trim())
    setBusy(false)
    if (refused === undefined) {
      setCreating(false)
      setTitle('')
      setError(undefined)
    } else setError(refused)
  }
  return (
    <div className="mndt-channel-group" data-testid="chat-channels">
      <div className="mndt-channel-group-head">
        <span>{t('channels')}</span>
        <button
          type="button"
          className="mndt-channel-add"
          aria-label={t('newChannel')}
          aria-expanded={creating}
          onClick={() => { setCreating(open => !open) }}
        >+</button>
      </div>
      {creating ? (
        <form
          className="mndt-channel-create"
          onSubmit={(event) => { event.preventDefault(); void submit() }}
        >
          <label className="mndt-field-label">
            {t('channelTitle')}
            <input
              className="mndt-input"
              value={title}
              placeholder={t('channelTitlePlaceholder')}
              onChange={(event) => { setTitle(event.target.value) }}
            />
          </label>
          {error === undefined ? undefined : <span role="alert" className="mndt-error">{error}</span>}
          <div className="mndt-row">
            <button type="submit" className="mndt-button" data-tone="primary" disabled={!ready || busy}>{t('create')}</button>
            <button type="button" className="mndt-button" onClick={() => { setCreating(false) }}>{t('cancel')}</button>
          </div>
        </form>
      ) : undefined}
      {channels.map(c => (
        <button
          key={c.id}
          type="button"
          className="mndt-channel"
          data-active={c.id === selected}
          data-kind={c.kind}
          onClick={() => { props.onSelect(c.id) }}
        >
          <span className="mndt-channel-hash">{c.kind === 'solo' ? '•' : '#'}</span>
          <span className="mndt-channel-name">{c.kind === 'solo' ? t('lane') : c.title || c.name}</span>
        </button>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ the thread */

/** The status words of a turn. */
const TURN_WORD = {
  queued: 'turnQueued',
  running: 'turnRunning',
  done: 'turnDone',
  failed: 'turnFailed',
  refused: 'turnRefused',
  cancelled: 'turnCancelled',
} as const

/**
 * One turn under the message that started it: the agent, its state, its cost and its trace.
 */
function TurnLine(props: {
  readonly turn: ChatTurn
  readonly agent: ChatAgent | undefined
  readonly openTrace?: ((sessionId: string) => void) | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { turn, agent, t } = props
  const tokens = turn.tokens ? turn.tokens.input + turn.tokens.output : undefined
  return (
    <div className="mndt-turn" data-status={turn.status} data-testid="chat-turn">
      <span className="mndt-role" data-agent="true">@{agent?.handle ?? turn.agentId}</span>
      <span className="mndt-pill" data-tone="state">{t(TURN_WORD[turn.status])}</span>
      {turn.status === 'done' && tokens !== undefined && turn.eur !== undefined ? (
        <span className="mndt-hint" data-testid="chat-turn-cost">{t('turnCost', { tokens: tokens.toLocaleString(pageLanguage()), eur: euros(turn.eur) })}</span>
      ) : undefined}
      {turnEndWords(turn, t) === undefined ? undefined : (
        // Why it ended, by the one rule (turnReason.ts) the team page uses too: the host's sentence or
        // the category's word, never the engine's raw text; a failed turn's is introduced by the page.
        <span className="mndt-hint" data-testid="chat-turn-reason">
          {turn.status === 'failed' ? t('turnFailedBecause', { reason: turnEndWords(turn, t) ?? '' }) : turnEndWords(turn, t)}
        </span>
      )}
      {/* A fallback is paid at its own price: said here as in the team's look. */}
      {fallbackWords(turn.fallbackFrom, t) === undefined ? undefined : (
        <span className="mndt-hint" data-testid="turn-fallback">{fallbackWords(turn.fallbackFrom, t)}</span>
      )}
      {/* The memory, as in the team's look: a count read, or the outage. */}
      {memoryWords(turn, t) === undefined ? undefined : (
        <span className="mndt-hint" data-testid={memoryWords(turn, t)?.warns === true ? 'memory-unavailable-turn' : 'memory-read'}>
          {memoryWords(turn, t)?.text}
        </span>
      )}
      {turn.sessionId === undefined ? undefined : props.openTrace === undefined ? (
        <code className="mndt-hint">{t('traceId', { id: turn.sessionId })}</code>
      ) : (
        <button type="button" className="mndt-link" onClick={() => { props.openTrace?.(turn.sessionId ?? '') }}>{t('trace')}</button>
      )}
    </div>
  )
}

/**
 * A card a turn asked for, decided only by its button; a refusal carries its reason.
 */
export function CardView(props: {
  readonly card: ThreadCard
  readonly canDecide: boolean
  readonly onDecide: (id: string, decision: 'approved' | 'rejected', reason?: string, options?: DecideOptions) => Promise<string | undefined>
  /** Where a memory card's note lives, in words: the channel shown and the agents known. */
  readonly channel?: ChatChannel | undefined
  readonly agents?: ReadonlyMap<string, ChatAgent> | undefined
  readonly isOwner?: boolean | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { card, t } = props
  const state = cardStateOf(card.state)
  const decided = state === 'approved' || state === 'rejected'
  // A memory card, as in the team's look: its whole sheet shown, so « Valider » says it shows it (#195,
  // the core refuses it otherwise); unreadable, « Refuser » only; refused by the core, greyed with why.
  const memory = memoryProposalOf(card)
  const move = memoryScopeProposalOf(card)
  const memoryUnreadable = (card.kind === 'propose_memory' && memory === undefined)
    || (card.kind === 'propose_memory_scope' && move === undefined)
  const memoryRefused = memory !== undefined ? memoryRefusedWords(card, memory.audience, t, props.isOwner)
    : move !== undefined ? memoryRefusedWords(card, move.audience, t, props.isOwner) : undefined
  const masked = domainsMasked(card, props.isOwner)
  const [refusing, setRefusing] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const decide = async (decision: 'approved' | 'rejected', why?: string): Promise<void> => {
    setBusy(true)
    setError(await (memory === undefined && move === undefined
      ? props.onDecide(card.id, decision, why)
      : props.onDecide(card.id, decision, why, { showsProposal: true })))
    setBusy(false)
  }
  return (
    <article className="mndt-post-card" data-kind="approval" data-state={state} data-testid="chat-card">
      <div className="mndt-post-head">
        <span className="mndt-post-kind">{t('card')}</span>
        <span className="mndt-hint">{t('askedBy', { name: card.requestedBy })}</span>
      </div>
      {memory === undefined && move === undefined ? <p className="mndt-post-body">{card.title}</p> : undefined}
      {memory === undefined ? undefined : (
        <MemoryProposalSheet proposal={memory} where={memoryWhereOf(memory.scope, props, t)} masked={masked} t={t} />
      )}
      {move === undefined ? undefined : (
        <MemoryScopeSheet proposal={move} where={memoryWhereOf(move.scope, props, t)} masked={masked} t={t} />
      )}
      {memoryUnreadable ? <span className="mndt-error" data-testid="memory-unreadable">{t('proposeMemoryUnreadable')}</span> : undefined}
      {state === 'pending' && memoryRefused !== undefined ? <span className="mndt-hint" data-testid="memory-refused">{memoryRefused}</span> : undefined}
      {decided ? (
        // A decided card stays where it was asked, with who decided and when; no button any more.
        <p className="mndt-post-meta" data-testid="chat-card-decision">
          {card.state === 'approved'
            ? t('cardApproved', { name: personName(card.decidedBy ?? ''), time: clock(card.decidedAt ?? '') })
            : t('cardRefused', { name: personName(card.decidedBy ?? ''), time: clock(card.decidedAt ?? ''), reason: card.reason ?? '' })}
        </p>
      ) : state === 'writing' ? (
        // Approved, its note being written: no button, nothing to decide twice.
        <p className="mndt-post-meta" data-testid="card-writing">{t('cardWriting')}</p>
      ) : state === 'unknown' ? (
        <p className="mndt-post-meta" data-testid="card-state-unknown">{t('cardStateUnknown')}</p>
      ) : props.canDecide ? (
        <div className="mndt-post-actions">
          {memoryUnreadable ? undefined : (
            <button type="button" className="mndt-button" data-tone="primary" disabled={busy || memoryRefused !== undefined} onClick={() => { void decide('approved') }}>
              {t('approve')}
            </button>
          )}
          {refusing ? undefined : (
            <button type="button" className="mndt-button" disabled={busy} onClick={() => { setRefusing(true) }}>{t('refuse')}</button>
          )}
        </div>
      ) : undefined}
      {refusing && state === 'pending' ? (
        <form className="mndt-row" onSubmit={(event) => { event.preventDefault(); if (reason.trim() !== '') void decide('rejected', reason.trim()) }}>
          <input className="mndt-input" aria-label={t('refuseReason')} placeholder={t('refuseReason')} value={reason} onChange={(event) => { setReason(event.target.value) }} />
          {/* The Host refuses a refusal without a reason: the page asks for it first. */}
          <button type="submit" className="mndt-button" disabled={busy || reason.trim() === ''} title={t('reasonNeeded')}>{t('confirmRefuse')}</button>
        </form>
      ) : undefined}
      {error === undefined ? undefined : <span role="alert" className="mndt-error">{error}</span>}
    </article>
  )
}

/** One message, its turns and the cards they asked for. */
function MessageView(props: {
  readonly message: ChatMessage
  /** The author may delete their own message; the Host still decides. */
  readonly onRemove?: (() => Promise<string | undefined>) | undefined
  readonly agents: ReadonlyMap<string, ChatAgent>
  readonly cards: readonly ThreadCard[]
  readonly canDecide: boolean
  readonly onDecide: (id: string, decision: 'approved' | 'rejected', reason?: string, options?: DecideOptions) => Promise<string | undefined>
  readonly openTrace?: ((sessionId: string) => void) | undefined
  readonly channel?: ChatChannel | undefined
  readonly isOwner?: boolean | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { message: m, agents, t } = props
  const name = authorName(m, agents) ?? t('system')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const remove = async (): Promise<void> => {
    if (props.onRemove === undefined) return
    setBusy(true)
    setError(await props.onRemove())
    setBusy(false)
    setConfirming(false)
  }
  return (
    <div className="mndt-message" data-author={m.author.kind} data-testid="chat-message" data-id={m.id}>
      <div className="mndt-post-head">
        <span className="mndt-role" data-agent={m.author.kind === 'agent' ? 'true' : undefined}>{name}</span>
        <span className="mndt-post-time">{clock(m.createdAt)}</span>
        {props.onRemove === undefined || m.deletedAt !== undefined ? undefined : confirming ? (
          <span className="mndt-message-actions">
            <button type="button" className="mndt-link" data-tone="danger" disabled={busy} onClick={() => { void remove() }}>
              {t('confirmDelete')}
            </button>
            <button type="button" className="mndt-link" disabled={busy} onClick={() => { setConfirming(false) }}>{t('cancel')}</button>
          </span>
        ) : (
          <button type="button" className="mndt-link mndt-message-actions" onClick={() => { setConfirming(true) }}>{t('delete')}</button>
        )}
      </div>
      {error === undefined ? undefined : <span role="alert" className="mndt-error">{error}</span>}
      {m.deletedAt !== undefined ? (
        <p className="mndt-message-text mndt-hint">{t('deleted')}</p>
      ) : m.author.kind === 'system' && m.systemEvent !== undefined ? (
        // An event of the host: a fixed sentence from its fields, never the message's text; an unknown one says nothing.
        leftOf(m) === undefined ? undefined : (
          <p className="mndt-message-text mndt-hint" data-testid="direct-left">{t('directLeft', { name: shownName(leftOf(m) ?? '', undefined) })}</p>
        )
      ) : m.author.kind === 'agent' ? (
        // An agent writes Markdown (tables, lists, bold): read, never shown as raw markers.
        <div className="mndt-message-text mndt-message-markdown" data-testid="chat-markdown">{renderBrief(m.text)}</div>
      ) : (
        <p className="mndt-message-text">{m.text}</p>
      )}
      {/* Never an answer that looks verified when the host says it is not (#178 took it out of the text). */}
      {noticeWords(m, t) === undefined ? undefined : <p className="mndt-hint" role="note" data-testid="answer-notice">{noticeWords(m, t)}</p>}
      {fallbackWords(publishedMissionOf(m)?.fallbackFrom, t) === undefined ? undefined : (
        <p className="mndt-hint" data-testid="mission-fallback">{fallbackWords(publishedMissionOf(m)?.fallbackFrom, t)}</p>
      )}
      {(() => {
        const run = scheduledRunOf(m)
        const said = run === undefined ? undefined : memoryWords(run, t)
        return said === undefined ? undefined : (
          <p className="mndt-hint" role={said.warns ? 'note' : undefined} data-testid={said.warns ? 'memory-unavailable-turn' : 'memory-read'}>{said.text}</p>
        )
      })()}
      {(m.turns ?? []).map(turn => (
        <TurnLine key={turn.id} turn={turn} agent={agents.get(turn.agentId)} openTrace={props.openTrace} t={t} />
      ))}
      {props.cards.map(card => (
        <CardView
          key={card.id}
          card={card}
          canDecide={props.canDecide}
          onDecide={props.onDecide}
          channel={props.channel}
          agents={agents}
          isOwner={props.isOwner}
          t={t}
        />
      ))}
    </div>
  )
}

/**
 * A channel's thread and its composer. The first page is read once, then the changes since the
 * cursor the Host returned, every two seconds; each message keeps its last copy.
 */
export function ChannelThread(props: {
  readonly chat: ChatFace
  readonly channel: ChatChannel
  readonly agents: readonly ChatAgent[]
  readonly cards: readonly ThreadCard[]
  readonly canDecide: boolean
  readonly onDecide: (id: string, decision: 'approved' | 'rejected', reason?: string, options?: DecideOptions) => Promise<string | undefined>
  readonly openTrace?: ((sessionId: string) => void) | undefined
  /** Why the cards could not be read: said in the thread, never shown as « no card ». */
  readonly cardsError?: string | undefined
  /** The reader's e-mail: their own messages offer « Delete ». */
  readonly you?: string | undefined
  /** A turn ended: what it asked for (cards, spending) is now on the Host. */
  readonly onSettled?: (() => void) | undefined
  readonly t: ChatTranslate
  /** For tests: how often to read again. */
  readonly pollMs?: number
  /** Draw the feed and composer as mndt-web does (the standalone team page). */
  readonly look?: 'mndt-web' | undefined
  /** The team's names by lower-case address (the mndt-web look). */
  readonly names?: Readonly<Record<string, string>> | undefined
  /** Open À traiter, where the waiting cards are (the mndt-web look). */
  readonly onPending?: (() => void) | undefined
  /** The connectors mounted, for a card that proposes an agent (the mndt-web look). */
  readonly mounted?: readonly MountedConnector[] | undefined
  /** Whether the reader owns the team (the mndt-web look). */
  readonly isOwner?: boolean | undefined
  /** Whether the reader's answer to an agent counts (workflows.write). */
  readonly canAnswer?: boolean | undefined
  /** A text to put in the composer from elsewhere (the panel's « Demander à @agent »). */
  readonly seed?: { readonly text: string; readonly at: number } | undefined
  /** An empty lane's welcome (the mndt-web look): the team channels open to the person, the cards waiting. */
  readonly arrival?: LaneArrival | undefined
  /** The models the core offers, for a card that proposes an agent (the mndt-web look). */
  readonly offered?: readonly OfferedModel[] | undefined
}): ReactNode {
  const { chat, channel, t } = props
  const web = props.look === 'mndt-web'
  const [thread, setThread] = useState<readonly ChatMessage[] | undefined>(undefined)
  // A text the lane's welcome puts in the composer (« @assistant »): a new one each click.
  const [seed, setSeed] = useState<{ readonly text: string; readonly at: number } | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const cursor = useRef<string | undefined>(undefined)
  // The feed follows the newest message while the reader is at the bottom; scrolled up, it stays put.
  const feed = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  // What is shown, read by the poll to tell which turns a page brings to an end.
  const shown = useRef<readonly ChatMessage[]>([])
  const onSettled = useRef(props.onSettled)
  onSettled.current = props.onSettled
  const byAgent = useMemo(() => new Map(props.agents.map(a => [a.id, a])), [props.agents])

  useEffect(() => {
    let live = true
    cursor.current = undefined
    atBottom.current = true
    shown.current = []
    setThread(undefined)
    setError(undefined)
    const read = async (): Promise<void> => {
      try {
        const page = cursor.current === undefined
          ? await chat.messages(channel.id)
          : await chat.changes(channel.id, cursor.current)
        if (!live) return
        cursor.current = page.cursor
        const ended = settledTurns(shown.current, page.messages)
        shown.current = mergeThread(shown.current, page.messages)
        setThread(held => mergeThread(held ?? [], page.messages))
        setError(undefined)
        if (ended > 0) onSettled.current?.()
      } catch (failure) {
        if (live) setError(reasonOf(failure, t))
      }
    }
    void read()
    const timer = setInterval(() => { void read() }, props.pollMs ?? POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [chat, channel.id, props.pollMs])

  const last = thread === undefined || thread.length === 0 ? undefined : thread[thread.length - 1]
  const lastSeen = last === undefined ? '' : `${last.id}:${last.updatedAt}:${String(props.cards.length)}`
  useEffect(() => {
    const box = feed.current
    if (box !== null && atBottom.current) box.scrollTop = box.scrollHeight
  }, [lastSeen])

  const followed = (): void => {
    const box = feed.current
    if (box !== null) atBottom.current = box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_PX
  }

  const posted = useCallback((message: ChatMessage): void => {
    atBottom.current = true
    shown.current = mergeThread(shown.current, [message])
    setThread(held => mergeThread(held ?? [], [message]))
  }, [])

  // A person answers an agent's question after its peers' help: a reply to the published question.
  const answer = useCallback(async (text: string, replyTo: string): Promise<string | undefined> => {
    try {
      posted(await chat.post(channel.id, text, replyTo))
      return undefined
    } catch (failure) {
      return reasonOf(failure, t)
    }
  }, [chat, channel.id, posted, t])

  const removeOf = (m: ChatMessage): (() => Promise<string | undefined>) | undefined => {
    if (props.you === undefined || m.author.kind !== 'human' || m.author.email !== props.you) return undefined
    return async () => {
      try {
        const removed = await chat.remove(channel.id, m.id)
        setThread(held => mergeThread(held ?? [], [removed]))
        return undefined
      } catch (failure) {
        return reasonOf(failure, t)
      }
    }
  }

  // The most recent of the welcome's seed and the panel's.
  const latestSeed = props.seed !== undefined && (seed === undefined || props.seed.at > seed.at) ? props.seed : seed

  // The questions an agent publishes after a help or a council, by the message that publishes them:
  // shown once, under that message, where the person reads it (not also under the turn).
  const asked = new Map<string, OpenEscalation>()
  // Only a question whose message is really drawn in this thread moves under it: otherwise it stays
  // under its turn. No question may become invisible.
  const drawn = new Set((thread ?? []).filter(m => m.deletedAt === undefined).map(m => m.id))
  for (const m of thread ?? []) {
    for (const turn of m.turns ?? []) {
      const help = helpOf(turn)
      const council = councilOf(turn)
      const e = help?.escalation ?? council?.escalation
      if (e?.messageId === undefined || e.answeredAt !== undefined || !drawn.has(e.messageId)) continue
      // A help with no advice: its summary only restates the question; who could not answer instead.
      const noAdvice = help !== undefined && council === undefined && help.advices.length === 0
      const unanswered = noAdvice ? unansweredOf(help, props.agents, t) : []
      asked.set(e.messageId, {
        channelId: channel.id, turnId: turn.id, messageId: m.id, questionMessageId: e.messageId, question: e.question,
        ...(e.summary === undefined || noAdvice ? {} : { summary: e.summary }),
        ...(unanswered.length === 0 ? {} : { unanswered }),
        kind: council?.escalation === undefined ? 'help' : 'council',
      })
    }
  }

  const cardsOf = (messageId: string): ThreadCard[] =>
    props.cards.filter(card => card.channelId === channel.id && card.messageId === messageId)
  // A card asked here without a message (a personal note's card, in its person's lane alone, #195):
  // after the thread, once, by date; never in the team channel it was born in (its channelId is the lane).
  const loose = [...props.cards.filter(card => card.channelId === channel.id && card.messageId === undefined)]
    .sort((a, b) => (a.requestedAt < b.requestedAt ? -1 : a.requestedAt > b.requestedAt ? 1 : 0))

  return (
    <section className="mndt-thread" aria-label={channel.kind === 'solo' ? t('lane') : `# ${channel.title || channel.name}`}>
      <div className="mndt-thread-feed" data-testid="chat-thread" ref={feed} onScroll={followed}>
        {error === undefined ? undefined : <p role="alert" className="mndt-error mndt-error-banner">{t('unreadable', { reason: error })}</p>}
        {props.cardsError === undefined ? undefined : (
          <p role="alert" className="mndt-error mndt-error-banner">{t('cardsUnreadable', { reason: props.cardsError })}</p>
        )}
        {thread === undefined ? (
          error === undefined ? <p className="mndt-hint">{t('loading')}</p> : undefined
        ) : thread.length === 0 ? (
          web && channel.kind === 'solo' && props.arrival !== undefined ? (
            <LaneWelcome
              agents={props.agents.filter(a => channel.agents.includes(a.id) && a.retiredAt === undefined)}
              arrival={props.arrival}
              onAgent={(handle) => { setSeed({ text: `@${handle} `, at: Date.now() }) }}
              t={t}
            />
          ) : web && channel.kind === 'direct' ? (
            // A direct has no agent to add: its agents are those every participant may use (the core's).
            <p className="mw-feed-empty" data-testid="chat-empty">{t('directEmpty')}</p>
          ) : web && channel.kind !== 'solo' && !props.agents.some(a => channel.agents.includes(a.id) && a.retiredAt === undefined) ? (
            // A new channel no agent reads says so, with the gesture when the person may add one:
            // never a silent channel where a question waits for an answer that cannot come.
            <ChannelWelcome addable={props.arrival?.addable} t={t} />
          ) : <p className={web ? 'mw-feed-empty' : 'mndt-hint'} data-testid="chat-empty">{web ? t('emptyChannel') : t('empty')}</p>
        ) : web ? thread.map((m, index) => {
          const place = placeOf(thread[index - 1], m)
          return (
            <div key={m.id} className="mw-feed-item">
              {place.newDay ? <DaySeparator at={m.createdAt} /> : undefined}
              <WebMessage
                message={m}
                staleAfterFailure={turnFailedFor(m, thread)}
                noticed={noticedBy(m, thread, t)}
                header={place.header}
                agents={byAgent}
                cards={cardsOf(m.id)}
                canDecide={props.canDecide}
                onDecide={props.onDecide}
                onRemove={removeOf(m)}
                onPending={props.onPending}
                names={props.names}
                mounted={props.mounted}
                isOwner={props.isOwner}
                offered={props.offered}
                channel={channel}
                onAnswer={answer}
                asks={asked.get(m.id)}
                askedIds={asked}
                canAnswer={props.canAnswer}
                you={props.you}
                t={t}
              />
            </div>
          )
        }) : thread.map(m => (
          <MessageView
            key={m.id}
            message={m}
            onRemove={removeOf(m)}
            agents={byAgent}
            cards={cardsOf(m.id)}
            canDecide={props.canDecide}
            onDecide={props.onDecide}
            openTrace={props.openTrace}
            channel={channel}
            isOwner={props.isOwner}
            t={t}
          />
        ))}
        {loose.length === 0 ? undefined : (
          <div className={web ? 'mw-feed-item' : 'mndt-post-cards'} data-testid="loose-cards">
            {loose.map(card => (web ? (
              <WebCard
                key={card.id}
                card={card}
                canDecide={card.canDecide ?? props.canDecide}
                onDecide={props.onDecide}
                names={props.names}
                mounted={props.mounted}
                isOwner={props.isOwner}
                offered={props.offered}
                channel={channel}
                agents={byAgent}
                t={t}
              />
            ) : (
              <CardView
                key={card.id}
                card={card}
                canDecide={card.canDecide ?? props.canDecide}
                onDecide={props.onDecide}
                channel={channel}
                agents={byAgent}
                isOwner={props.isOwner}
                t={t}
              />
            )))}
          </div>
        )}
      </div>
      {channel.kind === 'direct' && channel.members.length < 2 ? (
        // Everyone else left: the conversation stays readable, nobody is left to write to.
        <p className="mw-feed-empty" data-testid="direct-alone">{t('directAlone')}</p>
      ) : <Composer chat={chat} channel={channel} agents={props.agents} onPosted={posted} t={t} look={props.look} seed={latestSeed} />}
    </section>
  )
}

/** What an empty lane says to whoever arrives: their team channels, the cards waiting on them. */
export interface LaneArrival {
  readonly channels: readonly { readonly id: string; readonly label: string }[]
  readonly onChannel: (id: string) => void
  readonly pending: number
  readonly onPending: () => void
  /** The agents the person may add to their lane in one click (owners and admins), and how. */
  readonly addable?: {
    readonly agents: readonly ChatAgent[]
    readonly onAdd: (agentId: string) => Promise<string | undefined>
  } | undefined
}

/**
 * An empty lane, as a first screen: what the lane is, one click per agent to start a message to it
 * (the composer takes « @handle »), the team channels open to the person, the cards waiting on them.
 * Nothing is invented: an agent, a channel or a card is shown only when the workspace serves it.
 */
function LaneWelcome(props: {
  readonly agents: readonly ChatAgent[]
  readonly arrival: LaneArrival
  readonly onAgent: (handle: string) => void
  readonly t: ChatTranslate
}): ReactNode {
  const { arrival, t } = props
  // A refused addition is said to the person, never dropped.
  const [addError, setAddError] = useState<string | undefined>(undefined)
  return (
    <div className="mw-welcome" data-testid="lane-welcome">
      <p className="mw-welcome-title">{t('laneWelcomeTitle')}</p>
      <p className="mw-welcome-text">{t('laneWelcomeText')}</p>
      {props.agents.length === 0 && arrival.addable !== undefined && arrival.addable.agents.length > 0 ? (
        // The person can add one: a gesture, not a sentence sending them to themselves.
        <>
          <p className="mw-welcome-text">{t('laneWelcomeAddAgent')}</p>
          <div className="mw-pills" role="group" aria-label={t('laneWelcomeAddAgent')} data-testid="lane-add-agents">
            {arrival.addable.agents.map(a => (
              <button
                key={a.id}
                type="button"
                className="mw-pill"
                aria-label={t('pillAddAgent', { handle: a.handle })}
                onClick={() => { setAddError(undefined); void arrival.addable?.onAdd(a.id).then(setAddError) }}
              >
                @{a.handle}
              </button>
            ))}
          </div>
          {addError === undefined ? undefined : <p role="alert" className="mw-ctx-error">{addError}</p>}
        </>
      ) : props.agents.length === 0 ? <p className="mw-welcome-text">{t('laneWelcomeNoAgent')}</p> : (
        <div className="mw-pills" role="group" aria-label={t('laneWelcomeAsk')}>
          {props.agents.map(a => (
            <button key={a.id} type="button" className="mw-pill" onClick={() => { props.onAgent(a.handle) }} aria-label={t('laneWelcomeAskOne', { handle: a.handle })}>
              @{a.handle}
            </button>
          ))}
        </div>
      )}
      {arrival.channels.length === 0 ? <p className="mw-welcome-text" data-testid="welcome-no-channel">{t('laneWelcomeNoChannel')}</p> : (
        <>
          <p className="mw-welcome-text">{t('laneWelcomeChannels')}</p>
          <div className="mw-pills" role="group" aria-label={t('laneWelcomeChannels')}>
            {arrival.channels.map(c => (
              <button key={c.id} type="button" className="mw-pill" onClick={() => { arrival.onChannel(c.id) }}># {c.label}</button>
            ))}
          </div>
        </>
      )}
      {arrival.pending === 0 ? undefined : (
        <button type="button" className="mw-ctx-link" onClick={arrival.onPending} data-testid="welcome-pending">
          {t(arrival.pending === 1 ? 'laneWelcomePendingOne' : 'laneWelcomePendingMany', { n: arrival.pending })}
        </button>
      )}
    </div>
  )
}

/** A team channel that no agent reads yet: said, and one pill per agent for whoever may add one. */
function ChannelWelcome(props: { readonly addable?: LaneArrival['addable']; readonly t: ChatTranslate }): ReactNode {
  const { addable, t } = props
  const [addError, setAddError] = useState<string | undefined>(undefined)
  return (
    <div className="mw-welcome" data-testid="channel-welcome">
      {addable !== undefined && addable.agents.length > 0 ? (
        <>
          <p className="mw-welcome-text">{t('channelWelcomeAddAgent')}</p>
          <div className="mw-pills" role="group" aria-label={t('channelWelcomeAddAgent')} data-testid="channel-add-agents">
            {addable.agents.map(a => (
              <button
                key={a.id}
                type="button"
                className="mw-pill"
                aria-label={t('pillAddAgent', { handle: a.handle })}
                onClick={() => { setAddError(undefined); void addable.onAdd(a.id).then(setAddError) }}
              >
                @{a.handle}
              </button>
            ))}
          </div>
          {addError === undefined ? undefined : <p role="alert" className="mw-ctx-error">{addError}</p>}
        </>
      ) : <p className="mw-welcome-text">{t('channelWelcomeNoAgent')}</p>}
    </div>
  )
}

/**
 * @param help - a help with no advice. @param agents - the space's agents. @param t - the copy.
 * @returns one sentence per peer who could not answer, its category in words when served.
 */
function unansweredOf(help: TurnHelp, agents: readonly ChatAgent[], t: ChatTranslate): readonly string[] {
  return help.skipped.flatMap((k) => {
    const handle = agents.find(a => a.id === k.agentId)?.handle
    if (handle === undefined) return []
    const why = endWordOf(k.reasonKind, t)
    return [why === undefined ? t('helpPeerCouldNotAnswer', { handle }) : t('helpPeerCouldNotAnswerWhy', { handle, why })]
  })
}

/**
 * @param m - a message. @param thread - its thread.
 * @returns whether it is the LAST answer of an agent to a message whose turn for that agent then
 * failed: what it announced will not happen. Its earlier answers to the same message stay as they are.
 */
function turnFailedFor(m: ChatMessage, thread: readonly ChatMessage[]): boolean {
  if (m.author.kind !== 'agent' || m.replyTo === undefined) return false
  const agentId = m.author.agentId
  const asking = thread.find(other => other.id === m.replyTo)
  if (!(asking?.turns ?? []).some(turn => turn.agentId === agentId && turn.status === 'failed')) return false
  const answers = thread.filter(other => other.replyTo === m.replyTo && other.author.kind === 'agent' && other.author.agentId === agentId)
  return answers[answers.length - 1]?.id === m.id
}

/* ------------------------------------------------------------------ the composer */

/**
 * Write to the channel; `@` offers this channel's agents. Enter sends, Shift+Enter breaks the line.
 * A refusal (rights, empty text) is shown with the Host's reason; the text stays.
 */
function Composer(props: {
  readonly chat: ChatFace
  readonly channel: ChatChannel
  readonly agents: readonly ChatAgent[]
  readonly onPosted: (message: ChatMessage) => void
  readonly t: ChatTranslate
  readonly look?: 'mndt-web' | undefined
  /** A text to start from, put in by one click elsewhere (a new `at` each time). */
  readonly seed?: { readonly text: string; readonly at: number } | undefined
}): ReactNode {
  const { chat, channel, t } = props
  const [text, setText] = useState('')
  const seededAt = useRef<number | undefined>(undefined)
  // The text as it is now, for a seed applied once per click without depending on every keystroke.
  const current = useRef('')
  current.current = text
  useEffect(() => {
    const seed = props.seed
    if (seed === undefined || seed.at === seededAt.current) return
    seededAt.current = seed.at
    // A draft already begun is kept: the mention goes in front of it, never twice.
    const mention = seed.text.trim()
    const draft = current.current
    const already = draft.split(/\s+/u).includes(mention)
    const next = already ? draft : `${seed.text}${draft}`
    const at = already ? next.length : seed.text.length
    setText(next)
    setCaret(at)
    requestAnimationFrame(() => {
      box.current?.focus()
      box.current?.setSelectionRange(at, at)
    })
  }, [props.seed])
  const [caret, setCaret] = useState(0)
  const [active, setActive] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const box = useRef<HTMLTextAreaElement | null>(null)
  const query: MentionQuery | null = mentionAt(text, caret)
  const choices = query === null ? [] : mentionChoices(query, channel.agents, props.agents)

  const pick = (handle: string): void => {
    if (query === null) return
    const next = completeMention(text, query, caret, handle)
    setText(next.text)
    setCaret(next.caret)
    setActive(0)
    requestAnimationFrame(() => {
      box.current?.focus()
      box.current?.setSelectionRange(next.caret, next.caret)
    })
  }
  const send = async (): Promise<void> => {
    if (!text.trim() || busy) return
    setBusy(true)
    try {
      props.onPosted(await chat.post(channel.id, text))
      setText('')
      setCaret(0)
      setError(undefined)
    } catch (failure) {
      setError(reasonOf(failure, t))
    }
    setBusy(false)
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (choices.length > 0) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setActive(i => (i + 1) % choices.length); return }
      if (event.key === 'ArrowUp') { event.preventDefault(); setActive(i => (i - 1 + choices.length) % choices.length); return }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const chosen = choices[active] ?? choices[0]
        if (chosen) pick(chosen.handle)
        return
      }
      if (event.key === 'Escape') { event.preventDefault(); setCaret(0); return }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  const mentions = choices.length === 0 ? undefined : (
    <ul className="mndt-mention-list" role="listbox" aria-label={t('mentionHint')} data-testid="chat-mentions">
      {choices.map((a, i) => (
        <li
          key={a.id}
          role="option"
          aria-selected={i === active}
          className="mndt-mention"
          onMouseDown={(event) => { event.preventDefault(); pick(a.handle) }}
        >
          <b>@{a.handle}</b>{' '}
          <span className="mndt-hint">{a.name}{routeDown(a) ? ` · ${t('agentRouteDown')}` : ''}</span>
        </li>
      ))}
    </ul>
  )

  if (props.look === 'mndt-web') {
    // The channel's agents, as the composer offers them: the mode line and the placeholder say who reads.
    const here = props.agents.filter(a => channel.agents.includes(a.id) && a.retiredAt === undefined)
    const label = channel.kind === 'solo'
      ? t('writeToAgents')
      : here.length === 1
        ? t('noteOrMentionOne', { name: here[0]?.handle ?? '' })
        : here.length > 1 ? t('noteOrMentionMany') : t('writeNote')
    const people = channel.members.length
    return (
      <div className="mw-composer" data-testid="chat-composer">
        <div className="mw-composer-inner">
          <p className="mw-composer-mode" data-testid="channel-mode">
            {channel.kind === 'solo' ? (
              <>
                <b>{t('laneMode')}</b>{' '}
                {here.length === 0 ? t('laneNoAgent') : t('laneAgents')}
              </>
            ) : (
              <>
                <b>{channel.kind === 'direct' ? t('directKind') : `# ${channel.title || channel.name}`}</b>{' '}
                {here.length === 0
                  ? t(people === 1 ? 'visibleOneNoAgent' : 'visibleManyNoAgent', { n: people })
                  : `${t('visiblePeopleAgents', {
                    people: people === 1 ? t('onePerson') : t('nPeople', { n: people }),
                    agents: here.length === 1 ? t('oneAgent') : t('nAgents', { n: here.length }),
                  })} ${here.length === 1 ? t('agentOnMention', { name: here[0]?.handle ?? '' }) : t('agentsOnMention')} ${t('cardByPerson')}`}
              </>
            )}
          </p>
          {mentions}
          <div className="mw-composer-row">
            <textarea
              ref={box}
              className="mw-composer-input"
              aria-label={label}
              placeholder={label}
              rows={1}
              value={text}
              onChange={(event) => { setText(event.target.value); setCaret(event.target.selectionStart); setActive(0) }}
              onSelect={(event) => { setCaret(event.currentTarget.selectionStart) }}
              onKeyDown={onKey}
            />
            <button type="button" className="mw-primary" disabled={!text.trim() || busy} onClick={() => { void send() }}>
              {t('post')}
            </button>
          </div>
          {error === undefined ? undefined : <p role="alert" className="mw-composer-error">{error}</p>}
        </div>
      </div>
    )
  }

  return (
    <div className="mndt-composer" data-testid="chat-composer">
      <div className="mndt-composer-frame">
        {channel.agents.length === 0 ? (
          <span className="mndt-composer-note" data-testid="chat-no-agent">{t('noAgentHere')}</span>
        ) : (
          <span className="mndt-composer-note">{t('notADecision')}</span>
        )}
        {mentions}
        <textarea
          ref={box}
          className="mndt-input mndt-composer-input"
          aria-label={t('composer')}
          placeholder={t('composerPlaceholder')}
          rows={2}
          value={text}
          onChange={(event) => { setText(event.target.value); setCaret(event.target.selectionStart); setActive(0) }}
          onSelect={(event) => { setCaret(event.currentTarget.selectionStart) }}
          onKeyDown={onKey}
        />
        {error === undefined ? undefined : <span role="alert" className="mndt-error">{error}</span>}
        <div className="mndt-composer-actions">
          <button type="button" className="mndt-button" data-tone="primary" disabled={!text.trim() || busy} onClick={() => { void send() }}>
            {busy ? t('sending') : t('send')}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ the agents */

/**
 * The channel's agents: model, what they spent this month against their ceiling; and adding a
 * declared agent to the channel, as a colleague. The Host decides who may (a refusal is shown).
 */
export function ChannelAgents(props: {
  readonly channel: ChatChannel
  readonly agents: readonly ChatAgent[]
  readonly t: ChatTranslate
  /** Add an agent to the channel; resolves to the Host's reason when refused. */
  readonly onAdd?: ((agentId: string) => Promise<string | undefined>) | undefined
}): ReactNode {
  const { channel, t } = props
  const here = props.agents.filter(a => channel.agents.includes(a.id))
  const addable = props.agents.filter(a => !channel.agents.includes(a.id) && a.retiredAt === undefined)
  const [choice, setChoice] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const add = async (): Promise<void> => {
    if (!choice || busy || props.onAdd === undefined) return
    setBusy(true)
    const refused = await props.onAdd(choice)
    setBusy(false)
    setError(refused)
    if (refused === undefined) setChoice('')
  }
  return (
    <div className="mndt-context-block" data-testid="chat-agents">
      <h3 className="mndt-context-title">{t('agents')}</h3>
      {here.length === 0 ? <p className="mndt-hint">{t('agentNone')}</p> : (
        <ul className="mndt-plain-list">
          {here.map(a => (
            <li key={a.id} data-testid="chat-agent">
              <b>@{a.handle}</b> {a.name}
              <span className="mndt-hint" style={{ display: 'block' }}>{t('agentModel', { provider: a.provider, model: a.model })}</span>
              <span className="mndt-hint" style={{ display: 'block' }} data-testid="chat-agent-month">
                {t('agentMonth', { spent: euros(a.eurThisMonth ?? 0), ceiling: euros(a.eurPerMonth) })}
              </span>
            </li>
          ))}
        </ul>
      )}
      {props.onAdd === undefined || addable.length === 0 ? undefined : (
        <form className="mndt-row" onSubmit={(event) => { event.preventDefault(); void add() }} data-testid="chat-agent-add">
          <select className="mndt-input" aria-label={t('addAgent')} value={choice} onChange={(event) => { setChoice(event.target.value) }}>
            <option value="">{t('chooseAgent')}</option>
            {addable.map(a => <option key={a.id} value={a.id}>@{a.handle} · {a.name}</option>)}
          </select>
          <button type="submit" className="mndt-button" disabled={!choice || busy}>{t('add')}</button>
        </form>
      )}
      {error === undefined ? undefined : <span role="alert" className="mndt-error">{error}</span>}
    </div>
  )
}
