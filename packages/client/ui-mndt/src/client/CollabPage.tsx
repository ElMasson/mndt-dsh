/**
 * The collaboration space.
 *
 * Slack gives the shape, not the subject: a left list of channels, a structured
 * feed, a context panel, and a composer that launches work instead of chatting.
 * A channel is a perimeter of responsibility (the team, one mandate, the system),
 * every post is typed, and the approval card is the only place a decision is made.
 */
import { DomainsScreen, catalogueOf } from './domains.tsx'
import { ConnectionsContext, ConnectionsScreen, TeamConnectionsScreen, connectionsOf, refusalOf as connectionRefusal, teamConnectionsOf } from './connections.tsx'
import type { Connection, ConnectionsReach } from './connections.tsx'
import { MemoryScreen, NOTE_TEXT_MAX } from './memory.tsx'
import { MandateRuns } from './mandateRuns.tsx'
import { RolesScreen, rolesOf } from './roles.tsx'
import type { Role } from './roles.tsx'
import { scheduleRowOf } from './schedule.tsx'
import { MachineScreen, machinesServed } from './machine.tsx'
import { AgentsSpaceScreen, agentsSpaceOf, isAgentsKind } from './agentsSpace.tsx'
import { channelWritesOf, withReadWrites } from './channelContext.tsx'
import { ScheduledScreen } from './scheduledScreen.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { DecideOptions, MemberRow, MndtFace, SearchRow } from './face.ts'
import { ChatRefusal } from './chat.ts'
import type { AgentInput, ChatAgent, ChatChannel, ChatFace, ChatSkill, CoordinationChange, MountedConnector, OfferedModel, OpenEscalation, SkillWritten } from './chat.ts'
import { chatEnglish } from './chatLocales.ts'
import type { ChatKey, ChatTranslate } from './chatLocales.ts'
import { ChannelAgents, ChannelList, ChannelThread, euros, MAX_MESSAGE_LENGTH, reasonOf } from './ChannelView.tsx'
import { TeamShell } from './TeamShell.tsx'
import { TeamContext } from './TeamContext.tsx'
import { ADMIN_CEILING_EUR, TeamAgentForm, modelsOf } from './TeamAgentForm.tsx'
import { TeamAgentSheet } from './TeamAgentSheet.tsx'
import { SkillsSection } from './skills.tsx'
import { WebCard, awaitsReader, originOf, shownName } from './TeamFeed.tsx'
import { DirectHead, NewDirectScreen, channelLabel, directLabel, directLimitOf, directRefusal, shownChannels } from './directs.tsx'
import type { IconName } from './Icons.tsx'
import type { MndtKey } from './locales.ts'
import { Icon } from './Icons.tsx'
import type { DocumentsFace } from './documents.ts'
import type { TeamPlace } from './TeamShell.tsx'
import { isHostDown } from './hostDown.ts'
import type { ThreadCard } from './ChannelView.tsx'
import { renderBrief } from './markdown.tsx'
import { PendingQuestion } from './pendingQuestion.tsx'
import { translate } from './locales.ts'
import type { MndtTranslate } from './locales.ts'

import {
  MISSION_KINDS, channelsOf, clockOf, dayOf, feedOf, humansOf, sentenceOf, subjectLabel, timeOf, word,
} from './feed.ts'
import type { Channel, CollabState, Post, SearchHit } from './feed.ts'

/**
 * What the page says of a failure: the workspace down, or that it refused. Never the core's sentence nor
 * an exception's message (the core's `error` may carry an address, a path or a model's name).
 * @param failure - what was thrown. @param t - the page's copy.
 */
function pageRefusal(failure: unknown, t: MndtTranslate): string {
  return isHostDown(failure) ? t('ui.l-espace-ne-repond-pas') : t('ui.action-refusee')
}

/** How often the cards are read again while a channel is open, in milliseconds. */
export const CARDS_MS = 10000

/**
 * @param members - the space's members as read. @param you - the reader.
 * @returns true when the list holds the reader and nobody else (an empty list, or one without the
 * reader, is never « alone »: `every` on nothing is true).
 */
export function aloneIn(members: readonly MemberRow[] | undefined, you: string): boolean {
  const me = you.trim().toLowerCase()
  if (members === undefined || members.length === 0 || me === '') return false
  const subjects = members.map(m => m.subject.trim().toLowerCase())
  return subjects.includes(me) && subjects.every(s => s === me)
}

/** What the page shows while the workspace could not be read: nothing, and no right to act. */
const UNREAD_STATE: CollabState = {
  you: '', canWrite: false, canAdmin: false, missions: [], briefs: [], approvals: [], memories: [], mandates: [], events: [], members: [],
}

/** @param props - the face the Host exposes. */
export interface CollabPageProps {
  readonly api: MndtFace
  /** The locale seat; the page falls back to French when it is absent. */
  readonly t?: MndtTranslate
  /** The team channels of lot 1; absent where they are not served. */
  readonly chat?: ChatFace | undefined
  /** The channels' copy (namespace `mndt.chat`). */
  readonly tc?: ChatTranslate | undefined
  /** Open a turn's DSH session, where this workstation can show it (the advanced page). */
  readonly openTrace?: ((sessionId: string) => void) | undefined
  /**
   * Draw the page in the team screen's frame, as mndt-web does (top bar, one navigation): the
   * standalone team page. Without it the page keeps its own channel rail, inside the DSH shell.
   */
  readonly team?: TeamFrame | undefined
  /** A channel's documents (the team frame); absent, the section says « Bientôt ». */
  readonly documents?: DocumentsFace | undefined
}

/**
 * @param message - the core's sentence refusing a decision. @param t - the copy.
 * @returns it in the page's words where the sentence is known (#82), else as served.
 */
export function decisionRefusal(message: string, t: ChatTranslate): string {
  const taken = /the handle @(\S+) is taken/u.exec(message)
  if (taken !== null) return t('agentHandleTaken', { handle: taken[1] ?? '' })
  if (message.includes('only the owner gives an agent a ceiling above')) return t('proposeAgentOwnerOnly', { max: ADMIN_CEILING_EUR })
  const unmounted = /connector not mounted: (.+)$/u.exec(message)
  if (unmounted !== null) return t('connNotMounted', { names: unmounted[1] ?? '' })
  const model = /model not offered: (.+)$/u.exec(message)
  if (model !== null) return t('proposeAgentModelGone', { model: model[1] ?? '' })
  if (message.includes('approve it from a screen that shows the whole proposal')) return t('proposeAgentUnreadable')
  // Any other refusal: fixed words, never the core's sentence (it may name a person or a handle; C on #211).
  return t('actionRefused')
}

/**
 * @param failure - a refusal of the agents route. @param t - the copy.
 * @returns it in the page's words where the core's sentence is known, else as served.
 */
function agentRefusal(failure: unknown, t: ChatTranslate): string {
  if (failure instanceof ChatRefusal) {
    if (failure.code === 'too-many-skills') return t('skillTooMany')
    if (failure.code === 'unknown-agent') return t('agentGone')
    if (failure.code === 'unknown-skill') return t('skillUnknown')
    const taken = /^the handle @(\S+) is taken$/u.exec(failure.message)
    if (failure.status === 409 && taken !== null) return t('agentHandleTaken', { handle: taken[1] ?? '' })
    if (failure.message.startsWith('only the owner raises the ceiling')) return t('agentOnlyOwnerRaises')
    if (failure.message.startsWith('a handle is a slug')) return t('agentHandleShape')
  }
  return reasonOf(failure, t)
}

/** @param before - the agent as the sheet opened on it. @param now - as it is now. @returns whether it changed meanwhile. */
function agentChanged(before: ChatAgent, now: ChatAgent): boolean {
  return before.name !== now.name || before.provider !== now.provider || before.model !== now.model
    || (before.instructions ?? '') !== (now.instructions ?? '') || before.eurPerMonth !== now.eurPerMonth
    || [...before.connectors].sort().join(',') !== [...now.connectors].sort().join(',')
    || [...(before.skills ?? [])].sort().join(',') !== [...(now.skills ?? [])].sort().join(',')
}

/** The memory's columns, one per scope the core keeps (there is no company scope to show). */
const MEMORY_COLUMNS: readonly { readonly scope: string; readonly icon: IconName; readonly title: MndtKey; readonly help: MndtKey }[] = [
  { scope: 'user', icon: 'Lock', title: 'shell.memory-user', help: 'shell.memory-user-help' },
  { scope: 'team', icon: 'Users', title: 'shell.memory-team', help: 'shell.memory-team-help' },
  { scope: 'mission', icon: 'Boxes', title: 'shell.memory-mission', help: 'shell.memory-mission-help' },
]

/** The kinds of note the core records, as the screen names them. */
const MEMORY_KINDS: Readonly<Record<string, MndtKey>> = {
  fact: 'shell.memory-kind-fact',
  decision: 'shell.memory-kind-decision',
  preference: 'shell.memory-kind-preference',
}

/**
 * @param failure - a refusal of the coordination route. @param t - the copy.
 * @returns it in the page's words where the core's sentence is known, else as served.
 */
const COORDINATION_CODES: Readonly<Record<string, ChatKey>> = {
  'not-member': 'coordNotMember',
  'same-agent': 'coordTwoAgents',
  'same-model': 'coordSameModel',
  'too-few-workers': 'coordWorkersCount',
  'too-many-workers': 'coordWorkersCount',
  'synthesizer-is-worker': 'coordSynthNotWorker',
  'budget-out-of-range': 'coordBudgetMax',
  'unknown-mode': 'coordModeUnknown',
  'missing-fields': 'coordMissingFields',
  'too-few-members': 'councilTooFew',
  'too-many-members': 'councilTooFew',
  'synthesizer-is-member': 'councilSynthIsMember',
  'unknown-decision': 'councilUnknownDecision',
}

export function coordinationRefusal(failure: unknown, t: ChatTranslate): string {
  if (failure instanceof ChatRefusal) {
    if (failure.status === 404) return t('coordNotServed')
    // The core's codes (A1, #100) first; a code the page does not know falls back on the sentence.
    const word = failure.code === undefined ? undefined : COORDINATION_CODES[failure.code]
    if (word !== undefined) return t(word)
    // The core's sentences (A1, #84), said in the page's words.
    if (failure.message.includes('must run another model')) return t('coordSameModel')
    if (failure.message.includes('must both be active agents of this channel')) return t('coordNotActive')
    if (failure.message.includes('must be two agents')) return t('coordTwoAgents')
    if (failure.message.startsWith('mode is solo')) return t('coordModeUnknown')
    if (failure.message.includes('has 2 to 4 distinct workers')) return t('coordWorkersCount')
    if (failure.message.includes('must all be active agents of this channel')) return t('coordParallelNotActive')
    if (failure.message.includes('the synthesizer is not one of the workers')) return t('coordSynthNotWorker')
    if (failure.message.includes('costs 5 € at most')) return t('coordBudgetMax')
    if (failure.message.startsWith('parallel-synthesis needs workers')) return t('coordParallelNeeds')
  }
  return reasonOf(failure, t)
}

/** The page's views, « Nouveau message » (B5) included. */
type PageView = View | 'direct-new'

/** @param kind - a note's kind as served. @returns its label; an unknown kind is a « Note ». */
function kindOf(kind: string): MndtKey {
  return Object.hasOwn(MEMORY_KINDS, kind) ? MEMORY_KINDS[kind] ?? 'shell.memory-kind-other' : 'shell.memory-kind-other'
}

/** What the team frame knows beyond the page state. */
export interface TeamFrame {
  /** The organisation, where its name is served. */
  readonly org?: { readonly name: string; readonly env?: string | undefined } | undefined
  /** The person's name, where it is served. */
  readonly name?: string | undefined
  /** Where the full DSH interface is (« Mode avancé »), for whom the gateway gives the shell (`/me.shell`). */
  readonly advancedHref?: string | undefined
  /** The team's names by lower-case address, where they are served. */
  readonly names?: Readonly<Record<string, string>> | undefined
  /** Whether the person owns the team: missions and automations are theirs alone (#63). */
  readonly owner?: boolean | undefined
}

/** The views of the page: the legacy feed, a team channel, and the places of the team frame. */
type View = 'channel' | 'chat' | 'activity' | 'automations' | 'admin' | 'pending' | 'memory' | 'channels' | 'agents' | 'scheduled' | 'machine' | 'settings' | 'domains' | 'connections' | 'team-connections' | 'agents-space'

export { awaitsReader } from './TeamFeed.tsx'

