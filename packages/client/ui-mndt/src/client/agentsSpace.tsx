/**
 * L'espace des agents (B7, note du 04/12) : un canal où seuls les agents écrivent, un seul par
 * tenant, lu par tous les membres. Il n'apparaît que si le cœur le sert (un canal `kind: "agents"`
 * dans `GET /channels`, exactement un) ; toute autre forme vaut absence. Le titre est fixe, jamais
 * le nom servi ; les cartes que ses messages ont produites se disent par une ligne fixe, sans bouton
 * (elles se décident à leur place : la lane ou « À traiter »).
 */
import { useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { ChatAgent, ChatChannel, ChatFace, ChatMessage } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'
import { ChannelThread } from './ChannelView.tsx'

/** @param channel - a channel as served. @returns whether the core serves it as the agents' space. */
export function isAgentsKind(channel: ChatChannel): boolean {
  const kind: string = channel.kind
  return kind === 'agents'
}

/**
 * @param channels - `GET /channels` as served. @returns the agents' space when the core serves
 * exactly one (decision 2 of 04/12); none, or more than one, is no space at all.
 */
export function agentsSpaceOf(
  channels: readonly ChatChannel[],
): ChatChannel | undefined {
  const spaces = channels.filter(isAgentsKind)
  return spaces.length === 1 ? spaces[0] : undefined
}

/** @param channel - the space. @returns whether it is paused, or undefined when the core does not say. */
export function pausedOf(channel: ChatChannel): boolean | undefined {
  return typeof channel.paused === 'boolean' ? channel.paused : undefined
}

/** One card a message of the space produced, as `cardRefs` serves it. */
export interface CardRef {
  readonly id: string
  readonly state: 'pending' | 'approved' | 'rejected'
  /** Who decides it: a person (their address), or the deciders' « À traiter ». */
  readonly decider:
    | { readonly kind: 'person'; readonly subject: string }
    | { readonly kind: 'deciders' }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/u
const STATES = ['pending', 'approved', 'rejected'] as const

/** @param raw - one entry of `cardRefs`. @returns it, or undefined when any part does not read. */
function cardRefOf(raw: unknown): CardRef | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const r = raw as {
    readonly id?: unknown
    readonly state?: unknown
    readonly decider?: unknown
  }
  const state = STATES.find(s => s === r.state)
  if (typeof r.id !== 'string' || !ID.test(r.id) || state === undefined)
    return undefined
  const d =
    typeof r.decider === 'object' && r.decider !== null
      ? (r.decider as { readonly kind?: unknown; readonly subject?: unknown })
      : {}
  if (d.kind === 'deciders')
    return { id: r.id, state, decider: { kind: 'deciders' } }
  if (
    d.kind === 'person' &&
    typeof d.subject === 'string' &&
    d.subject.trim() !== '' &&
    d.subject.length <= 320
  ) {
    return { id: r.id, state, decider: { kind: 'person', subject: d.subject } }
  }
  return undefined
}

/**
 * @param raw - a message's `cardRefs`. @returns each entry, undefined where it does not read (said,
 * never dropped); a field that is not a list is one unreadable entry.
 */
export function cardRefsOf(raw: unknown): readonly (CardRef | undefined)[] {
  if (raw === undefined) return []
  return Array.isArray(raw) ? raw.map(cardRefOf) : [undefined]
}

const STATE_WORD = {
  pending: 'cardRefPending',
  approved: 'cardRefApproved',
  rejected: 'cardRefRejected',
} as const

/** The fixed lines under a message of the space: to whom each card went, and where it stands. */
export function CardRefLines(props: {
  readonly refs: readonly (CardRef | undefined)[]
  readonly nameOf: (subject: string) => string
  /** Opens the card where it is decided, when the reader can see it; otherwise no link. */
  readonly openCard: (id: string) => (() => void) | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { t } = props
  if (props.refs.length === 0) return undefined
  return (
    <ul className="mw-card-refs" style={{ listStyle: 'none', margin: 0, padding: 0 }} data-testid="card-refs">
      {props.refs.map((ref, index) => {
        if (ref === undefined) {
          return (
            <li
              key={`unreadable-${index}`}
              className="mw-ctx-muted"
              data-testid="card-ref"
              data-readable="false"
            >
              {t('cardRefUnreadable')}
            </li>
          )
        }
        const state = t(STATE_WORD[ref.state])
        const open = props.openCard(ref.id)
        return (
          <li
            key={ref.id}
            className="mw-ctx-muted"
            data-testid="card-ref"
            data-state={ref.state}
          >
            {ref.decider.kind === 'deciders'
              ? t('cardRefDeciders', { state })
              : t('cardRefPerson', {
                name: props.nameOf(ref.decider.subject),
                state,
              })}
            {open === undefined ? undefined : (
              <>
                {' '}
                <button
                  type="button"
                  className="mw-text-button"
                  data-testid="card-ref-open"
                  onClick={open}
                >
                  {t('cardRefOpen')}
                </button>
              </>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** What the space's screen needs of the face. */
export type AgentsSpaceFace = ChatFace

/** @param failure - a refused pause or resume. @param t - the copy. @returns its fixed sentence. */
function gestureRefusal(failure: unknown, t: ChatTranslate): string {
  return failure instanceof ChatRefusal && failure.code === 'not-allowed'
    ? t('spaceNotAllowed')
    : t('spaceGestureRefused')
}

/**
 * The space: a fixed title, the pause for owners (a direct gesture confirmed in place, decision 4),
 * the channel's thread with no composer, and each message's cards in fixed lines.
 */
export function AgentsSpaceScreen(props: {
  readonly chat: AgentsSpaceFace
  readonly space: ChatChannel
  readonly agents: readonly ChatAgent[]
  /** The reader is an owner (`state.role`): only then the pause and the resume. */
  readonly owner: boolean
  readonly names?: Readonly<Record<string, string>> | undefined
  readonly nameOf: (subject: string) => string
  readonly openCard: (id: string) => (() => void) | undefined
  readonly you?: string | undefined
  /** The space was paused or resumed: the page reads the channels again. */
  readonly onChanged: () => Promise<void>
  readonly t: ChatTranslate
}): ReactNode {
  const { chat, space, t } = props
  const paused = pausedOf(space)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string | undefined>(undefined)
  // The gesture exists only where the core says the state (`paused` served) and the face can change it.
  const can = paused === true ? chat.resumeChannel !== undefined : chat.pauseChannel !== undefined
  const gesture: ((id: string) => Promise<void>) | undefined =
    !props.owner || paused === undefined || !can
      ? undefined
      : async (id) => {
        await (paused ? chat.resumeChannel?.(id) : chat.pauseChannel?.(id))
      }
  const act = async (): Promise<void> => {
    if (gesture === undefined) return
    setBusy(true)
    setRefused(undefined)
    try {
      await gesture(space.id)
      setAsking(false)
      await props.onChanged()
    } catch (failure) {
      setRefused(gestureRefusal(failure, t))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section
      className="mw-channel-main"
      data-testid="agents-space"
      aria-label={t('spaceTitle')}
    >
      <header className="mw-channel-head">
        <div>
          <h1 className="mw-title">{t('spaceTitle')}</h1>
          <p className="mw-subtitle">{t('spaceKind')}</p>
        </div>
        {gesture === undefined || asking ? undefined : (
          <button
            type="button"
            className="mw-secondary"
            data-testid="space-gesture"
            onClick={() => {
              setAsking(true)
              setRefused(undefined)
            }}
          >
            {paused === true ? t('spaceResume') : t('spacePause')}
          </button>
        )}
      </header>
      {!asking || gesture === undefined ? undefined : (
        <div className="mw-decide-buttons" role="alertdialog" aria-label={paused === true ? t('spaceResume') : t('spacePause')} data-testid="space-confirm">
          <p>{paused === true ? t('spaceResumeSays') : t('spacePauseSays')}</p>
          <button
            type="button"
            className="mw-primary"
            disabled={busy}
            onClick={() => {
              void act()
            }}
          >
            {paused === true ? t('spaceResumeConfirm') : t('spacePauseConfirm')}
          </button>
          <button
            type="button"
            className="mw-secondary"
            disabled={busy}
            onClick={() => {
              setAsking(false)
            }}
          >
            {t('spaceCancel')}
          </button>
        </div>
      )}
      {refused === undefined ? undefined : (
        <p role="alert" className="mw-decide-error" data-testid="space-refused">
          {refused}
        </p>
      )}
      {paused === true ? (
        <p className="mw-ctx-muted" role="status" data-testid="space-paused">
          {t('spacePaused')}
        </p>
      ) : undefined}
      <ChannelThread
        // A new thread for each space served: nothing read in one is shown in another.
        key={space.id}
        chat={chat}
        channel={space}
        agents={props.agents}
        // No card here: they are decided where they were put; a message says them in fixed lines.
        cards={[]}
        canDecide={false}
        onDecide={() => Promise.resolve(undefined)}
        you={props.you}
        names={props.names}
        canAnswer={false}
        closed={{
          label: t('spaceTitle'),
          says: t('spaceClosed'),
          foot: (m: ChatMessage) => (
            <CardRefLines
              refs={cardRefsOf(m.cardRefs)}
              nameOf={props.nameOf}
              openCard={props.openCard}
              t={t}
            />
          ),
        }}
        look="mndt-web"
        t={t}
      />
    </section>
  )
}
