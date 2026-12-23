/**
 * The team channels of lot 1: their list with creation from one field, a channel's thread read
 * every two seconds through `?since=`, drawn by the team's feed (TeamFeed.tsx) in both pages, the
 * composer with `@` completion, the cards a turn asked for,
 * and the channel's agents with what they spent this month.
 *
 * Everything shown is what the workbench served: who may write, which agents a message mentions,
 * whether a turn runs or is refused, what it cost. A message never decides anything; a card is
 * decided only through its button. A refusal is shown with the Host's reason, never as emptiness.
 */
import { noticedBy } from './notice.ts'
import { routeDown } from './agentRoute.ts'
import type { TurnHelp } from './help.tsx'
import { endWordOf } from './turnReason.ts'
import { helpOf } from './help.tsx'
import { councilOf } from './council.tsx'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { CardState, ChatAgent, ChatChannel, ChatFace, ChatMessage, ChatTurn, MountedConnector, OfferedModel, OpenEscalation } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'
import type { DecideOptions } from './face.ts'
import type { ApprovalRow } from './face.ts'
import type { Role } from './roles.tsx'
import { completeMention, mentionAt, mentionChoices } from './mention.ts'
import type { MentionQuery } from './mention.ts'
import { isHostDown } from './hostDown.ts'
import { mergeThread, settledTurns } from './thread.ts'
import { euros } from './format.ts'
import { DaySeparator, WebCard, WebMessage, WebTurn, placeOf } from './TeamFeed.tsx'
import type { TurnTrace } from './TeamFeed.tsx'
import { TurnTraceLine, traceStepsOf } from './turnTrace.tsx'

export { euros } from './format.ts'

/** Whether a card carries a date to place it by. */
/**
 * @param card - a card as served. @returns where it was asked (`askedIn`), when served whole; undefined
 * otherwise (another reader, the message or the access gone: the core serves nothing).
 */
export function askedInOf(card: ThreadCard): { readonly channelId: string; readonly messageId: string } | undefined {
  const raw = card.askedIn
  if (typeof raw !== 'object' || raw === null) return undefined
  const { channelId, messageId } = raw as { channelId?: unknown; messageId?: unknown }
  return typeof channelId === 'string' && channelId !== '' && typeof messageId === 'string' && messageId !== ''
    ? { channelId, messageId }
    : undefined
}

function dated(card: ThreadCard): boolean {
  return typeof card.requestedAt === 'string' && card.requestedAt !== ''
}

/** A card's date for sorting: an undated one first. */
function dateOf(card: ThreadCard): string {
  return dated(card) ? card.requestedAt : ''
}

/** How often the thread is read again, in milliseconds. */
export const POLL_MS = 2000

/** How close to the bottom, in pixels, the reader still follows the newest message. */
const FOLLOW_PX = 80

/** A card a turn asked for: the approval, with where it was asked and, once decided, by whom. */
export interface ThreadCard extends ApprovalRow {
  /** Where a personal card was asked, served to its person alone (read through `askedInOf`). */
  readonly askedIn?: unknown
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
  /** What a propose_role card proposes (B6), read through `roleProposalOf`. */
  readonly roleProposal?: unknown
  /** What a propose_context card proposes (`{ text, baseVersion }`, #109), read through `contextProposalOf`. */
  readonly contextProposal?: unknown
  /** What a propose_memory card proposes to remember (tenth jump), read through `memoryProposalOf`. */
  readonly memoryProposal?: unknown
  /** What a propose_connection card proposes (`{ connector, action }`), read through `connectionProposalOf`. */
  readonly connectionProposal?: unknown
  /** Whether this reader may validate it, and why not, as the core says. */
  readonly canApprove?: unknown
  readonly refusedBecause?: unknown
  /** The mission that asked for it, when one did. */
  readonly missionId?: string
  /** The agent whose turn asked for it, when one did. */
  readonly requestedByAgent?: { readonly id: string; readonly handle: string; readonly name?: string }
}

/**
 * The core's bound on a message (packages/host/mndt/src/connections/mask.ts, MAX_MASKED_LENGTH, compared
 * to the text's `length` at api.ts:821, in UTF-16 code units: an emoji counts two): a longer text is refused here,
 * before anything is sent.
 */
export const MAX_MESSAGE_LENGTH = 64 * 1024

/**
 * What to say of a refusal.
 * @param error - a thrown value.
 * @param t - the channels' copy.
 * @returns the Host's reason, or the page's own sentence for a refused right.
 */