export function CollabPage({ api, t = translate, chat, tc = chatEnglish, openTrace, team, documents }: CollabPageProps) {
  const [state, setState] = useState<CollabState | undefined>(undefined)
  // Whether the space's members were read: « seul » is said on a list read, never on one that failed.
  const [membersRead, setMembersRead] = useState<'read' | 'failed' | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  // Why the page could not be read, apart from a refused gesture: the activity says it too (R-17),
  // a refusal stays in the one banner where the gesture was made.
  const [unread, setUnread] = useState<string | undefined>(undefined)
  const [channelId, setChannelId] = useState('team')
  // The team frame starts on its own place (the lane, once read), never on the old feed: otherwise the
  // owner's first landing would be taken for a request of the old feed and moved to Tâches planifiées.
  // The thread first, in both pages; the advanced page shows its missions' channel only when the
  // workstation serves no team channel to read (no chat face, none served, or the read refused).
  const [view, setView] = useState<PageView>(team === undefined && chat === undefined ? 'channel' : 'chat')
  // Whether the missions' channel on screen is the page's own fallback (no team channel readable),
  // so a read that succeeds later brings the person back to the thread; any move of theirs since
  // (another view, another channel) makes it their choice, and a later read leaves it alone.
  const fallback = useRef<'none' | 'set' | 'shown'>('none')
  const fallBack = (): void => {
    setView((held) => {
      if (held !== 'chat') return held
      fallback.current = 'set'
      return 'channel'
    })
  }
  useEffect(() => {
    // The render that shows the fallback marks it shown; the next move (view or channel) is the person's.
    if (fallback.current === 'set') fallback.current = 'shown'
    else if (fallback.current === 'shown') fallback.current = 'none'
  }, [view, channelId])
  // On a narrow screen the channel's context opens over the page (the team frame only).
  const [contextOpen, setContextOpen] = useState(false)
  // Team channels (lot 1): what the workbench serves, or why it could not be read.
  const [servedChannels, setChatChannels] = useState<readonly ChatChannel[] | undefined>(undefined)
  // Messages directs (B5), on the team page. The face always has the methods (httpChat): whether the core
  // opens directs is asked, through GET /directs/limits. Only a limit read turns them on; a 404, a refusal
  // or an unreadable body leaves every direct out (absence is refusal).
  const directsAsked = team !== undefined && chat?.openDirect !== undefined && chat.directLimits !== undefined
  const [directMax, setDirectMax] = useState<number | undefined>(undefined)
  const directsOn = directsAsked && directMax !== undefined
  // Every list, label and view of the page reads this one: a direct never reaches a path that did not ask for it.
  const chatChannels = useMemo(
    () => (servedChannels === undefined ? undefined : shownChannels(servedChannels, directsOn, state?.you)),
    [servedChannels, directsOn, state?.you],
  )
  const [chatAgents, setChatAgents] = useState<readonly ChatAgent[]>([])
  const [chatError, setChatError] = useState<string | undefined>(undefined)
  const [chatId, setChatId] = useState<string | undefined>(undefined)
  // A card opened from where it was asked (« Une carte t'attend dans Ma lane »): its lane, then the card.
  const [focusCard, setFocusCard] = useState<{ readonly id: string; readonly at: number } | undefined>(undefined)
  const openAskedCard = (card: { readonly id: string; readonly channelId?: string }): void => {
    if (card.channelId === undefined) return
    setChatId(card.channelId)
    setView('chat')
    setFocusCard({ id: card.id, at: Date.now() })
  }
  const [busy, setBusy] = useState<string | undefined>(undefined)
  const [openBriefs, setOpenBriefs] = useState<ReadonlySet<string>>(new Set())
  const [prompt, setPrompt] = useState('')
  const [kind, setKind] = useState('custom')
  const [share, setShare] = useState(false)
  const [launching, setLaunching] = useState(false)
  const [activityFilter, setActivityFilter] = useState<'all' | 'humans' | 'agents' | 'me'>('all')
  const [activityChannel, setActivityChannel] = useState('all')
  const [search, setSearch] = useState<string | undefined>(undefined)
  const [searchIndex, setSearchIndex] = useState(0)
  const [serverHits, setServerHits] = useState<readonly SearchRow[]>([])
  // The core searched without the memory: its notes are missing from the hits, and that is said.
  const [searchMemoryOff, setSearchMemoryOff] = useState(false)

  useEffect(() => {
    const needle = (search ?? '').trim()
    if (needle.length < 2) {
      setServerHits([])
      setSearchMemoryOff(false)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      api.search(needle)
        .then((answer) => {
          if (cancelled) return
          setServerHits(answer.hits)
          setSearchMemoryOff(answer.memoryUnavailable)
        })
        .catch(() => {
          if (cancelled) return
          setServerHits([])
          setSearchMemoryOff(false)
        })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [search, api])
  const [seen, setSeen] = useState<Record<string, string>>({})

  const load = useCallback(async () => {
    try {
      let membersFailed = false
      const [next, members] = await Promise.all([
        api.state(),
        api.members().catch(() => { membersFailed = true; return [] as readonly MemberRow[] }),
      ])
      setState({ ...next, members })
      setMembersRead(membersFailed ? 'failed' : 'read')
      setError(undefined)
      setUnread(undefined)
    } catch (failure) {
      setError(pageRefusal(failure, t))
      setUnread(pageRefusal(failure, t))
      // The page stays usable (rail, lane, activity): it opens on a state that holds nothing read,
      // and the banner says why. A later read replaces it.
      setState(held => held ?? UNREAD_STATE)
      setMembersRead(held => held ?? 'failed')
    }
  }, [api, t])

  useEffect(() => { void load() }, [load])

  // The thread's cards, decided ones included (who and when), read apart from the page state.
  const [chatCards, setChatCards] = useState<readonly ThreadCard[] | undefined>(undefined)
  // The agents' space (B7), held apart: never a channel of the lists, the selects or the labels.
  const [agentsSpace, setAgentsSpace] = useState<ChatChannel | undefined>(undefined)
  // The space no longer served while it is shown (withdrawn, or a second one served): back to the lane's place.
  useEffect(() => {
    if (view === 'agents-space' && agentsSpace === undefined) setView('chat')
  }, [view, agentsSpace])
  const [cardsError, setCardsError] = useState<string | undefined>(undefined)
  // The agents' open questions after their peers' help, across the reader's channels: À traiter.
  const [escalations, setEscalations] = useState<readonly OpenEscalation[]>([])
  const loadCards = useCallback(async () => {
    if (chat === undefined) return
    if (chat.escalations !== undefined) {
      // An older core without the route: nothing listed, the question still shows in its channel.
      void chat.escalations().then(setEscalations, () => { setEscalations([]) })
    }
    try {
      setChatCards(await chat.cards())
      setCardsError(undefined)
    } catch (failure) {
      setCardsError(reasonOf(failure, tc))
    }
  }, [chat, tc])

  // The first read of the channels decides the arrival: the person's own lane, where the team's
  // conversations with its agents start, rather than the legacy feed. Later reads change nothing.
  const arrived = useRef(false)
  // The connectors mounted on the workbench, read with the channels for the team frame's pills.
  // `absent`: the route is not served here, and nothing is marked « non branché » for that.
  const [mounted, setMounted] = useState<readonly MountedConnector[] | 'absent' | undefined>(undefined)
  const [mountedError, setMountedError] = useState<string | undefined>(undefined)
  // The models the core offers (#82); undefined while unknown or not served.
  const [offered, setOffered] = useState<readonly OfferedModel[] | undefined>(undefined)
  const loadOffered = useCallback(async () => {
    if (team === undefined || chat?.models === undefined) return
    try {
      setOffered(await chat.models())
    } catch {
      setOffered(undefined)
    }
  }, [team, chat])
  const loadMounted = useCallback(async () => {
    if (team === undefined || chat?.mounted === undefined) return
    try {
      setMounted(await chat.mounted())
      setMountedError(undefined)
    } catch (failure) {
      if (failure instanceof ChatRefusal && failure.status === 404) setMounted('absent')
      else setMountedError(reasonOf(failure, tc))
    }
  }, [team, chat, tc])

  // When the page last changed a channel: a read that left before it brings back an older state.
  const lastWrite = useRef(0)
  const loadChat = useCallback(async () => {
    if (chat === undefined) return
    void loadCards()
    void loadMounted()
    void loadOffered()
    const started = Date.now()
    try {
      const [channels, agents] = await Promise.all([chat.channels(), chat.agents()])
      // A read that left before the page's last change would undo what is shown of it.
      // One filter at the source: the agents' space is shown by its own screen alone, on the team page.
      if (started >= lastWrite.current) {
        setChatChannels(channels.filter(c => !isAgentsKind(c)))
        setAgentsSpace(team === undefined ? undefined : agentsSpaceOf(channels))
      }
      setChatAgents(agents)
      setChatError(undefined)
      if (!arrived.current) {
        arrived.current = true
        // The person lands in their lane, or else in their first team channel; on the team page with
        // neither, on the arrival screen that says so (never on a page of the advanced mode).
        const first = channels.find(c => c.kind === 'solo') ?? channels.find(c => !isAgentsKind(c))
        if (first !== undefined) setChatId(held => held ?? first.id)
        if (team !== undefined) setView(held => (held === 'channel' ? 'chat' : held))
        else if (first === undefined) fallBack()
        else if (fallback.current !== 'none') {
          fallback.current = 'none'
          setView(held => (held === 'channel' ? 'chat' : held))
        }
      }
    } catch (failure) {
      setChatError(reasonOf(failure, tc))
      if (!arrived.current && team === undefined) fallBack()
    }
  }, [chat, tc, loadCards, loadMounted, loadOffered])

  useEffect(() => {
    void loadChat()
    // The agents' spending moves with each turn: read the list again now and then.
    const timer = setInterval(() => { void loadChat() }, 30000)
    return () => { clearInterval(timer) }
  }, [loadChat])

  // A turn ended: its cards and the agents' spending are read at once, not at the next tick.
  const settled = useCallback((): void => {
    void load()
    void loadChat()
  }, [load, loadChat])

  useEffect(() => {
    if (view !== 'chat') return undefined
    // A card asked in another channel, or decided by someone else, still reaches the page.
    const timer = setInterval(() => { void load(); void loadCards() }, CARDS_MS)
    return () => { clearInterval(timer) }
  }, [view, load, loadCards])

  const createChat = useCallback(async (title: string): Promise<string | undefined> => {
    if (chat === undefined) return undefined
    try {
      // The Host derives the identifier from the title, with a free suffix if taken.
      const made = await chat.createChannel({ title })
      setChatChannels(held => [...(held ?? []), made])
      setChatId(made.id)
      setView('chat')
      return undefined
    } catch (failure) {
      return reasonOf(failure, tc)
    }
  }, [chat, tc])

  useEffect(() => {
    if (!directsAsked || chat.directLimits === undefined) return
    void chat.directLimits().then((raw) => { setDirectMax(directLimitOf(raw)) }, () => { setDirectMax(undefined) })
  }, [chat, directsAsked])
  // « Nouveau message », or « Ajouter » on a direct (its people already in, a new conversation).
  const [directDraft, setDirectDraft] = useState<{ readonly preset: readonly string[]; readonly widening: boolean }>(
    { preset: [], widening: false },
  )
  const openDirect = useCallback(async (members: readonly string[]): Promise<string | undefined> => {
    if (chat?.openDirect === undefined) return tc('directRefused')
    try {
      const made = await chat.openDirect(members)
      // The core answers the direct that already exists for exactly these people: never listed twice.
      setChatChannels(held => [...(held ?? []).filter(c => c.id !== made.id), made])
      setChatId(made.id)
      setView('chat')
      return undefined
    } catch (failure) {
      return directRefusal(failure, tc)
    }
  }, [chat, tc])
  const leaveDirect = useCallback(async (channelId: string): Promise<string | undefined> => {
    if (chat?.leaveChannel === undefined) return tc('directLeaveRefused')
    try {
      await chat.leaveChannel(channelId)
    } catch {
      return tc('directLeaveRefused')
    }
    setChatChannels(held => (held ?? []).filter(c => c.id !== channelId))
    const lane = chatChannels?.find(c => c.kind === 'solo')
    setChatId(lane?.id)
    setView('chat')
    return undefined
  }, [chat, chatChannels, tc])

  const addChatAgent = useCallback(async (agentId: string): Promise<string | undefined> => {
    if (chat === undefined || chatId === undefined) return undefined
    try {
      const next = await chat.addAgents(chatId, [agentId])
      setChatChannels(held => held?.map(c => (c.id === next.id ? withReadWrites(c, next) : c)))
      return undefined
    } catch (failure) {
      return reasonOf(failure, tc)
    }
  }, [chat, chatId, tc])

  // Owners and admins declare and change agents; the sheet open, if any.
  const canManageAgents = chat?.createAgent !== undefined && (state?.role === 'owner' || state?.role === 'admin')
  const [editing, setEditing] = useState<ChatAgent | 'new' | undefined>(undefined)
  // An agent's sheet opens on the agent as it is now, read again, not as the list last showed it.
  // Councils closed without naming their members: the space's spend, never an agent's (#119).
  const [unattributed, setUnattributed] = useState<number | undefined>(undefined)
  useEffect(() => {
    if (view !== 'agents' || chat?.unattributedEur === undefined) return
    void chat.unattributedEur().then(setUnattributed, () => { setUnattributed(undefined) })
  }, [view, chat])
  // The space's skills (lot 3), read with the Agents view; undefined while unknown or not served.
  const [skills, setSkills] = useState<readonly ChatSkill[] | undefined>(undefined)
  const loadSkills = useCallback(async () => {
    if (chat?.skills === undefined) return
    try {
      setSkills(await chat.skills())
    } catch {
      setSkills(undefined)
    }
  }, [chat])
  useEffect(() => { if (view === 'agents') void loadSkills() }, [view, loadSkills])
  /** @param work - a skill write. @returns its result, or its refusal in words (a change meanwhile said). */
  const writeSkill = useCallback(async (work: () => Promise<SkillWritten>): Promise<SkillWritten | string> => {
    try {
      const written = await work()
      void loadSkills()
      return written
    } catch (failure) {
      if (failure instanceof ChatRefusal && failure.code === 'skill-changed') {
        void loadSkills()
        return tc('skillChanged')
      }
      // The core's other codes (A1), said in French; an unknown code keeps the core's sentence.
      if (failure instanceof ChatRefusal && failure.code === 'missing-fields') return tc('skillMissing')
      if (failure instanceof ChatRefusal && failure.code === 'skill-too-long') return tc('skillTooLong')
      if (failure instanceof ChatRefusal && failure.code === 'skill-exists') return tc('skillExists')
      if (failure instanceof ChatRefusal && failure.code === 'unknown-skill') return tc('skillUnknown')
      return reasonOf(failure, tc)
    }
  }, [loadSkills, tc])
  // The agent whose readable sheet is open in the Agents view (lot 3), for everyone.
  const [viewing, setViewing] = useState<ChatAgent | undefined>(undefined)
  // Rôles des agents (B6): the catalogue, read for its screen and for the cards that propose or name
  // a role; undefined while unknown or not served (a proposal then offers « Refuser » only).
  // The face always has the method (httpChat); whether the core serves it is asked: only a catalogue
  // read shows the tile. A 404, a refusal or an unreadable body leaves it out (absence is refusal).
  const rolesAsked = team !== undefined && chat?.roles !== undefined
  const [roles, setRoles] = useState<readonly Role[] | undefined>(undefined)
  const rolesOn = roles !== undefined
  const loadRoles = useCallback(async (): Promise<void> => {
    if (!rolesAsked || chat.roles === undefined) return
    try {
      setRoles(rolesOf(await chat.roles()))
    } catch {
      setRoles(undefined)
    }
  }, [chat, rolesAsked])
  useEffect(() => { void loadRoles() }, [loadRoles])
  // Réglages → Rôles des agents: a pane of the settings, the role to open first when one is named.
  const [rolesPane, setRolesPane] = useState<{ readonly open: string | undefined } | undefined>(undefined)
  // Leaving the settings closes the pane: « Réglages » opens on its tiles again.
  useEffect(() => { if (view !== 'settings') setRolesPane(undefined) }, [view])
  const openAgent = useCallback(async (agent: ChatAgent): Promise<void> => {
    if (chat === undefined) return
    try {
      const fresh = (await chat.agents()).find(a => a.id === agent.id)
      setChatAgents(await chat.agents())
      setEditing(fresh ?? agent)
    } catch {
      setEditing(agent)
    }
  }, [chat])
  const saveAgent = useCallback(async (input: AgentInput): Promise<string | undefined> => {
    if (chat?.createAgent === undefined || chat.updateAgent === undefined || editing === undefined) return undefined
    try {
      if (editing === 'new') await chat.createAgent(input)
      else {
        // Someone may have changed the agent since the sheet opened: said, never overwritten.
        const now = (await chat.agents()).find(a => a.id === editing.id)
        if (now === undefined) return tc('agentGone')
        if (agentChanged(editing, now)) {
          setChatAgents(await chat.agents())
          return tc('agentChangedMeanwhile')
        }
        const { handle: _fixed, ...patch } = input
        await chat.updateAgent(editing.id, patch)
      }
      setEditing(undefined)
      setChatAgents(await chat.agents())
      return undefined
    } catch (failure) {
      return agentRefusal(failure, tc)
    }
  }, [chat, editing, tc])

  /** @param next - the channel as the Host returned it. */
  const replaceChannel = (next: ChatChannel): void => {
    lastWrite.current = Date.now()
    setChatChannels(held => held?.map(c => (c.id === next.id ? withReadWrites(c, next) : c)))
  }

  // The channel's coordination (#84): alone, or an author then a verifier.
  // A text the panel puts in the open channel's composer (« Demander à @agent »).
  const [composerSeed, setComposerSeed] = useState<{ readonly text: string; readonly at: number } | undefined>(undefined)
  // The channel's context (lot 3): written in place by owners and admins; a change made meanwhile is
  // said and the channel read again, never overwritten.
  const setChannelContext = useCallback(async (text: string, version: number): Promise<string | undefined> => {
    if (chat?.setContext === undefined || chatId === undefined) return undefined
    try {
      replaceChannel(await chat.setContext(chatId, { text, version }))
      return undefined
    } catch (failure) {
      if (failure instanceof ChatRefusal && (failure.code === 'context-changed' || failure.status === 409)) {
        const fresh = (await chat.channels().catch(() => [])).find(c => c.id === chatId)
        if (fresh !== undefined) replaceChannel(fresh)
        return tc('contextChanged')
      }
      if (failure instanceof ChatRefusal && failure.code === 'context-too-long') return tc('contextTooLong')
      return reasonOf(failure, tc)
    }
  }, [chat, chatId, tc])

  const setChannelCoordination = useCallback(async (change: CoordinationChange): Promise<string | undefined> => {
    if (chat?.setCoordination === undefined || chatId === undefined) return undefined
    try {
      replaceChannel(await chat.setCoordination(chatId, change))
      return undefined
    } catch (failure) {
      return coordinationRefusal(failure, tc)
    }
  }, [chat, chatId, tc])

  // One click puts an agent in the open channel or takes it out (the team frame's pills).
  const toggleChatAgent = useCallback(async (agentId: string, inChannel: boolean): Promise<string | undefined> => {
    if (chat === undefined || chatId === undefined) return undefined
    try {
      if (inChannel) replaceChannel(await chat.addAgents(chatId, [agentId]))
      else if (chat.removeAgents !== undefined) replaceChannel(await chat.removeAgents(chatId, [agentId]))
      return undefined
    } catch (failure) {
      return reasonOf(failure, tc)
    }
  }, [chat, chatId, tc])

  /**
   * One click adds a connector to the open channel or takes it out. The API sets the whole list and
   * has no concurrency check, so the list is built from the channel read again just before: a page
   * not yet refreshed never gives back a connector someone else took out. A list holding a connector
   * that is no longer mounted is refused whole by the API: the page says which one, in words.
   */
  const toggleChannelConnector = useCallback(async (server: string, inChannel: boolean): Promise<string | undefined> => {
    if (chat?.setConnectors === undefined || chatId === undefined) return undefined
    try {
      const fresh = (await chat.channels()).find(c => c.id === chatId)
      if (fresh === undefined) return tc('channelGone')
      replaceChannel(fresh)
      const next = inChannel
        ? [...new Set([...fresh.connectors, server])]
        : fresh.connectors.filter(s => s !== server)
      const served = mounted === undefined || mounted === 'absent' ? undefined : mounted
      const on = new Set(served === undefined ? next : served.filter(m => m.enabled).map(m => m.server))
      const stale = next.filter(s => !on.has(s))
      if (stale.length > 0) return tc('connRemoveFirst', { names: stale.join(', ') })
      replaceChannel(await chat.setConnectors(chatId, next))
      return undefined
    } catch (failure) {
      return reasonOf(failure, tc)
    }
  }, [chat, chatId, tc, mounted])

  // Every note the reader may read, for a proposed move's text in « À traiter ».
  const readNotes = useMemo(() => {
    const memory = chat?.memory?.bind(chat)
    return memory === undefined ? undefined : () => memory({})
  }, [chat])
  const decideCard = useCallback(async (id: string, decision: 'approved' | 'rejected', reason?: string, options?: DecideOptions): Promise<string | undefined> => {
    const outcome = await api.decide(id, decision, reason, options)
    if (outcome.ok) {
      void load()
      void loadCards()
      void loadRoles()
      // An approved proposal created an agent: the list is read again.
      if (decision === 'approved' && options?.showsProposal === true && chat !== undefined) void chat.agents().then(setChatAgents, () => undefined)
      return undefined
    }
    // A model or a connector gone since the card was drawn: both lists are read again, and the card
    // then offers « Refuser » only — no second try of what the core just refused.
    if (options?.showsProposal === true) {
      void loadOffered()
      void loadMounted()
      void loadRoles()
    }
    // A context changed since its proposal (#109): said, the channels read again so the card shows
    // the context as it is now, and offers « Refuser » only.
    if (outcome.code === 'context-changed') {
      void loadChat()
      return tc('proposeContextStale')
    }
    // A role changed since its proposal (409, contrat-roles-coeur §3): the roles are read again above,
    // and the card then offers « Refuser » only.
    if (outcome.code === 'role-changed') return tc('roleProposalStale')
    // Decided meanwhile (the core settles a connection card itself): fixed words, the cards read again.
    if (outcome.code === 'decided') {
      void loadCards()
      return tc('cardAlreadyDecided')
    }
    // A card that changes an agent's skills: the core's conflicts said in their own fixed words (C on #211).
    if (outcome.code === 'too-many-skills') return tc('skillTooMany')
    if (outcome.code === 'skill-changed') return tc('skillChanged')
    // A card a direct may not hold, refused again at approval (service.ts DIRECT_CARDS).
    if (outcome.code === 'not-in-direct') return tc('notInDirect')
    return decisionRefusal(outcome.error ?? decision, tc)
  }, [api, load, loadCards, chat, tc, loadOffered, loadMounted, loadChat, loadRoles])

  // Whether the instance serves computers (« Ordinateur des agents »): asked once; a 503 no-machines is « no ».
  const [machinesOn, setMachinesOn] = useState(false)
  // The tile shows only where the core serves the domains (tenth jump).
  const [domainsOn, setDomainsOn] = useState(false)
  useEffect(() => {
    if (chat?.domains === undefined || team?.owner !== true || view !== 'settings') return
    void chat.domains().then((raw) => { setDomainsOn(catalogueOf(raw) !== undefined) }, () => { setDomainsOn(false) })
  }, [chat, team?.owner, view])
  // The reader's connections, read again at each move of the page: « Mes connecteurs » shows for every
  // member only where the core serves them, and the thread's cards and turns read their rows (B2).
  const [connectionRows, setConnectionRows] = useState<readonly Connection[] | undefined>(undefined)
  const readConnections = useCallback(async (): Promise<void> => {
    if (chat?.connections === undefined || team === undefined) return
    try {
      setConnectionRows(connectionsOf(await chat.connections()))
    } catch {
      setConnectionRows(undefined)
    }
  }, [chat, team])
  useEffect(() => { void readConnections() }, [readConnections, view])
  const connectionsOn = connectionRows !== undefined
  // « Connexions de l'équipe » only where the core serves the grid to this reader (deciders): a refusal hides it.
  const [teamConnectionsOn, setTeamConnectionsOn] = useState(false)
  useEffect(() => {
    if (chat?.teamConnections === undefined || team === undefined || view !== 'settings') return
    void chat.teamConnections().then(
      (raw) => { setTeamConnectionsOn(teamConnectionsOf(raw) !== undefined) },
      () => { setTeamConnectionsOn(false) },
    )
  }, [chat, team, view])
  // The connector whose key field opens when a card or a turn leads to « Mes connecteurs ».
  const [connectionOpen, setConnectionOpen] = useState<string | undefined>(undefined)
  useEffect(() => { if (view !== 'connections') setConnectionOpen(undefined) }, [view])
  const connectionsReach = useMemo((): ConnectionsReach | undefined => {
    const face = chat
    if (face?.connections === undefined || team === undefined) return undefined
    // Absent route, absent gesture: the thread then offers no « Déconnecter ».
    const leave = face.disconnect?.bind(face)
    return {
      rows: connectionRows,
      open: (connector) => {
        setConnectionOpen(connector)
        setView('connections')
      },
      disconnect: leave === undefined ? undefined : async (connector) => {
        // The catalogue's label only: never the raw id, which may have come with the card.
        const label = connectionRows?.find(c => c.connector === connector)?.label ?? tc('proposeConnectionTitle')
        let refused: string | undefined
        try {
          await leave(connector)
        } catch (failure) {
          refused = connectionRefusal(failure, label, tc, 'disconnect')
        }
        await readConnections()
        // The core marks the card done once it sees the disconnection: its thread is read again.
        settled()
        return refused
      },
    }
  }, [chat, team, connectionRows, readConnections, settled, tc])
  // « Tâches planifiées » for the owner, and for any member who may read at least one task (the core
  // filters by reader); its automations stay the owner's.
  // The face always has the method (httpChat, every one forwarded): whether the core serves the tasks
  // is asked, for the owner too; a 404, a refusal or a body that is no list (httpChat refuses it,
  // `unreadable`) leaves them out (C, 11/12 and on #211).
  // undefined while asked: the legacy feed's redirection waits for the answer.
  const [schedulesServed, setSchedulesServed] = useState<boolean | undefined>(undefined)
  const [readsTasks, setReadsTasks] = useState(false)
  // Asked once per face: a new `team` object at each render of the host asks nothing again.
  const teamOn = team !== undefined
  useEffect(() => {
    if (!teamOn || chat?.schedules === undefined) return
    let live = true
    void chat.schedules({}).then(
      (rows) => {
        if (!live) return
        setSchedulesServed(Array.isArray(rows))
        setReadsTasks(Array.isArray(rows) && rows.some(row => scheduleRowOf(row) !== undefined))
      },
      () => { if (live) { setSchedulesServed(false); setReadsTasks(false) } },
    )
    return () => { live = false }
  }, [chat, teamOn])
  // The owner's screen also carries the missions and automations (the page's api): it stays theirs;
  // the tasks in it are shown only where the core served them. Anyone else: their readable tasks.
  const scheduledOn = team?.owner === true || (schedulesServed === true && readsTasks)
  // The open channel's writes (its context, its coordination), as the core says them in the channel it
  // serves (`can`, contrat-contexte-get, A3). Absent or malformed: no write is offered, nothing is asked
  // (C on #211: no probe that could write), no gesture deduced from a role.
  const openChannel = chatChannels?.find(c => c.id === chatId)
  const writesHere = openChannel === undefined ? undefined : channelWritesOf(openChannel)
  useEffect(() => {
    if (chat?.machine === undefined || team === undefined) return
    let live = true
    void machinesServed(chat).then((served) => { if (live) setMachinesOn(served) })
    return () => { live = false }
  }, [chat, team])
  // The old team feed is gone from the team frame (Stéphane, 27/11): whatever still asks for IT (the
  // legacy channel « team », from a click on an Activité event or the search) lands where its content
  // now lives: the owner's « Tâches planifiées » and its « Derniers passages »; anyone else, the lane.
  // Any other channel opens as it is.
  useEffect(() => {
    if (team === undefined || view !== 'channel' || channelId !== 'team') return
    // The tasks still asked: wait for the answer (a core without them lands in the lane).
    if (team.owner !== true && chat?.schedules !== undefined && schedulesServed === undefined) return
    setView(scheduledOn ? 'scheduled' : 'chat')
  }, [team, view, channelId, chat, schedulesServed, scheduledOn])

  type MemberRole = 'viewer' | 'operator' | 'admin' | 'owner'
  const MEMBER_ROLES: readonly MemberRole[] = ['viewer', 'operator', 'admin', 'owner']

  const [adminMembers, setAdminMembers] = useState<readonly MemberRow[] | undefined>(undefined)
  const [adminError, setAdminError] = useState<string | undefined>(undefined)
  const [adminNotice, setAdminNotice] = useState<string | undefined>(undefined)
  const [adminBusy, setAdminBusy] = useState<string | undefined>(undefined)
  const [grantEmail, setGrantEmail] = useState('')
  const [grantRole, setGrantRole] = useState<MemberRole>('viewer')
  // A role change waiting for its confirmation (a promotion to admin or owner, any demotion).
  type RoleChange = { readonly subject: string; readonly from?: MemberRole; readonly to: MemberRole }
  const [confirming, setConfirming] = useState<RoleChange | undefined>(undefined)
  const RANK: Readonly<Record<MemberRole, number>> = { viewer: 0, operator: 1, admin: 2, owner: 3 }
  const readerRole = MEMBER_ROLES.find(r => r === state?.role)
  // The owner gives every role; anyone else only the roles strictly below their own (the core
  // aligns: an admin never changes another admin). A reader whose role is not served: Lecteur only.
  const below = (role: MemberRole): boolean => readerRole === 'owner' || RANK[role] < RANK[readerRole ?? 'operator']
  const grantable = MEMBER_ROLES.filter(below)
  /** @param subject - a person of the table. @param role - their role. @returns whether this reader may change their line. */
  const canTouch = (subject: string, role: string): boolean => {
    const theirs = MEMBER_ROLES.find(r => r === role)
    return subject !== state?.you && theirs !== undefined && below(theirs)
  }
  // Where the roles come from (`/state.rolesFrom`, A1 #88): only « authority » lets the page change
  // one; « file » (grants.json, kept by the owner) and « local » (a solo station and its owner)
  // offer no button. An older Host without the field: a 503 `no-authority` (or, before the code,
  // an error starting « no team authority ») says the same. Any other 503 (`grants-unreadable`) and
  // the authority's 504 stay errors, said with their reason: the owner must see them.
  const [refusedForFile, setRefusedForFile] = useState(false)
  const rolesFrom: unknown = state?.rolesFrom
  // Closed by default: only « authority » offers buttons; an absent field offers them until a 503
  // no-authority (an older Host); any other value, known or not, shows the role file's note.
  const rolesFixed: 'file' | 'local' | undefined = rolesFrom === 'authority' ? undefined
    : rolesFrom === undefined ? (refusedForFile ? 'file' : undefined)
      : rolesFrom === 'local' ? 'local' : 'file'
  const rolesFromFile = rolesFixed !== undefined
  /** @param result - a refused grant or revoke. @returns whether it says the roles live in the file. */
  const noAuthority = (result: { readonly status?: number; readonly code?: string; readonly error?: string }): boolean =>
    result.status === 503 && (result.code === undefined ? (result.error ?? '').startsWith('no team authority') : result.code === 'no-authority')
  /** @param result - a refused grant or revoke. @returns its reason in fixed words, never the core's sentence. */
  const roleRefusal = (result: { readonly status?: number; readonly code?: string; readonly error?: string }): string =>
    result.status === 504 ? t('ui.autorite-sans-reponse')
      : result.code === 'grants-unreadable' ? t('ui.roles-illisibles')
        // The core's sentence for an address with accents or spaces; to read by its code once served.
        : (result.error ?? '').startsWith('subject must be a plain ASCII e-mail') ? t('ui.adresse-ascii')
          : t('ui.action-refusee')
  /** @param from - the role now, if any. @param to - the role chosen. @returns whether to ask first. */
  const asksFirst = (from: MemberRole | undefined, to: MemberRole): boolean =>
    to === 'admin' || to === 'owner' || (from !== undefined && RANK[to] < RANK[from])
  const [mandatePurpose, setMandatePurpose] = useState('')
  const [mandateDelegate, setMandateDelegate] = useState('')
  const [mandateUntil, setMandateUntil] = useState('')

  /** Read the grant table, which only an administrator can change. */
  const loadAdmin = useCallback(async () => {
    try {
      setAdminMembers(await api.members())
      setAdminError(undefined)
    } catch (failure) {
      setAdminError(pageRefusal(failure, t))
    }
  }, [api])

  useEffect(() => {
    if (view === 'admin' && adminMembers === undefined) void loadAdmin()
  }, [view, adminMembers, loadAdmin])

  /** @param subject - the person. @param role - the right to give. */
  const changeMemberRole = async (subject: string, role: MemberRole): Promise<void> => {
    setAdminBusy(`grant:${subject}`)
    setAdminError(undefined)
    try {
      const result = await api.grantMember(subject, role)
      if (!result.ok && noAuthority(result)) setRefusedForFile(true)
      else if (!result.ok) setAdminError(roleRefusal(result))
      else {
        setAdminNotice(`${subject} : ${role}`)
        setAdminMembers(await api.members())
      }
    } catch (failure) {
      setAdminError(pageRefusal(failure, t))
    } finally {
      setAdminBusy(undefined)
    }
  }

  const grantTypedMember = async (): Promise<void> => {
    const subject = grantEmail.trim()
    if (subject === '') return
    setAdminBusy('grant')
    setAdminError(undefined)
    setAdminNotice(undefined)
    try {
      const result = await api.grantMember(subject, grantRole)
      if (!result.ok && noAuthority(result)) setRefusedForFile(true)
      else if (!result.ok) setAdminError(roleRefusal(result))
      else {
        setAdminNotice(`${subject} : ${grantRole}`)
        setGrantEmail('')
        setAdminMembers(await api.members())
      }
    } catch (failure) {
      setAdminError(pageRefusal(failure, t))
    } finally {
      setAdminBusy(undefined)
    }
  }

  /** @param subject - the person to remove. */
  const revokeMemberNow = async (subject: string): Promise<void> => {
    setAdminBusy(`revoke:${subject}`)
    setAdminError(undefined)
    try {
      const result = await api.revokeMember(subject)
      if (!result.ok && noAuthority(result)) setRefusedForFile(true)
      else if (!result.ok) setAdminError(roleRefusal(result))
      else {
        setAdminNotice(`${subject} : acces retire`)
        setAdminMembers(await api.members())
        await load()
      }
    } catch (failure) {
      setAdminError(pageRefusal(failure, t))
    } finally {
      setAdminBusy(undefined)
    }
  }

  const proposeMandate = async (): Promise<void> => {
    if (mandatePurpose.trim() === '' || mandateDelegate.trim() === '') {
      setAdminError('un mandat a besoin d un objet et d un delegataire')
      return
    }
    setAdminBusy('mandate')
    setAdminError(undefined)
    setAdminNotice(undefined)
    try {
      const result = await api.createMandate({
        purpose: mandatePurpose.trim(),
        delegataire: mandateDelegate.trim(),
        dailyCap: 3,
        ...(mandateUntil === '' ? {} : { expiresOn: mandateUntil }),
      })
      if (!result.ok) setAdminError(t('ui.action-refusee'))
      else {
        setAdminNotice(`mandat propose : ${result.value?.purpose ?? mandatePurpose.trim()}`)
        setMandatePurpose('')
        setMandateDelegate('')
        setMandateUntil('')
        await load()
      }
    } catch (failure) {
      setAdminError(pageRefusal(failure, t))
    } finally {
      setAdminBusy(undefined)
    }
  }

  /** @param id - mandate. @param action - sign it or retire it. */
  const settleMandate = async (id: string, action: 'sign' | 'retire'): Promise<void> => {
    setAdminBusy(`${action}:${id}`)
    setAdminError(undefined)
    try {
      const result = action === 'sign' ? await api.signMandate(id) : await api.retireMandate(id)
      if (!result.ok) setAdminError(t('ui.action-refusee'))
      else {
        setAdminNotice(`${id} : ${action === 'sign' ? 'signe' : 'retire'}`)
        await load()
      }
    } catch (failure) {
      setAdminError(pageRefusal(failure, t))
    } finally {
      setAdminBusy(undefined)
    }
  }
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSearch('')
        setSearchIndex(0)
      }
      if (event.key === 'Escape') setSearch(undefined)
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [])

  const channels = useMemo(() => (state === undefined ? [] : channelsOf(state)), [state])
  const storageKey = state === undefined || state.you === '' ? undefined : `mndt.seen.${state.you}`

  useEffect(() => {
    if (storageKey === undefined) return
    const raw = window.localStorage.getItem(storageKey)
    if (raw !== null) {
      try {
        setSeen(JSON.parse(raw) as Record<string, string>)
        return
      } catch {
        window.localStorage.removeItem(storageKey)
      }
    }
    const now = new Date().toISOString()
    const fresh: Record<string, string> = {}
    for (const candidate of channels) fresh[candidate.id] = now
    window.localStorage.setItem(storageKey, JSON.stringify(fresh))
    setSeen(fresh)
  }, [storageKey, channels])
  const channel = channels.find(candidate => candidate.id === channelId) ?? channels[0]

  useEffect(() => {
    if (storageKey === undefined || channel === undefined) return
    const key = storageKey
    const channelKey = channel.id
    setSeen((previous) => {
      if (previous[channelKey] !== undefined) {
        const last = timeOf(previous[channelKey])
        if (Date.now() - last < 5000) return previous
      }
      const next = { ...previous, [channelKey]: new Date().toISOString() }
      window.localStorage.setItem(key, JSON.stringify(next))
      return next
    })
  }, [storageKey, channel])
  const posts = useMemo(() => (state === undefined || channel === undefined ? [] : feedOf(state, channel)), [state, channel])
  const mandate = state === undefined || channel?.kind !== 'mandate'
    ? undefined
    : (state.mandates ?? []).find(candidate => `mandate:${candidate.id}` === channel.id)

  /** @param id - mission. @param action - stop it or run it again. */
  const trackMission = async (id: string, action: 'cancel' | 'retry'): Promise<void> => {
    setBusy('track:' + id)
    setError(undefined)
    try {
      const result = action === 'cancel' ? await api.cancelMission(id) : await api.retryMission(id)
      if (!result.ok) setError(t('ui.action-refusee'))
      else await load()
    } catch (failure) {
      setError(pageRefusal(failure, t))
    } finally {
      setBusy(undefined)
    }
  }

  const decide = async (id: string, decision: 'approved' | 'rejected', reason?: string): Promise<void> => {
    if (decision === 'rejected' && (reason === undefined || reason.trim() === '')) {
      setError('un motif est requis pour refuser une approbation')
      return
    }
    setBusy(id)
    try {
      // A refusal is an answer, not a throw: said, never a silent no-op (the recipe of 11/12, a first
      // « Valider » without effect). The approvals are read again either way: the card may have moved.
      const outcome = await api.decide(id, decision, reason)
      await load()
      // After the read, which clears the page's error on success.
      // Fixed words, never the core's sentence (it may name a person or a handle).
      if (!outcome.ok) setError(decisionRefusal(outcome.error ?? '', tc))
    } catch (failure) {
      setError(pageRefusal(failure, t))
    } finally {
      setBusy(undefined)
    }
  }

  const launch = async (): Promise<void> => {
    if (prompt.trim() === '' || launching) return
    const request = prompt.trim()
    setLaunching(true)
    setError(undefined)
    setPrompt('')
    // The Host answers once the mission settled, which can take minutes. The
    // mission exists as soon as it is accepted, so the feed is refreshed while
    // the call is still running instead of waiting in silence.
    const timer = setInterval(() => { void load() }, 5000)
    try {
      const outcome = await api.runMission(kind, request)
      if (!outcome.ok) throw new Error('the mission was refused')
      const mission = outcome.value?.mission
      if (share && mission !== undefined) await api.shareMission(mission.id, 'team')
    } catch (failure) {
      setError(pageRefusal(failure, t))
    } finally {
      clearInterval(timer)
      setLaunching(false)
      await load()
    }
  }

  const toggleBrief = (id: string): void => {
    setOpenBriefs((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** @param page - what the page shows. @returns it, in the team frame where the page has one. */
  const frame = (page: ReactNode): ReactNode => {
    if (team === undefined) return page
    const current = chatChannels?.find(c => c.id === chatId)
    const place: TeamPlace | undefined = view === 'chat'
      ? (current === undefined || current.kind === 'solo' ? 'lane' : current.kind === 'direct' ? undefined : 'channels')
      : view === 'pending' || view === 'memory' || view === 'channels' || view === 'agents' || view === 'scheduled' || view === 'machine' || view === 'settings'
        ? view
        : view === 'direct-new' ? undefined : 'settings'
    return (
      <TeamShell
        t={t}
        place={view === 'agents-space' ? 'agents-space' : place}
        onPlace={(next) => {
          if (next === 'lane') {
            const lane = chatChannels?.find(c => c.kind === 'solo')
            if (lane !== undefined) setChatId(lane.id)
            setView('chat')
            return
          }
          setView(next)
        }}
        pending={pendingCards.length + escalations.length}
        channels={(chatChannels ?? []).filter(c => c.kind === 'team').map(c => ({
          id: c.id, label: c.title || c.name, active: view === 'chat' && c.id === chatId,
        }))}
        onChannel={(id) => { setChatId(id); setView('chat') }}
        directs={!directsOn ? undefined : (chatChannels ?? []).filter(c => c.kind === 'direct').map(c => ({
          id: c.id, label: directLabel(c, state?.you, team.names, tc), active: view === 'chat' && c.id === chatId,
        }))}
        onDirect={(id) => { setChatId(id); setView('chat') }}
        onNewDirect={!directsOn ? undefined : () => { setDirectDraft({ preset: [], widening: false }); setView('direct-new') }}
        agents={chatAgents.filter(a => a.retiredAt === undefined).map(a => ({ id: a.id, label: a.name, active: false }))}
        onAgent={() => { setView('agents') }}
        org={team.org}
        you={state?.you ?? ''}
        name={team.name}
        live={error === undefined}
        scheduled={scheduledOn}
        machine={machinesOn}
        agentsSpace={agentsSpace !== undefined}
      >
        <ConnectionsContext.Provider value={connectionsReach}>{page}</ConnectionsContext.Provider>
      </TeamShell>
    )
  }
  // « À traiter » is what this person has to decide: the pending cards the API marks theirs
  // (`canDecide`, the filter `mine=1` applies too). Cards they may only read stay in the feed.
  // Without the channels, the page state's cards count only for whoever decides.
  const pendingCards: readonly ThreadCard[] = chatCards === undefined
    ? (state?.canAdmin === true ? state.approvals : [])
    : chatCards.filter(card => awaitsReader(card, state?.you, state?.canAdmin === true))

  if (state === undefined) {
    return frame(
      <div className="mndt mndt-loading" role="status" aria-live="polite">
        {error === undefined ? t('ui.chargement-de-l-espace') : (
          <div className="mndt-error mndt-error-banner">
            <p>{error}</p>
            <button type="button" className="mndt-button" onClick={() => { void load() }}>{t('ui.reessayer')}</button>
          </div>
        )}
      </div>,
    )
  }

  const pending = state.approvals.length

  // On a phone the rail is hidden: one switcher reaches the team channels (the lane first) and the
  // legacy ones, whichever view is open.
  const switched = view === 'chat' && chatId !== undefined ? `chat:${chatId}` : `legacy:${channelId}`
  const laneOfOwner = chatChannels?.find(c => c.kind === 'solo')
  const mobileSwitcher = team !== undefined ? undefined : (
    <div className="mndt-mobile-bar" data-testid="mobile-switcher">
      <select
        className="mndt-input"
        value={switched}
        onChange={(event) => {
          const [kind, id] = event.target.value.split(/:(.*)/su)
          if (id === undefined) return
          if (kind === 'chat') {
            setChatId(id)
            setView('chat')
          } else {
            setChannelId(id)
            setView('channel')
          }
        }}
        aria-label={t('ui.choisir-un-canal')}
      >
        {chatChannels === undefined || chatChannels.length === 0 ? undefined : (
          <optgroup label={tc('channels')}>
            {chatChannels.map(c => (
              <option key={c.id} value={`chat:${c.id}`}>{channelLabel(c, tc, state.you, undefined)}</option>
            ))}
          </optgroup>
        )}
        <optgroup label={t('ui.equipe')}>
          {channels.map(candidate => <option key={candidate.id} value={`legacy:${candidate.id}`}>{candidate.name}</option>)}
        </optgroup>
      </select>
      <button type="button" className="mndt-button" onClick={() => { setView(view === 'activity' ? 'channel' : 'activity') }}>
        {view === 'activity' ? t('ui.retour-au-canal') : t('ui.activite')}
      </button>
    </div>
  )
  const humans = humansOf(state)
  const agents = [...new Set(state.missions.map(mission => mission.createdBy))].filter(subject => subject !== state.you && !humans.some(human => human.subject === subject) && !subject.includes('@'))
  const unreadOf = (candidate: Channel): number => {
    const last = seen[candidate.id]
    if (last === undefined) return 0
    return feedOf(state, candidate).filter(post => timeOf(post.at) > timeOf(last)).length
  }
  const activity = [...(state.events ?? [])].sort((a, b) => timeOf(b.at) - timeOf(a.at))
  const isHuman = (actor: string): boolean => humans.some(human => human.subject === actor) || actor.includes('@')
  const channelOfEvent = (subject: string): string => {
    if (subject.startsWith('mis_')) {
      const mission = state.missions.find(candidate => candidate.id === subject)
      if (mission === undefined) return 'system'
      return mission.mandateId === undefined ? 'team' : `mandate:${mission.mandateId}`
    }
    if (subject.startsWith('brf_')) {
      const brief = state.briefs.find(candidate => candidate.id === subject)
      return brief?.missionId === undefined ? 'system' : channelOfEvent(brief.missionId)
    }
    if (subject.startsWith('apr_')) {
      const approval = state.approvals.find(candidate => candidate.id === subject)
      return approval?.missionId === undefined ? 'team' : channelOfEvent(approval.missionId)
    }
    if (subject.startsWith('mnd_')) return `mandate:${subject}`
    return 'system'
  }
  const filteredEvents = activity.filter((event) => {
    if (activityChannel !== 'all' && channelOfEvent(event.subject) !== activityChannel) return false
    if (activityFilter === 'me') return event.actor === state.you
    if (activityFilter === 'humans') return isHuman(event.actor)
    if (activityFilter === 'agents') return !isHuman(event.actor)
    return true
  })
  const markAllRead = (): void => {
    const now = new Date().toISOString()
    const next: Record<string, string> = { ...seen }
    for (const candidate of channels) next[candidate.id] = now
    if (storageKey !== undefined) window.localStorage.setItem(storageKey, JSON.stringify(next))
    setSeen(next)
  }
  const openSearchHit = (hit: SearchHit): void => {
    setSearch(undefined)
    if (hit.kind === 'channel' || hit.kind === 'mandate') {
      setChannelId(hit.kind === 'mandate' ? `mandate:${hit.id}` : hit.id)
      setView('channel')
      return
    }
    if (hit.kind === 'mission' || hit.kind === 'brief') {
      const mission = hit.kind === 'mission'
        ? state.missions.find(candidate => candidate.id === hit.id)
        : state.missions.find(candidate => candidate.id === state.briefs.find(brief => brief.id === hit.id)?.missionId)
      if (mission === undefined) return
      setChannelId(mission.mandateId === undefined ? 'team' : `mandate:${mission.mandateId}`)
      setView('channel')
      setOpenBriefs(previous => new Set([...previous, `mission:${mission.id}`]))
      return
    }
    setChannelId('team')
    setView('channel')
  }
  const searchHits: SearchHit[] = (() => {
    const needle = (search ?? '').trim().toLowerCase()
    if (needle === '') return []
    const hits: SearchHit[] = []
    for (const candidate of channels) {
      if (candidate.name.toLowerCase().includes(needle)) hits.push({ id: candidate.id, kind: 'channel', label: candidate.name, detail: candidate.subject })
    }
    for (const mission of state.missions) {
      if (mission.prompt.toLowerCase().includes(needle) || mission.id.toLowerCase().includes(needle)) {
        hits.push({ id: mission.id, kind: 'mission', label: mission.prompt.slice(0, 90), detail: `${mission.kind}, ${mission.status}, par ${mission.createdBy}` })
      }
    }
    for (const brief of state.briefs) {
      const heading = brief.markdown.split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(line => line !== '') ?? brief.id
      if (brief.markdown.toLowerCase().includes(needle) || brief.id.toLowerCase().includes(needle)) {
        hits.push({ id: brief.id, kind: 'brief', label: heading.slice(0, 90), detail: 'brief' })
      }
    }
    for (const approval of state.approvals) {
      if (approval.title.toLowerCase().includes(needle) || approval.id.toLowerCase().includes(needle)) {
        hits.push({ id: approval.id, kind: 'approval', label: approval.title, detail: `${approval.kind}, demandee par ${approval.requestedBy}` })
      }
    }
    for (const mandate of state.mandates ?? []) {
      const label = mandate.purpose === '' ? mandate.id : mandate.purpose
      if (label.toLowerCase().includes(needle) || mandate.id.toLowerCase().includes(needle)) {
        hits.push({ id: mandate.id, kind: 'mandate', label, detail: `${mandate.delegant} vers ${mandate.delegataire}, echeance ${mandate.expiresOn}` })
      }
    }
    for (const human of humans) {
      if (human.subject.toLowerCase().includes(needle)) hits.push({ id: human.subject, kind: 'person', label: human.subject, detail: human.role })
    }
    for (const agent of agents) {
      if (agent.toLowerCase().includes(needle)) hits.push({ id: agent, kind: 'person', label: agent, detail: 'agent' })
    }
    const allowed: readonly SearchHit['kind'][] = ['mission', 'brief', 'approval', 'mandate', 'memory']
    for (const hit of serverHits) {
      if (!allowed.includes(hit.kind as SearchHit['kind'])) continue
      if (hits.some(existing => existing.kind === hit.kind && existing.id === hit.id)) continue
      hits.push({ id: hit.id, kind: hit.kind as SearchHit['kind'], label: hit.label, detail: hit.detail })
    }
    return hits.slice(0, 40)
  })()
  const openEvent = (subject: string): void => {
    if (subject.startsWith('mis_')) {
      const mission = state.missions.find(candidate => candidate.id === subject)
      if (mission === undefined) return
      setChannelId(mission.mandateId === undefined ? 'team' : `mandate:${mission.mandateId}`)
      setView('channel')
      setOpenBriefs(previous => new Set([...previous, `mission:${mission.id}`]))
      return
    }
    if (subject.startsWith('brf_')) {
      const brief = state.briefs.find(candidate => candidate.id === subject)
      const mission = state.missions.find(candidate => candidate.id === brief?.missionId)
      if (mission !== undefined) { openSubjectToMission(mission.id); return }
      return
    }
    if (subject.startsWith('mnd_')) {
      setChannelId(`mandate:${subject}`)
      setView('channel')
      return
    }
    setChannelId('team')
    setView('channel')
  }
  const openSubjectToMission = (missionId: string): void => {
    const mission = state.missions.find(candidate => candidate.id === missionId)
    if (mission === undefined) return
    setChannelId(mission.mandateId === undefined ? 'team' : `mandate:${mission.mandateId}`)
    setView('channel')
    setOpenBriefs(previous => new Set([...previous, `mission:${mission.id}`]))
    window.setTimeout(() => {
      const card = document.querySelector(`.mndt-post-card[data-mission="mission:${mission.id}"]`)
      card?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }, 350)
  }
  const exportActivity = (): void => {
    const rows: string[][] = [['heure', 'acteur', 'action', 'objet', 'detail']]
    for (const event of filteredEvents) {
      rows.push([new Date(event.at).toISOString(), event.actor, sentenceOf(event.action, t), subjectLabel(event.subject, t), event.detail ?? ''])
    }
    const csv = rows.map(row => row.map(cell => `"${cell.replace(/"/g, '""')}"`).join(',')).join('\n')
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `mndt-activite-${new Date().toISOString().slice(0, 10)}.csv`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  return frame(
    <div className="mndt mndt-collab" data-view={view} data-team={team === undefined ? undefined : 'true'}>
      {team !== undefined ? undefined : (
        <aside className="mndt-channels" aria-label={t('ui.canaux')}>
          <div className="mndt-channels-head">
            <span className="mndt-channels-title">{t('ui.mndt')}</span>
            <span className="mndt-channels-workspace">{t('ui.duke-analytics')}</span>
          </div>
          <button type="button" className="mndt-search-open" onClick={() => { setSearch(''); setSearchIndex(0) }}>
            <span>{t('ui.rechercher')}</span>
            <kbd>{t('ui.ctrl-k')}</kbd>
          </button>
          <div className="mndt-channel-group">
            <div className="mndt-channel-group-head">
              <span>{t('ui.vues')}</span>
            </div>
            <button
              type="button"
              className="mndt-channel"
              data-active={view === 'activity'}
              onClick={() => { setView('activity') }}
            >
              <span className="mndt-channel-hash">{'\u2261'}</span>
              <span className="mndt-channel-name">{t('ui.activite')}</span>
              <span className="mndt-channel-badge">{activity.length}</span>
            </button>
            <button
              type="button"
              className="mndt-channel"
              data-active={view === 'automations'}
              onClick={() => { setView('automations') }}
            >
              <span className="mndt-channel-hash">{'\u2699'}</span>
              <span className="mndt-channel-name">{t('ui.automatisations')}</span>
            </button>
            {state.canAdmin !== true ? undefined : (
              <button
                type="button"
                className="mndt-channel"
                data-active={view === 'admin'}
                onClick={() => { setView('admin') }}
              >
                <span className="mndt-channel-hash">{'\u2699'}</span>
                <span className="mndt-channel-name">{t('ui.administration')}</span>
              </button>
            )}
          </div>
          {chat === undefined ? undefined : chatChannels !== undefined ? (
            <ChannelList
              channels={chatChannels}
              selected={view === 'chat' ? chatId : undefined}
              onSelect={(id) => { setChatId(id); setView('chat') }}
              onCreate={createChat}
              t={tc}
            />
          ) : chatError === undefined ? undefined : (
            <p className="mndt-hint mndt-channel-note" role="note" data-testid="chat-not-served">
              {tc('notServed')} ({chatError})
            </p>
          )}
          {['team', 'mandate', 'system'].map((kind) => {
            const group = channels.filter(candidate => candidate.kind === kind)
            if (group.length === 0) return undefined
            const label = kind === 'team' ? t('ui.equipe') : kind === 'mandate' ? t('ui.mandats') : t('ui.systeme')
            return (
              <div key={kind} className="mndt-channel-group">
                <div className="mndt-channel-group-head">
                  <span>{label}</span>
                  <span className="mndt-channel-group-count">{group.length}</span>
                </div>
                {group.map((candidate) => {
                  const unread = unreadOf(candidate)
                  return (
                    <button
                      key={candidate.id}
                      type="button"
                      className="mndt-channel"
                      data-active={view === 'channel' && candidate.id === channel?.id}
                      onClick={() => { setChannelId(candidate.id); setView('channel') }}
                    >
                      <span className="mndt-channel-hash">{candidate.kind === 'mandate' ? '\u25CF' : '#'}</span>
                      <span className="mndt-channel-name">{candidate.name}</span>
                      {candidate.badge !== undefined && candidate.badge > 0 ? <span className="mndt-channel-badge">{candidate.badge}</span> : undefined}
                      {unread === 0 ? undefined : <span className="mndt-channel-unread">{unread > 9 ? '9+' : unread}</span>}
                    </button>
                  )
                })}
              </div>
            )
          })}
          <div className="mndt-channels-foot">
            {state.you === '' ? undefined : (
            // Nobody read yet (the workspace did not answer): no presence, rather than « membre ».
              <div className="mndt-presence" data-testid="presence">
                <span className="mndt-dot" data-state="available" />
                <span>{state.you}</span>
                <span className="mndt-role">{state.role ?? t('ui.membre')}</span>
              </div>
            )}
            <div className="mndt-presence">
              <span className="mndt-dot" data-state="working" />
              <span>{pending} {t('ui.decision')}{pending > 1 ? t('ui.s') : ''} {t('ui.en-attente')}</span>
            </div>
          </div>
        </aside>
      )}

      <section className="mndt-main" style={{ display: view === 'channel' ? undefined : 'none' }}>
        <header className="mndt-channel-head">
          <div className="mndt-channel-head-main">
            <h1 className="mndt-channel-title">
              {channel?.kind === 'mandate' ? channel.name : `# ${channel?.name ?? 'equipe'}`}
            </h1>
            <p className="mndt-channel-subject">{channel?.subject}</p>
            {mandate === undefined ? undefined : (
              <div className="mndt-mandate-band">
                <span>{t('ui.donne-par')} <strong>{mandate.delegant}</strong> {t('ui.a')} <strong>{mandate.delegataire}</strong></span>
                <span>{t('ui.jusqu-au')} {mandate.expiresOn}</span>
                <span>{mandate.dailyCap} {t('ui.missions-par-jour')}</span>
                <span>{t('ui.perimetre')} {mandate.missionKinds.join(', ') || t('ui.aucun-type')}</span>
              </div>
            )}
          </div>
          <div className="mndt-channel-head-side">
            {mobileSwitcher}
            <button type="button" className="mndt-button" onClick={() => { void load() }}>{t('ui.rafraichir')}</button>
            {mandate === undefined ? undefined : <span className="mndt-pill" data-tone="state">{mandate.state}</span>}
            <span className="mndt-pill" data-tone="id">{posts.length} {word(posts.length, 'post', 'posts')}</span>
            {pending > 0 ? <span className="mndt-pill" data-tone="write">{pending} {t('ui.a-decider')}</span> : undefined}
          </div>
        </header>

        {error === undefined ? undefined : (
          <div className="mndt-error mndt-error-banner">
            <span>{error}</span>
            <button type="button" className="mndt-button" onClick={() => { void load() }}>{t('ui.reessayer')}</button>
          </div>
        )}

        <div className="mndt-feed">
          {posts.length === 0 ? <p className="mndt-empty">{t('ui.rien-dans-ce-canal-pour-le-moment')}</p> : undefined}
          {posts.map((post, index) => {
            const previous = posts[index - 1]
            const newDay = previous === undefined || dayOf(previous.at) !== dayOf(post.at)
            return (
              <div key={post.id}>
                {newDay ? <div className="mndt-day">{dayOf(post.at)}</div> : undefined}
                <PostView
                  post={post}
                  t={t}
                  busy={busy}
                  canDecide={state.canAdmin === true}
                  isYou={post.body.kind === 'approval' && post.body.author === state.you}
                  open={openBriefs.has(post.id)}
                  onToggle={() => { toggleBrief(post.id) }}
                  onDecide={(id, decision, reason) => { void decide(id, decision, reason) }}
                  onTrack={(id, action) => { void trackMission(id, action) }}
                />
              </div>
            )
          })}
        </div>

        <div className="mndt-composer">
          <div className="mndt-composer-frame">
            <div className="mndt-composer-line">
              <span className="mndt-composer-hint">{t('ui.lancer-une-mission-dans')} {channel?.kind === 'mandate' ? channel.name : `# ${channel?.name ?? 'equipe'}`}.</span>
              <span className="mndt-composer-note">{t('ui.elle-demarre-en-prive-cochez-le-partage')}</span>
            </div>
            <div className="mndt-composer-row">
              <Segmented
                label={t('ui.type-de-mission')}
                value={kind}
                options={MISSION_KINDS.map(option => ({ value: option.value, label: t(option.label) }))}
                onChange={setKind}
              />
              {state.canShare === true ? (
                <label className="mndt-check">
                  <input type="checkbox" checked={share} onChange={(event) => { setShare(event.target.checked) }} />
                  {t('ui.partager-a-l-equipe')}
                </label>
              ) : undefined}
            </div>
            <textarea
              className="mndt-input mndt-composer-input"
              placeholder={t('ui.ce-que-vous-voulez-obtenir-en-une')}
              value={prompt}
              onChange={(event) => { setPrompt(event.target.value) }}
              disabled={!state.canWrite}
            />
            <div className="mndt-composer-actions">
              <span className="mndt-role">{!state.canWrite ? t('ui.lecture-seule') : t('ui.caracteres', { count: prompt.trim().length })}</span>
              <button
                type="button"
                className="mndt-button"
                data-variant="primary"
                disabled={!state.canWrite || launching || prompt.trim() === ''}
                onClick={() => { void launch() }}
              >{launching ? t('ui.lancement') : t('ui.lancer-une-mission')}</button>
            </div>
          </div>
        </div>
      </section>

      {(() => {
        const current = chatChannels?.find(c => c.id === chatId)
        if (chat !== undefined && team !== undefined && current === undefined && chatChannels !== undefined && chatChannels.length === 0) {
          // A new member with no channel yet, not even a lane: said, and what comes next.
          return (
            <section className="mw-screen mw-arrival" style={{ display: view === 'chat' ? undefined : 'none' }} data-testid="team-arrival">
              <h1 className="mw-title">{tc('arrivalTitle', { name: team.name ?? state.you })}</h1>
              <p className="mw-welcome-text">{tc('arrivalText')}</p>
              {pendingCards.length === 0 ? undefined : (
                <button type="button" className="mw-ctx-link" onClick={() => { setView('pending') }}>
                  {tc(pendingCards.length === 1 ? 'laneWelcomePendingOne' : 'laneWelcomePendingMany', { n: pendingCards.length })}
                </button>
              )}
            </section>
          )
        }
        if (chat !== undefined && team === undefined && chatChannels === undefined && chatError === undefined) {
          // Before the first read of the team channels: said, never an empty page.
          return (
            <section className="mndt-main mndt-chat" style={{ display: view === 'chat' ? undefined : 'none' }} data-testid="advanced-loading">
              <p className="mndt-hint">{tc('loading')}</p>
            </section>
          )
        }
        if (chat === undefined || current === undefined) return undefined
        if (team !== undefined) {
          // As mndt-web draws a channel: a large title and its kind, the feed with its composer, and
          // the context card beside it (a full-screen sheet below 1024 px, behind « Contexte »).
          return (
            <div className="mw-channel" style={{ display: view === 'chat' ? undefined : 'none' }}>
              <section className="mw-channel-main" aria-label={channelLabel(current, tc, state.you, team.names)}>
                {current.kind === 'direct' ? (
                  <DirectHead
                    channel={current}
                    you={state.you}
                    names={team.names}
                    onAdd={!directsOn ? undefined : () => {
                      const me = state.you.toLowerCase()
                      setDirectDraft({ preset: current.members.filter(m => m.toLowerCase() !== me), widening: true })
                      setView('direct-new')
                    }}
                    onLeave={chat.leaveChannel === undefined ? undefined : () => leaveDirect(current.id)}
                    t={tc}
                  />
                ) : (
                  <header className="mw-channel-head">
                    <div>
                      <h1 className="mw-title">{current.kind === 'solo' ? tc('lane') : `# ${current.title || current.name}`}</h1>
                      {current.kind === 'solo' ? undefined : <p className="mw-subtitle">{tc('ctxKindTeam')}</p>}
                    </div>
                    <button type="button" className="mw-secondary mw-context-open" onClick={() => { setContextOpen(true) }}>
                      <Icon name="Info" /> {tc('context')}
                    </button>
                  </header>
                )}
                <ChannelThread
                  chat={chat}
                  channel={current}
                  agents={chatAgents}
                  cards={chatCards ?? state.approvals}
                  cardsError={cardsError}
                  canDecide={state.canAdmin === true}
                  onDecide={decideCard}
                  you={state.you}
                  onSettled={settled}
                  onAskedCard={openAskedCard}
                  focusCard={focusCard}
                  t={tc}
                  names={team.names}
                  onPending={() => { setView('pending') }}
                  mounted={mounted === undefined || mounted === 'absent' ? undefined : mounted}
                  isOwner={state.role === 'owner'}
                  offered={offered}
                  roles={roles}
                  seed={composerSeed}
                  canAnswer={state.canWrite}
                  arrival={{
                    channels: (chatChannels ?? []).filter(c => c.kind === 'team').map(c => ({ id: c.id, label: c.title || c.name })),
                    onChannel: (id) => { setChatId(id) },
                    pending: pendingCards.length,
                    onPending: () => { setView('pending') },
                    // Whoever may write adds an agent to their lane, or to a channel no agent reads, in one click.
                    ...(state.canWrite ? {
                      addable: {
                        agents: chatAgents.filter(a => a.retiredAt === undefined && !current.agents.includes(a.id)),
                        onAdd: (agentId: string) => toggleChatAgent(agentId, true),
                      },
                    } : {}),
                  }}
                />
              </section>
              {/* A direct has no context, coordination nor agents to set: no card beside it. */}
              {current.kind === 'direct' ? undefined : (
                <aside className="mw-aside" data-open={contextOpen ? 'true' : undefined} aria-label={tc('channelContext')}>
                  {!contextOpen ? undefined : (
                    <div className="mw-aside-close">
                      <button type="button" className="mw-secondary" aria-label={tc('closeContext')} onClick={() => { setContextOpen(false) }}>
                        <Icon name="X" />
                      </button>
                    </div>
                  )}
                  <TeamContext
                  // One card per channel: a refusal met on a channel is not shown on the next one.
                    key={current.id}
                    channel={current}
                    agents={chatAgents}
                    schedules={schedulesServed === true ? chat : undefined}
                    t={tc}
                    onToggleAgent={toggleChatAgent}
                    // Taking an agent out is the same route as adding one (POST /channels/:id/agents, the core's
                    // workflows.write): offered on the same right, never on the method's mere presence.
                    canRemoveAgents={state.canWrite}
                    onToggleConnector={toggleChannelConnector}
                    mounted={mounted}
                    mountedError={mountedError}
                    canManage={state.canWrite}
                    // The channel's connectors are the core's rights.write: owners and admins, not every writer.
                    canSetConnectors={state.canAdmin === true}
                    names={team.names}
                    documents={documents}
                    onCoordination={writesHere?.coordination === true ? setChannelCoordination : undefined}
                    canCoordinate={state.canAdmin === true}
                    onContext={writesHere?.context === true ? setChannelContext : undefined}
                    onAsk={(text) => { setContextOpen(false); setComposerSeed({ text, at: Date.now() }) }}
                    onMemory={() => { setContextOpen(false); setView('memory') }}
                  />
                </aside>
              )}
            </div>
          )
        }
        return (
          <>
            <section className="mndt-main mndt-chat" style={{ display: view === 'chat' ? undefined : 'none' }}>
              <header className="mndt-channel-head">
                <div className="mndt-channel-head-main">
                  <h1 className="mndt-channel-title">{current.kind === 'solo' ? tc('lane') : `# ${current.title || current.name}`}</h1>
                </div>
                <div className="mndt-channel-head-side">{mobileSwitcher}</div>
              </header>
              {/* The same thread as the team's page: its look, scoped by mw-app, carried by the same component. */}
              <div className="mw-app mw-embedded" data-testid="advanced-thread">
                <ChannelThread
                  chat={chat}
                  channel={current}
                  agents={chatAgents}
                  cards={chatCards ?? state.approvals}
                  cardsError={cardsError}
                  canDecide={state.canAdmin === true}
                  onDecide={decideCard}
                  you={state.you}
                  onSettled={settled}
                  onAskedCard={openAskedCard}
                  focusCard={focusCard}
                  isOwner={state.role === 'owner'}
                  canAnswer={state.canWrite}
                  // One way into each turn's trace, decided by turn (ChannelView): the new block for a turn
                  // with recorded steps, this older link for one kept before them.
                  trace={{ open: openTrace }}
                  t={tc}
                />
              </div>
            </section>
            <aside className="mndt-context" aria-label={t('ui.contexte')} style={{ display: view === 'chat' ? undefined : 'none' }}>
              {current.kind === 'direct' ? undefined : <ChannelAgents channel={current} agents={chatAgents} onAdd={addChatAgent} t={tc} />}
              <div className="mndt-context-block">
                <h3 className="mndt-context-title">{tc('members')}</h3>
                <ul className="mndt-plain-list">
                  {current.members.map(email => <li key={email}>{email}</li>)}
                </ul>
              </div>
            </aside>
          </>
        )
      })()}
      {/* One screen for the automations (Stéphane, 27/11: not two places with the same thing): the
          team's « Tâches planifiées », shown here too for a workstation without the team frame. */}
      {view !== 'automations' ? undefined : (
        <section className="mndt-main mndt-automations">
          <ScheduledScreen
            api={api}
            missions={state.missions}
            onMissionsChanged={() => { void load() }}
            onLane={() => {
              // As in the team frame (#164): the person's lane, straight, never through the old feed.
              const lane = chatChannels?.find(c => c.kind === 'solo')
              if (lane !== undefined) setChatId(lane.id)
              setView('chat')
            }}
            title={t('ui.automatisations')}
            t={tc}
          />
        </section>
      )}

      <section className="mndt-main mndt-admin" style={{ display: view === 'admin' ? undefined : 'none' }}>
        <header className="mndt-channel-head">
          <div className="mndt-channel-head-main">
            <h1 className="mndt-channel-title">{t('ui.administration')}</h1>
            <p className="mndt-channel-subject">{t('ui.les-personnes-leurs-droits-et-les-mandats')}</p>
          </div>
          <div className="mndt-channel-head-side">
            <button type="button" className="mndt-button" onClick={() => { void loadAdmin() }}>{t('ui.rafraichir')}</button>
            <span className="mndt-pill" data-tone="id">{adminMembers?.length ?? 0} {t('ui.personnes')}</span>
          </div>
        </header>
        {adminError === undefined ? undefined : <div className="mndt-error mndt-error-banner"><span>{adminError}</span></div>}
        {adminNotice === undefined ? undefined : <p className="mndt-empty">{adminNotice}</p>}
        <div className="mndt-feed">
          <article className="mndt-post-card" data-kind="members">
            <div className="mndt-post-head">
              <span className="mndt-post-kind">{t('ui.personnes-et-droits')}</span>
              <span className="mndt-pill" data-tone="id">{adminMembers?.length ?? 0}</span>
            </div>
            <div className="mndt-post-body">
              {(adminMembers ?? []).map(member => (
                <div key={member.subject} className="mndt-post-actions">
                  <span className="mndt-tag" title={member.subject}>{member.subject}</span>
                  {canTouch(member.subject, member.role) && !rolesFromFile ? (
                    <>
                      <Segmented
                        label={t('ui.role-de-personne', { name: member.subject })}
                        value={member.role}
                        disabled={adminBusy === `grant:${member.subject}` || confirming !== undefined}
                        options={grantable.map(role => ({ value: role, label: roleWord(role, t) }))}
                        onChange={(role) => {
                          // A button gives one of the table's roles: found back, never cast.
                          const chosen = grantable.find(r => r === role)
                          if (chosen === undefined) return
                          const from = MEMBER_ROLES.find(r => r === member.role)
                          const change = { subject: member.subject, ...(from === undefined ? {} : { from }), to: chosen }
                          if (asksFirst(from, chosen)) setConfirming(change)
                          else void changeMemberRole(member.subject, chosen)
                        }}
                      />
                      <button
                        type="button"
                        className="mndt-button"
                        disabled={adminBusy === `revoke:${member.subject}`}
                        onClick={() => { void revokeMemberNow(member.subject) }}
                      >
                        {t('ui.retirer')}
                      </button>
                    </>
                  ) : (
                    <span className="mndt-role" data-testid="member-role-fixed">{roleWord(member.role, t)}</span>
                  )}
                </div>
              ))}
              {adminMembers !== undefined && adminMembers.length === 0 ? <p className="mndt-empty">{t('ui.aucune-personne')}</p> : undefined}
              {confirming === undefined ? undefined : (
                <div className="mndt-confirm" role="alertdialog" aria-label={t('ui.confirmer-le-role')} data-testid="role-confirm">
                  <p>
                    {confirming.from === undefined || RANK[confirming.to] > RANK[confirming.from]
                      ? t('ui.confirmer-promotion', { name: confirming.subject === '' ? grantEmail.trim() : confirming.subject, role: roleWord(confirming.to, t) })
                      : t('ui.confirmer-retrogradation', { name: confirming.subject === '' ? grantEmail.trim() : confirming.subject, from: roleWord(confirming.from, t), to: roleWord(confirming.to, t) })}
                  </p>
                  <button
                    type="button"
                    className="mndt-button"
                    onClick={() => {
                      const { subject, to } = confirming
                      setConfirming(undefined)
                      if (subject === '') void grantTypedMember()
                      else void changeMemberRole(subject, to)
                    }}
                  >
                    {t('ui.confirmer')}
                  </button>
                  <button type="button" className="mndt-button" onClick={() => { setConfirming(undefined) }}>{t('ui.annuler')}</button>
                </div>
              )}
            </div>
            {rolesFromFile ? (
              <p className="mndt-empty" role="note" data-testid="roles-from-file">{rolesFixed === 'local' ? t('ui.roles-poste-seul') : t('ui.roles-par-fichier')}</p>
            ) : (
              <div className="mndt-post-actions">
                <input
                  className="mndt-input"
                  aria-label={t('ui.adresse-de-la-personne-a-accorder')}
                  placeholder={t('ui.prenom-datanalysis-re')}
                  value={grantEmail}
                  onChange={(event) => { setGrantEmail(event.target.value) }}
                />
                <Segmented
                  label={t('ui.role-a-accorder')}
                  value={grantRole}
                  options={grantable.map(role => ({ value: role, label: roleWord(role, t) }))}
                  onChange={setGrantRole}
                />
                <button
                  type="button"
                  className="mndt-button"
                  disabled={grantEmail.trim() === '' || adminBusy === 'grant' || confirming !== undefined || !grantable.includes(grantRole)}
                  onClick={() => {
                    // Admin or owner to a new person: asked first, naming them. An empty subject marks the typed one.
                    if (asksFirst(undefined, grantRole)) setConfirming({ subject: '', to: grantRole })
                    else void grantTypedMember()
                  }}
                >
                  {t('ui.accorder')}
                </button>
              </div>
            )}
          </article>

          <article className="mndt-post-card" data-kind="mandates">
            <div className="mndt-post-head">
              <span className="mndt-post-kind">{t('ui.mandats')}</span>
              <span className="mndt-pill" data-tone="id">{(state.mandates ?? []).length}</span>
            </div>
            <div className="mndt-post-body">
              {(state.mandates ?? []).map(item => (
                <div key={item.id} className="mndt-post-actions">
                  <span className="mndt-tag">{item.purpose === '' ? item.id : item.purpose}</span>
                  <span className="mndt-post-time">{item.delegant} {t('ui.vers')} {item.delegataire}</span>
                  <span className="mndt-pill" data-tone="state">{item.state}</span>
                  <span className="mndt-post-time">{t('ui.echeance')} {item.expiresOn}</span>
                  {/* Its thread, moved from the old team feed: the missions run under this mandate. */}
                  <MandateRuns missions={state.missions.filter(m => m.mandateId === item.id)} t={tc} />
                  {item.state !== 'proposed' ? undefined : (
                    <button type="button" className="mndt-button" disabled={adminBusy === `sign:${item.id}`} onClick={() => { void settleMandate(item.id, 'sign') }}>{t('ui.signer')}</button>
                  )}
                  {item.state === 'retired' ? undefined : (
                    <button type="button" className="mndt-button" disabled={adminBusy === `retire:${item.id}`} onClick={() => { void settleMandate(item.id, 'retire') }}>{t('ui.retirer')}</button>
                  )}
                </div>
              ))}
              <p className="mndt-empty">{t('ui.un-mandat-se-propose-se-signe-par')}</p>
            </div>
            <div className="mndt-post-actions">
              <input
                className="mndt-input"
                aria-label={t('ui.objet-du-mandat')}
                placeholder={t('ui.objet-du-mandat')}
                value={mandatePurpose}
                onChange={(event) => { setMandatePurpose(event.target.value) }}
              />
              <input
                className="mndt-input"
                aria-label={t('ui.delegataire-du-mandat')}
                placeholder={t('ui.prenom-datanalysis-re')}
                value={mandateDelegate}
                onChange={(event) => { setMandateDelegate(event.target.value) }}
              />
              <input
                className="mndt-input"
                aria-label={t('ui.echeance-du-mandat')}
                type="date"
                value={mandateUntil}
                onChange={(event) => { setMandateUntil(event.target.value) }}
              />
              <button type="button" className="mndt-button" disabled={adminBusy === 'mandate'} onClick={() => { void proposeMandate() }}>
                {t('ui.proposer')}
              </button>
            </div>
          </article>
        </div>
      </section>
      <section className="mndt-main mndt-activity" style={{ display: view === 'activity' ? undefined : 'none' }}>
        <header className="mndt-channel-head">
          <div className="mndt-channel-head-main">
            <h1 className="mndt-channel-title">{t('ui.activite')}</h1>
            <p className="mndt-channel-subject">{t('ui.tout-ce-qui-s-est-passe-dans')}</p>
          </div>
          <div className="mndt-channel-head-side">
            <Segmented
              label={t('ui.filtrer-par-canal')}
              value={activityChannel}
              options={[{ value: 'all', label: t('ui.tous-les-canaux') }, ...channels.map(candidate => ({ value: candidate.id, label: candidate.name }))]}
              onChange={setActivityChannel}
            />
            <Segmented
              label={t('ui.filtrer-l-activite')}
              value={activityFilter}
              options={[
                { value: 'all', label: t('ui.tout') },
                { value: 'humans', label: t('ui.humains') },
                { value: 'agents', label: t('ui.agents') },
                { value: 'me', label: t('ui.moi') },
              ] as const}
              onChange={setActivityFilter}
            />
            <button type="button" className="mndt-button" onClick={markAllRead}>{t('ui.tout-marquer-comme-lu')}</button>
            <button type="button" className="mndt-button" onClick={exportActivity}>{t('ui.exporter-en-csv')}</button>
            <span className="mndt-pill" data-tone="id">{filteredEvents.length} {word(filteredEvents.length, 'ligne', 'lignes')}</span>
          </div>
        </header>

        {unread === undefined ? undefined : (
          // Nothing read is not « nothing happened »: the activity says so too.
          <div className="mndt-error mndt-error-banner" data-testid="activity-unread">
            <span>{unread}</span>
            <button type="button" className="mndt-button" onClick={() => { void load() }}>{t('ui.reessayer')}</button>
          </div>
        )}
        <div className="mndt-feed">
          {filteredEvents.length === 0 ? <p className="mndt-empty">{t('ui.aucune-ligne-pour-ce-filtre')}</p> : undefined}
          {filteredEvents.map((event, index) => {
            const previous = filteredEvents[index - 1]
            const newDay = previous === undefined || dayOf(previous.at) !== dayOf(event.at)
            return (
              <div key={`${event.at}-${index}`}>
                {newDay ? <div className="mndt-day">{dayOf(event.at)}</div> : undefined}
                <button type="button" className="mndt-event-post mndt-event-button" onClick={() => { openEvent(event.subject) }}>
                  <span className="mndt-event-time">{clockOf(event.at)}</span>
                  <span className="mndt-event-actor" data-agent={isHuman(event.actor) ? 'false' : 'true'}>{subjectLabel(event.actor, t)}</span>
                  <span className="mndt-event-text">{sentenceOf(event.action, t)} : {subjectLabel(event.subject, t)}</span>
                </button>
              </div>
            )
          })}
        </div>
      </section>

      <aside className="mndt-context" aria-label={t('ui.contexte')} style={{ display: view === 'channel' ? undefined : 'none' }}>
        {mandate === undefined ? (
          <>
            <h2 className="mndt-context-title">{t('ui.espace')}</h2>
            <section className="mndt-context-block">
              <div className="mndt-context-label">{t('ui.vue')}</div>
              <p className="mndt-context-value">{posts.length} {word(posts.length, 'post', 'posts')} {t('ui.sur-ce-canal')} {state.missions.length} {word(state.missions.length, 'mission', 'missions')}, {state.briefs.length} {word(state.briefs.length, 'brief', 'briefs')}.</p>
            </section>
            <section className="mndt-context-block">
              <div className="mndt-context-label">{t('ui.humains')}</div>
              {humans.length === 0 ? <p className="mndt-context-value">{t('ui.la-liste-des-membres-se-charge-avec')}</p> : humans.map(human => (
                <div key={human.subject} className="mndt-person">
                  <span className="mndt-avatar">{human.subject.slice(0, 1).toUpperCase()}</span>
                  <span className="mndt-person-name">{human.subject}</span>
                  <span className="mndt-person-role">{human.role}</span>
                </div>
              ))}
            </section>
            <section className="mndt-context-block">
              <div className="mndt-context-label">{t('ui.agents')}</div>
              {agents.length === 0 ? <p className="mndt-context-value">{t('ui.les-agents-apparaissent-ici-des-qu-ils')}</p> : agents.map(agent => (
                <div key={agent} className="mndt-person">
                  <span className="mndt-avatar" data-agent="true">{agent.slice(0, 1).toUpperCase()}</span>
                  <span className="mndt-person-name">{agent}</span>
                  <span className="mndt-person-role">{state.missions.some(mission => mission.createdBy === agent && (mission.status === 'running' || mission.status === 'queued')) ? t('ui.agent-en-mission') : t('ui.agent-disponible')}</span>
                </div>
              ))}
            </section>
          </>
        ) : (
          <>
            <h2 className="mndt-context-title">{t('ui.mandat')}</h2>
            <section className="mndt-context-block">
              <div className="mndt-context-grid">
                <span className="mndt-context-label">{t('ui.mandant')}</span><span className="mndt-context-value">{mandate.delegant}</span>
                <span className="mndt-context-label">{t('ui.delegataire')}</span><span className="mndt-context-value">{mandate.delegataire}</span>
                <span className="mndt-context-label">{t('ui.etat')}</span><span className="mndt-context-value">{mandate.state}{mandate.signedBy === undefined ? '' : ` ${t('ui.par')} ${mandate.signedBy}`}</span>
                <span className="mndt-context-label">{t('ui.echeance-2')}</span><span className="mndt-context-value">{mandate.expiresOn}</span>
                <span className="mndt-context-label">{t('ui.limite')}</span><span className="mndt-context-value">{mandate.dailyCap} {t('ui.missions-par-jour')}</span>
              </div>
            </section>
            <section className="mndt-context-block">
              <div className="mndt-context-label">{t('ui.perimetre-2')}</div>
              <p className="mndt-context-value">{mandate.missionKinds.join(', ') || t('ui.aucune-mission-autorisee')}</p>
            </section>
            <section className="mndt-context-block">
              <div className="mndt-context-label">{t('ui.connecteurs-autorises')}</div>
              <div className="mndt-tags">
                {mandate.connectors.map(connector => <span key={connector} className="mndt-tag">{connector}</span>)}
              </div>
            </section>
            <section className="mndt-context-block">
              <div className="mndt-context-label">{t('ui.missions-liees')}</div>
              <p className="mndt-context-value">{posts.filter(post => post.body.kind === 'mission').length} {word(posts.filter(post => post.body.kind === 'mission').length, 'mission', 'missions')} {t('ui.sur-ce-mandat')}</p>
            </section>
            <section className="mndt-context-block">
              <div className="mndt-context-label">{t('ui.approbations')}</div>
              <p className="mndt-context-value">{state.approvals.filter(approval => approval.missionId !== undefined && state.missions.some(mission => mission.id === approval.missionId && mission.mandateId === mandate.id)).length} {t('ui.en-attente-2')}</p>
            </section>
          </>
        )}
      </aside>
      {team === undefined ? undefined : (
        <>
          {view !== 'chat' || chatChannels?.some(c => c.id === chatId) === true ? undefined : (
            <section className="mw-screen" data-testid="team-lane-missing">
              <h1 className="mw-title">{t('shell.lane')}</h1>
              <p className="mw-empty">{chatError === undefined ? t('ui.chargement-de-l-espace') : t('shell.lane-missing')}</p>
            </section>
          )}
          {view !== 'pending' ? undefined : (
            <section className="mw-screen" data-testid="team-pending">
              <h1 className="mw-title">{t('shell.pending')}</h1>
              {cardsError === undefined ? undefined : <p role="alert" className="mw-alert">{t('shell.pending-unread', { reason: cardsError })}</p>}
              {escalations.length === 0 ? undefined : (
                <div className="mw-queue" data-testid="pending-questions">
                  {escalations.map((e) => {
                    const where = chatChannels?.find(c => c.id === e.channelId)
                    return (
                      <PendingQuestion
                        key={e.turnId}
                        escalation={e}
                        where={where === undefined ? undefined : channelLabel(where, tc, state.you, team.names)}
                        onOpen={where === undefined ? undefined : () => { setChatId(where.id); setView('chat') }}
                        onAnswer={state.canWrite ? async (text) => {
                          // Answered in place, as in the channel: a reply to the published question.
                          if (text.length > MAX_MESSAGE_LENGTH) return tc('messageTooLong')
                          try {
                            await chat?.post(e.channelId, text, e.questionMessageId)
                            void loadCards()
                            return undefined
                          } catch (failure) {
                            return reasonOf(failure, tc)
                          }
                        } : undefined}
                        t={tc}
                      />
                    )
                  })}
                </div>
              )}
              {pendingCards.length === 0 ? (
                escalations.length === 0 ? <div className="mw-empty-state"><p>{t('shell.pending-none')}</p></div> : undefined
              ) : (
                <>
                  <p className="mw-counts">{t('shell.pending-count', { count: pendingCards.length })}</p>
                  <div className="mw-queue">
                    {pendingCards.map((card) => {
                      const where = chatChannels?.find(c => c.id === card.channelId)
                      return (
                        <div key={card.id} className="mw-queue-item">
                          {where !== undefined ? (
                            <button type="button" className="mw-queue-where" onClick={() => { setChatId(where.id); setView('chat') }}>
                              {channelLabel(where, tc, state.you, team.names)}
                            </button>
                          ) : originOf(card) === 'lane' ? (
                            // Raised from a lane the decider does not read: who, never a link.
                            <span className="mw-queue-from" data-testid="queue-from-lane">{tc('webFromLane', { name: shownName(card.requestedBy, team.names) })}</span>
                          ) : originOf(card) === 'channel' ? (
                            <span className="mw-queue-from" data-testid="queue-from-channel">{tc('webFromUndecidedChannel')}</span>
                          ) : card.missionId === undefined ? undefined : (
                            // A mission's card belongs to no channel: said, not a link (missions have no screen yet).
                            <span className="mw-queue-from" data-testid="queue-from-mission">{tc('webFromMission')}</span>
                          )}
                          <WebCard
                            card={card}
                            you={state.you}
                            canDecide={card.canDecide ?? state.canAdmin === true}
                            onDecide={decideCard}
                            names={team.names}
                            mounted={mounted === undefined || mounted === 'absent' ? undefined : mounted}
                            isOwner={state.role === 'owner'}
                            offered={offered}
                            roles={roles}
                            channel={chatChannels?.find(c => c.id === card.channelId)}
                            agents={new Map(chatAgents.map(a => [a.id, a]))}
                            readNotes={readNotes}
                            t={tc}
                          />
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
            </section>
          )}
          {view !== 'memory' ? undefined : (
            <MemoryScreen
              face={chat ?? {}}
              channels={chatChannels ?? []}
              you={state.you}
              agents={chatAgents}
              names={team.names}
              title={t('shell.memory')}
              t={tc}
              fallback={(
                <section className="mw-screen" data-testid="team-memory">
                  <h1 className="mw-title">{t('shell.memory')}</h1>
                  <p className="mw-intro">{t('shell.memory-intro')}</p>
                  {/* The base did not answer: no column, never an empty memory (« Rien de retenu ») where it is unread. */}
                  {state.memoryUnavailable === true ? <p className="mw-empty" role="alert" data-testid="memory-unavailable">{t('shell.memory-unavailable')}</p> : (
                    <div className="mw-memory-columns">
                      {MEMORY_COLUMNS.map((column) => {
                        const notes = state.memories.filter(memory => memory.scope === column.scope)
                        return (
                          <section key={column.scope} className="mw-memory-column" aria-label={t(column.title)}>
                            <h2 className="mw-memory-title"><Icon name={column.icon} />{t(column.title)}</h2>
                            <p className="mw-memory-help">{t(column.help)}</p>
                            {notes.length === 0 ? <p className="mw-memory-none">{t('shell.memory-none')}</p> : notes.map(memory => (
                              <article key={memory.id} className="mw-memory-card" data-testid="team-memory-card">
                                <p className="mw-memory-text">{memory.text.slice(0, NOTE_TEXT_MAX)}</p>
                                <p className="mw-memory-meta">
                                  <span className="mw-chip">{t(kindOf(memory.kind))}</span>
                                  {t('shell.memory-kept-by', { name: shownName(memory.createdBy, team.names) })}
                                </p>
                              </article>
                            ))}
                          </section>
                        )
                      })}
                    </div>
                  )}
                </section>
              )}
            />
          )}
          {view !== 'channels' ? undefined : (
            <section className="mw-screen" data-testid="team-channels">
              <h1 className="mw-title">{t('shell.channels')}</h1>
              {chatChannels === undefined
                ? <p className="mw-empty">{chatError === undefined ? t('ui.chargement-de-l-espace') : `${tc('notServed')} (${chatError})`}</p>
                : (
                  <div className="mw-card mw-capped">
                    <ChannelList
                      channels={chatChannels.filter(c => c.kind === 'team')}
                      selected={undefined}
                      onSelect={(id) => { setChatId(id); setView('chat') }}
                      onCreate={createChat}
                      t={tc}
                    />
                  </div>
                )}
            </section>
          )}
          {view !== 'agents' ? undefined : (
            <section className="mw-screen" data-testid="team-agents">
              <div className="mw-screen-head">
                <h1 className="mw-title">{t('shell.agents')}</h1>
                {/* Owners and admins declare and change agents (Stéphane, 15/11). */}
                {!canManageAgents || editing !== undefined ? undefined : (
                  <button type="button" className="mw-primary" onClick={() => { setEditing('new') }}>{tc('agentNew')}</button>
                )}
              </div>
              {editing === undefined || chat === undefined ? undefined : (
                <TeamAgentForm
                  key={editing === 'new' ? 'new' : editing.id}
                  agent={editing === 'new' ? undefined : editing}
                  models={modelsOf(chatAgents)}
                  mounted={mounted === undefined || mounted === 'absent' ? [] : mounted}
                  canRaiseCeiling={state.role === 'owner'}
                  skills={skills}
                  onSave={saveAgent}
                  onCancel={() => { setEditing(undefined) }}
                  t={tc}
                />
              )}
              {viewing === undefined || editing !== undefined ? undefined : (
                <TeamAgentSheet
                  key={viewing.id}
                  agent={chatAgents.find(a => a.id === viewing.id) ?? viewing}
                  agents={chatAgents}
                  schedules={schedulesServed === true ? chat : undefined}
                  skills={skills}
                  channels={chatChannels ?? []}
                  mounted={mounted === undefined || mounted === 'absent' ? undefined : mounted}
                  names={team.names}
                  roles={roles}
                  onRole={(roleId) => { setViewing(undefined); setRolesPane({ open: roleId }); setView('settings') }}
                  onEdit={canManageAgents ? () => { const agent = viewing; setViewing(undefined); void openAgent(agent) } : undefined}
                  onClose={() => { setViewing(undefined) }}
                  t={tc}
                />
              )}
              {/* Only where the core served the skills (a 404, a refusal: no section, never a « loading » left). */}
              {chat?.skills === undefined || skills === undefined ? undefined : (
                <SkillsSection
                  skills={skills}
                  canManage={canManageAgents}
                  onCreate={chat.createSkill === undefined ? undefined : markdown => writeSkill(() => chat.createSkill?.(markdown) ?? Promise.reject(new Error('no route')))}
                  onUpdate={chat.updateSkill === undefined ? undefined
                    : (slug, markdown, version) => writeSkill(() => chat.updateSkill?.(slug, { markdown, version }) ?? Promise.reject(new Error('no route')))}
                  agents={chatAgents}
                  onAttach={chat.updateAgent === undefined ? undefined : async (agentId, slug, attach, seen) => {
                    // From the skill's card. The agent is read again just before: a list changed
                    // meanwhile (someone attached or detached another skill) is said, never overwritten.
                    try {
                      // The core applies one change on the agent as it is (#145): nothing to compare.
                      if (chat.changeSkill !== undefined) {
                        await chat.changeSkill(agentId, attach ? { add: slug } : { remove: slug })
                        setChatAgents(await chat.agents())
                        return undefined
                      }
                      // An older core: the whole list, built from the agent read again just before.
                      const all = await chat.agents()
                      const fresh = all.find(a => a.id === agentId)
                      if (fresh === undefined) {
                        setChatAgents(all)
                        return tc('agentGone')
                      }
                      const now = fresh.skills ?? []
                      if ([...now].sort().join(',') !== [...seen].sort().join(',')) {
                        // Refused, and the agents just read are shown: the next click starts from them.
                        setChatAgents(all)
                        return tc('skillAttachChanged')
                      }
                      const chosen = attach ? [...now, slug] : now.filter(s => s !== slug)
                      await chat.updateAgent?.(agentId, { skills: chosen })
                      setChatAgents(await chat.agents())
                      return undefined
                    } catch (failure) {
                      return agentRefusal(failure, tc)
                    }
                  }}
                  onDelete={chat.deleteSkill === undefined ? undefined : async (slug) => {
                    try {
                      await chat.deleteSkill?.(slug)
                      void loadSkills()
                      void chat.agents().then(setChatAgents, () => undefined)
                      return undefined
                    } catch (failure) {
                      return reasonOf(failure, tc)
                    }
                  }}
                  t={tc}
                />
              )}
              {unattributed === undefined || unattributed <= 0 ? undefined : (
                <p className="mw-counts" data-testid="agents-unattributed">
                  {tc('agentsMonthUnattributed', {
                    total: euros(chatAgents.reduce((sum, a) => sum + (a.eurThisMonth ?? 0), 0) + unattributed),
                    councils: euros(unattributed),
                  })}
                </p>
              )}
              {chatAgents.filter(a => a.retiredAt === undefined).length === 0 ? (
                <div className="mw-empty-state"><p>{t('shell.agents-none')}</p></div>
              ) : (
                <ul className="mw-tiles">
                  {chatAgents.filter(a => a.retiredAt === undefined).map((agent) => {
                    const body = (
                      <>
                        <span className="mw-tile-title"><Icon name="Bot" className="mw-slate" />{agent.name}</span>
                        <span className="mw-tile-text">@{agent.handle} · {agent.model}</span>
                        <span className="mw-tile-text">{tc('agentMonth', { spent: euros(agent.eurThisMonth ?? 0), ceiling: euros(agent.eurPerMonth) })}</span>
                      </>
                    )
                    return (
                      <li key={agent.id} data-testid="team-agent">
                        <button
                          type="button"
                          className="mw-tile mw-tile-link"
                          aria-label={tc('sheetOpen', { name: agent.name })}
                          aria-expanded={viewing?.id === agent.id}
                          onClick={() => { setEditing(undefined); setViewing(held => (held?.id === agent.id ? undefined : agent)) }}
                        >
                          {body}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )}
          {view !== 'agents-space' || agentsSpace === undefined || chat === undefined ? undefined : (
            <AgentsSpaceScreen
              chat={chat}
              space={agentsSpace}
              agents={chatAgents}
              owner={state.role === 'owner'}
              names={team.names}
              nameOf={subject => shownName(subject, team.names)}
              openCard={(id) => {
                // A card opens where it is decided, if this reader can see it: its channel, or « À traiter ».
                const card = chatCards?.find(c => c.id === id)
                if (card === undefined) return undefined
                const where = chatChannels?.find(c => c.id === card.channelId)
                if (where !== undefined) return () => { setChatId(where.id); setView('chat') }
                return pendingCards.some(c => c.id === id) ? () => { setView('pending') } : undefined
              }}
              you={state.you}
              onChanged={loadChat}
              t={tc}
            />
          )}
          {view !== 'machine' || !machinesOn || chat === undefined ? undefined : (
            <MachineScreen face={chat} canSeeMembers={state.canAdmin === true} names={team.names} title={t('shell.machine')} t={tc} />
          )}
          {view !== 'scheduled' || !scheduledOn ? undefined : (
            <ScheduledScreen
              api={api}
              missions={state.missions}
              onMissionsChanged={() => { void load() }}
              automations={team.owner === true}
              tasks={chat === undefined || schedulesServed !== true ? undefined : {
                face: chat,
                agents: chatAgents,
                where: destination => (destination.kind === 'lane'
                  ? destination.member.toLowerCase() === state.you.toLowerCase()
                    ? tc('scheduleMyLane') : tc('scheduleLaneOf', { name: shownName(destination.member, team.names) })
                  : chatChannels?.find(c => c.id === destination.channelId) === undefined ? tc('scheduleUnreadChannel')
                    : `# ${chatChannels.find(c => c.id === destination.channelId)?.title ?? ''}`),
              }}
              title={t('shell.scheduled')}
              onLane={() => {
                if (laneOfOwner !== undefined) setChatId(laneOfOwner.id)
                setView('chat')
              }}
              t={tc}
            />
          )}
          {view !== 'connections' || chat?.connections === undefined ? undefined : (
            <ConnectionsScreen key={connectionOpen ?? ''} face={chat} open={connectionOpen} t={tc} />
          )}
          {view !== 'team-connections' || chat?.teamConnections === undefined ? undefined : (
            <TeamConnectionsScreen face={chat} catalogue={connectionRows} names={team.names} t={tc} />
          )}
          {view !== 'domains' || team.owner !== true || chat?.domains === undefined ? undefined : (
            <DomainsScreen face={chat} names={team.names} t={tc} />
          )}
          {view !== 'direct-new' || !directsOn ? undefined : (
            <NewDirectScreen
              // A fresh sheet for each opening: « Ajouter » on another direct starts from its own people.
              key={directDraft.preset.join(',')}
              members={(state.members ?? []).map(m => m.subject).filter(m => m.toLowerCase() !== state.you.toLowerCase())}
              // Alone only on a list read that holds the reader and nobody else; a failed read is said as such.
              alone={membersRead === 'read' && aloneIn(state.members, state.you)}
              membersUnread={membersRead === 'failed'}
              onRetryMembers={() => { void load() }}
              names={team.names}
              max={directMax}
              preset={directDraft.preset}
              widening={directDraft.widening}
              onOpen={openDirect}
              t={tc}
            />
          )}
          {view !== 'settings' ? undefined : (
            <section className="mw-screen" data-testid="team-settings" style={rolesPane !== undefined && rolesOn ? { display: 'none' } : undefined}>
              <h1 className="mw-title">{t('shell.settings')}</h1>
              <ul className="mw-tiles">
                <li>
                  <button type="button" className="mw-tile mw-tile-link" onClick={() => { setView('activity') }}>
                    <span className="mw-tile-title"><Icon name="Activity" className="mw-slate" />{t('ui.activite')}</span>
                    <span className="mw-tile-text">{t('shell.settings-activity')}</span>
                  </button>
                </li>
                {state.canAdmin !== true ? undefined : (
                  <li>
                    <button type="button" className="mw-tile mw-tile-link" onClick={() => { setView('admin') }}>
                      <span className="mw-tile-title"><Icon name="UserCog" className="mw-slate" />{t('ui.administration')}</span>
                      <span className="mw-tile-text">{t('shell.settings-admin')}</span>
                    </button>
                  </li>
                )}
                {!connectionsOn ? undefined : (
                  <li>
                    <button type="button" className="mw-tile mw-tile-link" data-testid="settings-connections" onClick={() => { setView('connections') }}>
                      <span className="mw-tile-title"><Icon name="Plug" className="mw-slate" />{tc('myConnTitle')}</span>
                      <span className="mw-tile-text">{tc('myConnTile')}</span>
                    </button>
                  </li>
                )}
                {!teamConnectionsOn ? undefined : (
                  <li>
                    <button type="button" className="mw-tile mw-tile-link" data-testid="settings-team-connections" onClick={() => { setView('team-connections') }}>
                      <span className="mw-tile-title"><Icon name="Plug" className="mw-slate" />{tc('teamConnTitle')}</span>
                      <span className="mw-tile-text">{tc('teamConnTile')}</span>
                    </button>
                  </li>
                )}
                {team.owner !== true || !domainsOn ? undefined : (
                  <li>
                    <button type="button" className="mw-tile mw-tile-link" data-testid="settings-domains" onClick={() => { setView('domains') }}>
                      <span className="mw-tile-title"><Icon name="Lock" className="mw-slate" />{tc('domainsTitle')}</span>
                      <span className="mw-tile-text">{tc('domainsTile')}</span>
                    </button>
                  </li>
                )}
                {!rolesOn ? undefined : (
                  <li>
                    <button type="button" className="mw-tile mw-tile-link" data-testid="settings-roles" onClick={() => { setRolesPane({ open: undefined }) }}>
                      <span className="mw-tile-title"><Icon name="Bot" className="mw-slate" />{tc('rolesTitle')}</span>
                      <span className="mw-tile-text">{tc('rolesTile')}</span>
                    </button>
                  </li>
                )}
                {team.advancedHref === undefined ? undefined : (
                  <li>
                    <a className="mw-tile mw-tile-link" data-testid="advanced-mode" href={team.advancedHref}>
                      <span className="mw-tile-title"><Icon name="Settings2" className="mw-slate" />{t('shell.advanced')}</span>
                      <span className="mw-tile-text">{t('shell.advanced-hint')}</span>
                    </a>
                  </li>
                )}
              </ul>
            </section>
          )}
          {view !== 'settings' || rolesPane === undefined || !rolesOn || chat === undefined ? undefined : (
            <RolesScreen
              key={rolesPane.open ?? ''}
              face={chat}
              agents={chatAgents}
              open={rolesPane.open}
              // Proposing a role is deciding the space's rules: rights.write (canAdmin), not workflows.write.
              canPropose={state.canAdmin === true}
              nameOf={subject => shownName(subject, team.names)}
              onAgent={(agent) => { setRolesPane(undefined); setEditing(undefined); setViewing(agent); setView('agents') }}
              onSchedules={scheduledOn ? () => { setRolesPane(undefined); setView('scheduled') } : undefined}
              onLane={() => {
                const lane = chatChannels?.find(c => c.kind === 'solo')
                // The template's card was put meanwhile: the cards are read again before the lane shows.
                void loadCards()
                setRolesPane(undefined)
                if (lane !== undefined) setChatId(lane.id)
                setView('chat')
              }}
              onBack={() => { setRolesPane(undefined) }}
              t={tc}
            />
          )}
        </>
      )}
      {search === undefined ? undefined : (
        <div className="mndt-search-overlay" role="dialog" aria-modal="true" aria-label={t('ui.recherche')}>
          <div className="mndt-search-box">
            <input
              className="mndt-input mndt-search-input"
              value={search}
              autoFocus
              placeholder={t('ui.chercher-une-mission-un-brief-une-approbation')}
              onChange={(event) => { setSearch(event.target.value); setSearchIndex(0) }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setSearch(undefined)
                else if (event.key === 'ArrowDown') { event.preventDefault(); setSearchIndex(previous => Math.min(previous + 1, Math.max(searchHits.length - 1, 0))) }
                else if (event.key === 'ArrowUp') { event.preventDefault(); setSearchIndex(previous => Math.max(previous - 1, 0)) }
                else if (event.key === 'Enter') { const hit = searchHits[searchIndex]; if (hit !== undefined) openSearchHit(hit) }
              }}
            />
            <div className="mndt-search-results">
              {searchMemoryOff && search.trim() !== ''
                ? <p className="mndt-empty" role="status" data-testid="search-memory-unavailable">{t('shell.search-memory-unavailable')}</p>
                : undefined}
              {searchHits.length === 0 ? <p className="mndt-empty">{search.trim() === '' ? t('ui.tapez-un-mot-pour-chercher') : t('ui.aucun-resultat')}</p> : undefined}
              {searchHits.map((hit, index) => (
                <button
                  key={`${hit.kind}-${hit.id}`}
                  type="button"
                  className="mndt-search-row"
                  data-active={index === searchIndex}
                  onMouseEnter={() => { setSearchIndex(index) }}
                  onClick={() => { openSearchHit(hit) }}
                >
                  <span className="mndt-search-kind">{hit.kind}</span>
                  <span className="mndt-search-label">{hit.label}</span>
                  <span className="mndt-search-detail">{hit.detail}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>,
  )
}


/** @param postId - a post id. @returns the mission id it points at, when it is a mission. */
function postIdOf(postId: string): string {
  return postId.startsWith('mission:') ? postId.slice('mission:'.length) : ''
}

/** One post in the feed. */
function PostView(props: {
  post: Post
  t: MndtTranslate
  busy: string | undefined
  canDecide: boolean
  isYou: boolean
  open: boolean
  onToggle(): void
  onDecide(id: string, decision: 'approved' | 'rejected', reason?: string): void
  onTrack(id: string, action: 'cancel' | 'retry'): void
}) {
  const { post, t, busy, canDecide, isYou, open } = props
  const [refusing, setRefusing] = useState(false)
  const [reason, setReason] = useState('')
  const toggle = (): void => { props.onToggle() }
  const decide = (id: string, decision: 'approved' | 'rejected', why?: string): void => { props.onDecide(id, decision, why) }
  const body = post.body
  if (body.kind === 'event') {
    return (
      <div className="mndt-event-post">
        <span className="mndt-event-time">{clockOf(body.at)}</span>
        <span className="mndt-event-actor">{subjectLabel(body.actor, t)}</span>
        <span className="mndt-event-text">{sentenceOf(body.action, t)} : {subjectLabel(body.subject, t)}</span>
      </div>
    )
  }
  if (body.kind === 'approval') {
    return (
      <article className="mndt-post-card" data-kind="approval">
        <div className="mndt-post-head">
          <span className="mndt-post-kind">{t('ui.approbation-requise')}</span>
          <span className="mndt-pill" data-tone="write">{body.approvalKind}</span>
          <span className="mndt-post-time">{clockOf(body.at)}</span>
        </div>
        <p className="mndt-post-title">{body.title}</p>
        <p className="mndt-post-meta">{t('ui.demandee-par')} {body.author}</p>
        <div className="mndt-post-actions">
          <button
            type="button"
            className="mndt-button"
            data-variant="primary"
            disabled={!canDecide || isYou || busy === body.id}
            onClick={() => { decide(body.id, 'approved') }}
          >{t('ui.approuver')}</button>
          {refusing ? undefined : (
            <button
              type="button"
              className="mndt-button"
              disabled={!canDecide || isYou || busy === body.id}
              onClick={() => { setRefusing(true) }}
            >{t('ui.refuser')}</button>
          )}
          {isYou ? <span className="mndt-post-note">{t('ui.vous-avez-demande-cette-decision-un-autre')}</span> : undefined}
          {!isYou && !canDecide ? <span className="mndt-post-note">{t('ui.seul-un-owner-ou-un-admin-peut')}</span> : undefined}
        </div>
        {refusing ? (
          <div className="mndt-refusal">
            <textarea
              className="mndt-input"
              placeholder={t('ui.motif-du-refus-conserve-dans-le-journal')}
              value={reason}
              onChange={(event) => { setReason(event.target.value) }}
            />
            <div className="mndt-post-actions">
              <button
                type="button"
                className="mndt-button"
                data-variant="primary"
                disabled={reason.trim() === ''}
                onClick={() => { decide(body.id, 'rejected', reason.trim()); setRefusing(false) }}
              >{t('ui.confirmer-le-refus')}</button>
              <button
                type="button"
                className="mndt-button"
                onClick={() => { setRefusing(false); setReason('') }}
              >{t('ui.annuler')}</button>
            </div>
          </div>
        ) : undefined}
      </article>
    )
  }
  if (body.kind === 'brief') {
    const preview = body.markdown.replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 220)
    return (
      <article className="mndt-post-card" data-kind="brief">
        <div className="mndt-post-head">
          <span className="mndt-post-kind">{t('ui.brief')}</span>
          <span className="mndt-role">{t('ui.agent')}</span>
          <span className="mndt-post-time">{clockOf(body.at)}</span>
        </div>
        <p className="mndt-post-title">{body.title}</p>
        <p className="mndt-post-body">{preview}{preview.length >= 220 ? '...' : ''}</p>
      </article>
    )
  }
  return (
    <article className="mndt-post-card" data-kind="mission" data-mission={post.id}>
      <div className="mndt-post-head">
        <span className="mndt-post-kind">{t('ui.mission')} {body.title}</span>
        <span className="mndt-role" data-agent={body.author.includes('@') ? undefined : 'true'}>{body.author}</span>
        <span className="mndt-pill" data-tone="state">{body.status}</span>
        <span className="mndt-post-time">{clockOf(body.at)}</span>
      </div>
      <p className="mndt-post-body">{body.prompt}</p>
      <div className="mndt-post-actions">
        <span className="mndt-tag">{body.visibility === 'team' ? t('ui.equipe-2') : t('ui.privee')}</span>
        {body.mandate === undefined ? undefined : <span className="mndt-tag">{body.mandate.slice(0, 32)}</span>}
        {body.error === undefined ? undefined : <span className="mndt-error mndt-error-banner">{body.error}</span>}
        {body.toolsUnavailable.length === 0 ? undefined : (
          // A briefing written without its facts says so on the mission, before anyone reads the brief as complete.
          <span className="mndt-hint" role="note" data-testid="mission-tools-unavailable">
            {t('ui.mission-sans-outils', { servers: body.toolsUnavailable.join(', ') })}
          </span>
        )}
        {body.brief === undefined ? undefined : (
          <button type="button" className="mndt-button" onClick={toggle}>{open ? t('ui.masquer-le-brief') : t('ui.ouvrir-le-brief')}</button>
        )}
        {body.status === 'failed' ? (
          <button type="button" className="mndt-button" onClick={() => { props.onTrack(postIdOf(post.id), 'retry') }}>
            {t('ui.relancer')}
          </button>
        ) : undefined}
        {body.status !== 'queued' && body.status !== 'running' ? undefined : (
          <button
            type="button"
            className="mndt-button"
            disabled={!isYou && !canDecide}
            onClick={() => { props.onTrack(postIdOf(post.id), 'cancel') }}
          >{t('ui.annuler')}</button>
        )}
      </div>
      {open && body.brief !== undefined ? <div className="mndt-brief-body">{renderBrief(body.brief.markdown)}</div> : undefined}
    </article>
  )
}

/** @param role - a role of the grant table. @param t - the copy. @returns its name for a person. */
function roleWord(role: string, t: MndtTranslate): string {
  return role === 'owner' ? t('shell.role-owner')
    : role === 'admin' ? t('shell.role-admin')
      : role === 'operator' ? t('shell.role-operator')
        : role === 'viewer' ? t('shell.role-viewer') : role
}

/**
 * A choice among a few values, as buttons side by side rather than a drop-down (Stéphane's rule):
 * every option is visible, one click chooses.
 */
function Segmented<V extends string>(props: {
  readonly label: string
  readonly value: V
  readonly options: readonly { readonly value: V; readonly label: string }[]
  readonly onChange: (value: V) => void
  readonly disabled?: boolean
}): ReactNode {
  return (
    <div className="mndt-segmented" role="group" aria-label={props.label}>
      {props.options.map(option => (
        <button
          key={option.value}
          type="button"
          className="mndt-segment"
          aria-pressed={option.value === props.value}
          disabled={props.disabled === true}
          onClick={() => { if (option.value !== props.value) props.onChange(option.value) }}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