export function reasonOf(error: unknown, t: ChatTranslate): string {
  // A 403 says the reader's role: the Host's English sentence is replaced by the page's own.
  if (error instanceof ChatRefusal && error.status === 403) return t('forbidden')
  // The author's keys could not be opened (A1, 11/12): the message is refused, its text never sent back.
  if (error instanceof ChatRefusal && error.code === 'vault-unavailable') return t('vaultUnavailable')
  // Over the core's bound (64 KiB, #207): fixed words, never the text echoed; the composer keeps it.
  if (error instanceof ChatRefusal && error.code === 'message-too-long') return t('messageTooLong')
  // A direct: a mention of an agent outside what every participant may use (contrat-directs-coeur §1).
  if (error instanceof ChatRefusal && error.code === 'agent-not-callable') return t('agentNotCallable')
  // The API names a connector that is not mounted in English: said in the page's words.
  if (error instanceof ChatRefusal && error.status === 400 && error.message.startsWith('connector not mounted: ')) {
    return t('connNotMounted', { names: error.message.slice('connector not mounted: '.length) })
  }
  if (isHostDown(error)) return t('hostDown')
  // The core's conflicts that say what to do (409): their own fixed words (C on #211).
  if (error instanceof ChatRefusal && error.code === 'too-many-skills') return t('skillTooMany')
  if (error instanceof ChatRefusal && error.code === 'skill-changed') return t('skillChanged')
  if (error instanceof ChatRefusal && error.code === 'schedule-running') return t('scheduleAlreadyRunning')
  // What a direct may not hold (a card, a task, a note beyond its people's): said, never the generic refusal.
  if (error instanceof ChatRefusal && error.code === 'not-in-direct') return t('notInDirect')
  // Over the core's bound without its code (a body limit answering first): the same fixed words.
  if (error instanceof ChatRefusal && error.status === 413) return t('messageTooLong')
  // Any other refusal: fixed words, never the core's sentence (it may name a person or a handle; C on #211).
  return t('actionRefused')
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
  /** Where the page follows its turns: each turn's trace (the advanced page; the team page asks for none). */
  readonly trace?: TurnTrace | undefined
  /** Why the cards could not be read: said in the thread, never shown as « no card ». */
  readonly cardsError?: string | undefined
  /** The reader's e-mail: their own messages offer « Delete ». */
  readonly you?: string | undefined
  /** A turn ended: what it asked for (cards, spending) is now on the Host. */
  readonly onSettled?: (() => void) | undefined
  readonly t: ChatTranslate
  /** For tests: how often to read again. */
  readonly pollMs?: number
  /** The team's names by lower-case address. */
  readonly names?: Readonly<Record<string, string>> | undefined
  /** Open À traiter, where the waiting cards are. */
  readonly onPending?: (() => void) | undefined
  /** The connectors mounted, for a card that proposes an agent. */
  readonly mounted?: readonly MountedConnector[] | undefined
  /** Whether the reader owns the team. */
  readonly isOwner?: boolean | undefined
  /** Whether the reader's answer to an agent counts (workflows.write). */
  readonly canAnswer?: boolean | undefined
  /**
   * A channel where people do not write (the agents' space, B7): its fixed label, the fixed line in
   * place of the composer, and what the page puts under each message. No gesture of writing.
   */
  readonly closed?: {
    readonly label: string
    readonly says: string
    readonly foot: (message: ChatMessage) => ReactNode
  } | undefined
  /** A text to put in the composer from elsewhere (the panel's « Demander à @agent »). */
  readonly seed?: { readonly text: string; readonly at: number } | undefined
  /** An empty lane's welcome: the team channels open to the person, the cards waiting. */
  readonly arrival?: LaneArrival | undefined
  /** The models the core offers, for a card that proposes an agent. */
  readonly offered?: readonly OfferedModel[] | undefined
  /** The tenant's roles (B6), for the cards that propose or name one. */
  readonly roles?: readonly Role[] | undefined
  /** For tests: how often an unfolded trace of a running turn is read again. */
  readonly tracePollMs?: number
  /** Open a card waiting in the reader's lane (« Une carte t'attend dans Ma lane »). */
  readonly onAskedCard?: ((card: ThreadCard) => void) | undefined
  /** A card to bring into view once the thread is drawn (opened from where it was asked). */
  readonly focusCard?: { readonly id: string; readonly at: number } | undefined
}): ReactNode {
  const { chat, channel, t } = props
  const [thread, setThread] = useState<readonly ChatMessage[] | undefined>(undefined)
  // A text the lane's welcome puts in the composer (« @assistant »): a new one each click.
  const [seed, setSeed] = useState<{ readonly text: string; readonly at: number } | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const cursor = useRef<string | undefined>(undefined)
  // The feed follows the newest message while the reader is at the bottom; scrolled up, it stays put.
  const feed = useRef<HTMLDivElement>(null)
  // A card opened from where it was asked: brought into view and focused once it is drawn.
  const focusAt = props.focusCard?.at
  const focusId = props.focusCard?.id
  useEffect(() => {
    if (focusId === undefined || thread === undefined) return
    // Matched by attribute, never by a selector built from a served id.
    const node = [...(feed.current?.querySelectorAll<HTMLElement>('[data-card-id]') ?? [])].find(n => n.dataset.cardId === focusId)
    if (node === undefined) return
    if (!node.hasAttribute('tabindex')) node.setAttribute('tabindex', '-1')
    node.scrollIntoView?.({ block: 'center' })
    node.focus({ preventScroll: true })
  }, [focusId, focusAt, thread, props.cards])
  const atBottom = useRef(true)
  // What is shown, read by the poll to tell which turns a page brings to an end.
  const shown = useRef<readonly ChatMessage[]>([])
  const onSettled = useRef(props.onSettled)
  onSettled.current = props.onSettled
  // The history beyond the first page (§D): whether older messages remain, and what reading them gave.
  const [more, setMore] = useState(false)
  const [olderState, setOlderState] = useState<'idle' | 'reading' | 'unreadable'>('idle')
  // Before older messages come in above: how far the reader stood from the thread's end, kept after.
  const anchor = useRef<number | undefined>(undefined)
  // The oldest message of the pages read (the first, then each older one): the cursor of the next older
  // page and the bound of what is shown. Never moved by a read of changes, which can bring back an old
  // message edited or deleted outside the pages read: shown before its page, it would hide the gap.
  const oldestLoaded = useRef<{ readonly id: string; readonly createdAt: string } | undefined>(undefined)
  // Which thread is shown now: its channel, for its reader. An answer asked for another is dropped.
  const shownThread = `${channel.id}\u0000${props.you ?? ''}`
  const shownChannel = useRef(shownThread)
  shownChannel.current = shownThread
  // After older messages: the newest of them takes the focus, and how many came is said once.
  const [loaded, setLoaded] = useState<{ readonly n: number; readonly focus: string } | undefined>(undefined)
  // Changes of messages older than the pages read, set aside while an older page is on its way: that
  // page was read before them, so they are played again over it (a deletion never undone by the page).
  const setAside = useRef<ChatMessage[] | undefined>(undefined)
  // The traces unfolded, by turn: held by the thread, so a line moving under its answer stays unfolded.
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set())
  const byAgent = useMemo(() => new Map(props.agents.map(a => [a.id, a])), [props.agents])
  // Every note the reader may read, for a proposed move's text; absent on a face without the memory.
  const readNotes = useMemo(() => {
    const memory = chat.memory?.bind(chat)
    return memory === undefined ? undefined : () => memory({})
  }, [chat])

  useEffect(() => {
    let live = true
    cursor.current = undefined
    atBottom.current = true
    shown.current = []
    setThread(undefined)
    setError(undefined)
    setMore(false)
    setOlderState('idle')
    setLoaded(undefined)
    setUnfolded(new Set())
    anchor.current = undefined
    oldestLoaded.current = undefined
    setAside.current = undefined
    // Not yet past the pages read: everything older than them waits for its page.
    const inWindow = (m: ChatMessage): boolean => {
      const bound = oldestLoaded.current
      // By its date alone, its millisecond included: a new message in the bound's own millisecond is shown,
      // whatever its id; merging by id keeps it once.
      return bound === undefined || m.createdAt >= bound.createdAt
    }
    const read = async (): Promise<void> => {
      try {
        const since = cursor.current
        const first = since === undefined
        const page = since === undefined
          ? await chat.messages(channel.id)
          : await chat.changes(channel.id, since)
        if (!live) return
        if (first) {
          // Older messages before the first page: as the core says (it always does), never guessed.
          setMore(chat.older !== undefined && page.more === true)
          const head = mergeThread([], page.messages)[0]
          oldestLoaded.current = head === undefined ? undefined : { id: head.id, createdAt: head.createdAt }
        }
        cursor.current = page.cursor
        const brought = first ? page.messages : page.messages.filter(inWindow)
        if (!first && setAside.current !== undefined) setAside.current.push(...page.messages.filter(m => !inWindow(m)))
        const ended = settledTurns(shown.current, brought)
        shown.current = mergeThread(shown.current, brought)
        setThread(held => mergeThread(held ?? [], brought))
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
  }, [chat, channel.id, props.pollMs, props.you])

  const last = thread === undefined || thread.length === 0 ? undefined : thread[thread.length - 1]
  const lastSeen = last === undefined ? '' : `${last.id}:${last.updatedAt}:${String(props.cards.length)}`
  useEffect(() => {
    const box = feed.current
    if (box !== null && atBottom.current) box.scrollTop = box.scrollHeight
  }, [lastSeen])

  // Older messages came in above: the reader stays on what they were reading, nothing jumps.
  useLayoutEffect(() => {
    const box = feed.current
    if (box === null || anchor.current === undefined) return
    box.scrollTop = box.scrollHeight - anchor.current
    anchor.current = undefined
  }, [thread])

  const readOlder = async (): Promise<void> => {
    const head = oldestLoaded.current
    if (chat.older === undefined || head === undefined || olderState === 'reading') return
    const asked = shownThread
    setOlderState('reading')
    // Emptied while the page is read: the next count is then a change, said even when it is the same.
    setLoaded(undefined)
    setAside.current = []
    try {
      const page = await chat.older(channel.id, head.id)
      // Another channel, or another reader, is shown now: this page is not its own, nor is anything it would set.
      if (shownChannel.current !== asked || oldestLoaded.current !== head) return
      const box = feed.current
      if (box !== null) anchor.current = box.scrollHeight - box.scrollTop
      const ordered = mergeThread([], page.messages)
      const oldest = ordered[0]
      if (oldest !== undefined) oldestLoaded.current = { id: oldest.id, createdAt: oldest.createdAt }
      // What changed while the page was on its way, played again over it (the later version wins); only
      // within its dates: an older one comes up to date with its own page, never shown before it.
      const replayed = oldest === undefined ? [] : (setAside.current ?? []).filter(m => m.createdAt >= oldest.createdAt)
      setAside.current = undefined
      const landed = mergeThread(page.messages, replayed)
      shown.current = mergeThread(landed, shown.current)
      setThread(held => mergeThread(landed, held ?? []))
      setMore(page.more)
      setOlderState('idle')
      const newest = ordered.at(-1)
      if (newest !== undefined) setLoaded({ n: ordered.length, focus: newest.id })
    } catch {
      if (shownChannel.current !== asked) return
      setAside.current = undefined
      setOlderState('unreadable')
    }
  }

  // The newest older message takes the focus, without moving the reading (the anchor already holds it).
  useEffect(() => {
    if (loaded === undefined) return
    const item = [...feed.current?.querySelectorAll<HTMLElement>('[data-testid="chat-message"]') ?? []]
      .find(node => node.getAttribute('data-id') === loaded.focus)
    if (item === undefined) return
    if (!item.hasAttribute('tabindex')) item.setAttribute('tabindex', '-1')
    item.focus({ preventScroll: true })
  }, [loaded])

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
    if (text.length > MAX_MESSAGE_LENGTH) return t('messageTooLong')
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

  // Each turn's trace, under its agent's answer when the answer is in the thread; else under the turn's line.
  const byMessage = new Map((thread ?? []).map(m => [m.id, m]))
  const answerTraces = new Map<string, { readonly messageId: string; readonly turn: ChatTurn }>()
  const answered = new Set<string>()
  const moved = new Set<string>()
  for (const m of thread ?? []) {
    if (m.author.kind !== 'agent' || m.replyTo === undefined || m.deletedAt !== undefined) continue
    const asking = byMessage.get(m.replyTo)
    const agentId = m.author.agentId
    const turn = (asking?.turns ?? []).filter(turn => turn.agentId === agentId && !answered.has(turn.id)).at(-1)
    if (asking === undefined || turn === undefined) continue
    answerTraces.set(m.id, { messageId: asking.id, turn })
    answered.add(turn.id)
    // One detail per turn: a finished turn whose trace is shown under the answer has its line there too.
    if (turn.status === 'done' && chat.turnTrace !== undefined && traceStepsOf(turn) > 0) moved.add(turn.id)
  }
  const traceOf = (messageId: string, turn: ChatTurn): ReactNode => (
    <TurnTraceLine
      chat={chat} channelId={channel.id} messageId={messageId} turn={turn} pollMs={props.tracePollMs} t={t}
      open={unfolded.has(turn.id)}
      onOpen={(open) => {
        setUnfolded((now) => {
          const next = new Set(now)
          if (open) next.add(turn.id)
          else next.delete(turn.id)
          return next
        })
      }}
    />
  )

  // Under the answer a personal card was asked from, for its person alone (the core serves askedIn to
  // them only): one line while the card waits, gone once it is decided.
  const waitingFrom = (messageId: string): ThreadCard[] => props.onAskedCard === undefined ? [] : props.cards.filter((card) => {
    const asked = askedInOf(card)
    return asked !== undefined && asked.channelId === channel.id && asked.messageId === messageId && card.channelId !== channel.id
      && (card.state === undefined || card.state === 'pending')
  })
  // The older trace link, told whether the new trace is served: then it stays for older turns only.
  const traceFace = props.trace === undefined ? undefined : { ...props.trace, served: chat.turnTrace !== undefined }
  const cardsOf = (messageId: string): ThreadCard[] =>
    props.cards.filter(card => card.channelId === channel.id && card.messageId === messageId)
  const drawnIds = new Set((thread ?? []).map(m => m.id))
  const oldest = thread?.[0]?.createdAt
  // A card asked here without a message (a personal note's card, in its person's lane alone, #195):
  // an item of the thread at its date, like a message, right after what came before it; never pinned
  // under the thread, never in the team channel it was born in (its channelId is the lane).
  // So is a card whose message is not on the page read (C on α): at its date, until its message comes,
  // then under it, never twice. The screen reads the last 200 messages, and older ones on « Messages
  // plus anciens » (§D): a decided card older than all those read is not shown, as its message is not,
  // and joins it when it comes; a pending one stays in sight, since it still asks something of the reader.
  const loose = [...props.cards.filter((card) => {
    if (card.channelId !== channel.id) return false
    if (card.messageId === undefined) return true
    if (drawnIds.has(card.messageId)) return false
    const pending = (card.state ?? 'pending') === 'pending'
    return pending || oldest === undefined || !dated(card) || card.requestedAt >= oldest
  })].sort((a, b) => (dateOf(a) < dateOf(b) ? -1 : dateOf(a) > dateOf(b) ? 1 : 0))
  const looseCard = (card: ThreadCard): ReactNode => (
    <div key={card.id} className="mw-feed-item" data-testid="loose-card">
      <WebCard
        card={card}
        you={props.you}
        canDecide={card.canDecide ?? props.canDecide}
        onDecide={props.onDecide}
        names={props.names}
        mounted={props.mounted}
        isOwner={props.isOwner}
        offered={props.offered}
        roles={props.roles}
        channel={channel}
        agents={byAgent}
        inThread
        readNotes={readNotes}
        t={t}
      />
    </div>
  )
  // Each loose card after the last message it does not precede; those older than the whole thread first,
  // and a card without a date at the head (it has no place in time; it is never dropped).
  const looseBefore = (next: ChatMessage | undefined, m: ChatMessage | undefined): ThreadCard[] =>
    loose.filter(card => (m === undefined
      ? !dated(card) || next === undefined || card.requestedAt < next.createdAt
      : dated(card) && card.requestedAt >= m.createdAt && (next === undefined || card.requestedAt < next.createdAt)))

  return (
    <section className="mndt-thread" aria-label={props.closed?.label ?? (channel.kind === 'solo' ? t('lane') : `# ${channel.title || channel.name}`)}>
      {/* Kept mounted, its text changed when older messages come: polite, never a second status of the thread. */}
      <p className="mw-visually-hidden" aria-live="polite" data-testid="older-loaded">
        {loaded === undefined ? '' : loaded.n === 1 ? t('olderLoadedOne') : t('olderLoadedMany', { n: String(loaded.n) })}
      </p>
      <div className="mndt-thread-feed" data-testid="chat-thread" ref={feed} onScroll={followed}>
        {error === undefined ? undefined : <p role="alert" className="mndt-error mndt-error-banner">{t('unreadable', { reason: error })}</p>}
        {props.cardsError === undefined ? undefined : (
          <p role="alert" className="mndt-error mndt-error-banner">{t('cardsUnreadable', { reason: props.cardsError })}</p>
        )}
        {olderState === 'unreadable' ? <p role="alert" className="mndt-error mndt-error-banner" data-testid="older-unreadable">{t('olderUnreadable')}</p> : undefined}
        {!more || thread === undefined || thread.length === 0 ? undefined : (
          <p className="mw-older">
            <button type="button" className="mw-secondary" data-testid="older-messages" disabled={olderState === 'reading'} onClick={() => { void readOlder() }}>
              {t('olderMessages')}
            </button>
          </p>
        )}
        {thread === undefined ? (
          error === undefined ? <p className="mndt-hint">{t('loading')}</p> : undefined
        ) : thread.length === 0 ? (
          channel.kind === 'solo' && props.arrival !== undefined ? (
            <LaneWelcome
              agents={props.agents.filter(a => channel.agents.includes(a.id) && a.retiredAt === undefined)}
              arrival={props.arrival}
              onAgent={(handle) => { setSeed({ text: `@${handle} `, at: Date.now() }) }}
              t={t}
            />
          ) : channel.kind === 'direct' ? (
            // A direct has no agent to add: its agents are those every participant may use (the core's).
            <p className="mw-feed-empty" data-testid="chat-empty">{t('directEmpty')}</p>
          ) : props.closed === undefined && channel.kind !== 'solo' && !props.agents.some(a => channel.agents.includes(a.id) && a.retiredAt === undefined) ? (
            // A new channel no agent reads says so, with the gesture when the person may add one:
            // never a silent channel where a question waits for an answer that cannot come.
            <ChannelWelcome addable={props.arrival?.addable} t={t} />
          ) : <p className="mw-feed-empty" data-testid="chat-empty">{t('emptyChannel')}</p>
        ) : thread.map((m, index) => {
          const place = placeOf(thread[index - 1], m)
          return (
            <Fragment key={m.id}>
              {index === 0 ? looseBefore(m, undefined).map(looseCard) : undefined}
              <div className="mw-feed-item">
                {place.newDay ? <DaySeparator at={m.createdAt} /> : undefined}
                <WebMessage
                  message={m}
                  inThread
                  foot={props.closed?.foot(m)}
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
                  roles={props.roles}
                  channel={channel}
                  readNotes={readNotes}
                  onAnswer={answer}
                  asks={asked.get(m.id)}
                  askedIds={asked}
                  canAnswer={props.canAnswer}
                  you={props.you}
                  trace={traceFace}
                  answerTrace={(() => {
                    const of = answerTraces.get(m.id)
                    if (of === undefined) return undefined
                    if (!moved.has(of.turn.id)) return traceOf(of.messageId, of.turn)
                    const asker = byMessage.get(of.messageId)
                    return (
                      <>
                        <WebTurn
                          turn={of.turn} agent={byAgent.get(of.turn.agentId)} agents={byAgent}
                          noticed={asker === undefined ? undefined : noticedBy(asker, thread, t)}
                          trace={traceFace} withSteps={false} t={t}
                        />
                        {traceOf(of.messageId, of.turn)}
                      </>
                    )
                  })()}
                  moved={moved}
                  turnTrace={turn => (answered.has(turn.id) ? undefined : traceOf(m.id, turn))}
                  t={t}
                />
                {waitingFrom(m.id).map(card => (
                  <p key={card.id} className="mw-ctx-small mw-asked-in" data-testid="asked-in">
                    {t('askedInWaiting')}
                    {' '}
                    <button type="button" className="mw-ctx-link" onClick={() => { props.onAskedCard?.(card) }}>
                      {t('askedInOpen')}
                    </button>
                  </p>
                ))}
              </div>
              {looseBefore(thread[index + 1], m).map(looseCard)}
            </Fragment>
          )
        })}
        {/* No message yet: the cards alone, by date. */}
        {thread !== undefined && thread.length === 0 ? loose.map(looseCard) : undefined}
      </div>
      {props.closed !== undefined ? (
        <p className="mw-ctx-muted" data-testid="thread-closed">{props.closed.says}</p>
      ) : channel.kind === 'direct' && channel.members.length < 2 ? (
        // Everyone else left: the conversation stays readable, nobody is left to write to.
        <p className="mw-feed-empty" data-testid="direct-alone">{t('directAlone')}</p>
      ) : <Composer chat={chat} channel={channel} agents={props.agents} onPosted={posted} t={t} seed={latestSeed} />}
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
    // Over the core's bound: said at once, nothing sent; the composer keeps the text to shorten it.
    if (text.length > MAX_MESSAGE_LENGTH) {
      setError(t('messageTooLong'))
      return
    }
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
