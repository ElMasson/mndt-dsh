/**
 * Messages directs (B5): a conversation of two or a few people, readable by its members alone, with
 * the agents every participant may use (the core serves that intersection). A direct is a channel:
 * the same thread, cards and turns; only how it is named, opened, widened and left lives here.
 */
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { ChatChannel } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'
import { Icon } from './Icons.tsx'
import { shownName } from './TeamFeed.tsx'

/**
 * A direct's name: the other participants, by their shown names. No title is ever invented.
 * @param c - the direct. @param you - the reader. @param names - the team's names. @param t - the copy.
 * @returns « Sophie, Marc », or « Toi seul » once everyone else left.
 */
export function directLabel(
  c: Pick<ChatChannel, 'members'>,
  you: string | undefined,
  names: Readonly<Record<string, string>> | undefined,
  t: ChatTranslate,
): string {
  const me = you?.trim().toLowerCase()
  const others = c.members.filter(m => m.trim().toLowerCase() !== me)
  return others.length === 0
    ? t('directAloneLabel')
    : others.map(m => shownName(m, names)).join(', ')
}

/**
 * How any channel is named on screen: the lane, a direct by its people, a team channel by its title.
 * @returns the label.
 */
export function channelLabel(
  c: Pick<ChatChannel, 'kind' | 'members' | 'title' | 'name'>,
  t: ChatTranslate,
  you: string | undefined,
  names: Readonly<Record<string, string>> | undefined,
): string {
  if (c.kind === 'solo') return t('lane')
  if (c.kind === 'direct') return directLabel(c, you, names, t)
  return `# ${c.title || c.name}`
}

/**
 * The channels the page may show, filtered once at the source. A direct appears only where the page
 * serves directs, and only if the reader is among its members, whatever the core sent: absence is
 * refusal (an unknown reader sees no direct).
 * @param all - the channels as served. @param directsOn - whether the page serves directs.
 * @param you - the reader. @returns the channels to show.
 */
export function shownChannels(all: readonly ChatChannel[], directsOn: boolean, you: string | undefined): readonly ChatChannel[] {
  const me = you?.trim().toLowerCase() ?? ''
  return all.filter(c => c.kind !== 'direct'
    || (directsOn && me !== '' && c.members.some(m => m.trim().toLowerCase() === me)))
}

/**
 * The most people a direct may hold, as the core serves it (`{ maxMembers }`).
 * @param raw - the body. @returns a whole number of at least 2, or undefined (no limit read: the core refuses).
 */
export function directLimitOf(raw: unknown): number | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const max = (raw as { readonly maxMembers?: unknown }).maxMembers
  return typeof max === 'number' && Number.isInteger(max) && max >= 2
    ? max
    : undefined
}

/**
 * @param failure - what `openDirect` threw. @param t - the copy.
 * @returns the fixed sentence of its code; any other refusal, the generic one (never the served text).
 */
export function directRefusal(failure: unknown, t: ChatTranslate): string {
  const code = failure instanceof ChatRefusal ? failure.code : undefined
  if (code === 'too-many-members') return t('directTooMany')
  if (code === 'not-a-member') return t('directNotMember')
  if (code === 'no-one-else') return t('directNoOneElse')
  if (code === 'invalid-members') return t('directInvalidMembers')
  return t('directRefused')
}


/**
 * « Nouveau message »: an « À » field that completes among the space's members (chips, no
 * dropdown), then « Ouvrir ». The core opens the direct of exactly these people, or the one that
 * already exists: never two directs for the same group. « Ajouter » on a direct opens this same
 * sheet, its people already in, and says that the newcomers will not see the history.
 */
export function NewDirectScreen(props: {
  /** The space's members one may write to, the reader excluded. */
  readonly members: readonly string[]
  readonly names?: Readonly<Record<string, string>> | undefined
  /** The most people a direct holds, the reader included; undefined when not served. */
  readonly max?: number | undefined
  /** The people already in (« Ajouter » on a direct). */
  readonly preset?: readonly string[] | undefined
  /** Set when widening a direct: the history stays with the first conversation. */
  readonly widening?: boolean | undefined
  /**
   * The space's list was read and holds the reader alone (23/12, Stéphane alone today): said in place of
   * the field, with nothing to open; never assumed while the list is not read.
   */
  readonly alone?: boolean | undefined
  /** The space's members could not be read: said in place of the field, never « seul » nor « aucun ». */
  readonly membersUnread?: boolean | undefined
  /** Read the members again, from the « pas lisible » sentence. */
  readonly onRetryMembers?: (() => void) | undefined
  /** Open the direct; resolves to the refusal's sentence, or undefined once open. */
  readonly onOpen: (members: readonly string[]) => Promise<string | undefined>
  readonly t: ChatTranslate
}): ReactNode {
  const { t } = props
  const [chosen, setChosen] = useState<readonly string[]>(props.preset ?? [])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    field.current?.focus()
  }, [])
  const full = props.max !== undefined && chosen.length + 1 >= props.max
  const needle = query.trim().toLowerCase()
  // A search over the people listed, to type less: no rule about who may be reached (the core's).
  const offered =
    needle === ''
      ? []
      : props.members
        .filter(m => !chosen.includes(m))
        .filter(
          m =>
            shownName(m, props.names).toLowerCase().includes(needle) ||
              m.toLowerCase().includes(needle),
        )
        .slice(0, 6)
  const add = (member: string): void => {
    if (full || chosen.includes(member)) return
    setChosen([...chosen, member])
    setQuery('')
    setError(undefined)
    field.current?.focus()
  }
  const open = async (): Promise<void> => {
    if (busy || chosen.length === 0) return
    setBusy(true)
    const refused = await props.onOpen(chosen)
    setBusy(false)
    setError(refused)
  }
  return (
    <section className="mw-screen" data-testid="new-direct">
      <h1 className="mw-title">{t('directNewTitle')}</h1>
      {props.widening === true ? (
        <p className="mw-intro" data-testid="direct-widening">
          {t('directAddHint')}
        </p>
      ) : undefined}
      {props.membersUnread === true && chosen.length === 0 ? (
        <div className="mw-card">
          <p className="mw-ctx-small" role="status" data-testid="direct-members-unread">{t('directMembersUnread')}</p>
          {props.onRetryMembers === undefined ? undefined : (
            <button type="button" className="mw-text-button" onClick={props.onRetryMembers}>{t('directMembersRetry')}</button>
          )}
        </div>
      ) : props.alone === true && chosen.length === 0 ? (
        <div className="mw-card">
          <p className="mw-ctx-small" data-testid="direct-space-alone">{t('directSpaceAlone')}</p>
        </div>
      ) : (
        <div className="mw-card">
          <label className="mw-field">
            <span>{t('directTo')}</span>
            <span className="mw-chips" data-testid="direct-chosen">
              {chosen.map(m => (
                <span key={m} className="mw-chip">
                  {shownName(m, props.names)}
                  <button
                    type="button"
                    className="mw-text-button"
                    aria-label={t('directRemove', {
                      name: shownName(m, props.names),
                    })}
                    onClick={() => {
                      setChosen(chosen.filter(c => c !== m))
                    }}
                  >
                    <Icon name="X" />
                  </button>
                </span>
              ))}
            </span>
            <input
              ref={field}
              className="mw-input"
              value={query}
              disabled={full}
              placeholder={t('directToHint')}
              aria-describedby="direct-later"
              autoComplete="off"
              onChange={(event) => {
                setQuery(event.currentTarget.value)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  const only = offered.length === 1 ? offered[0] : undefined
                  if (only !== undefined) add(only)
                  else if (query.trim() === '') void open()
                }
              }}
            />
          </label>
          {/* Seen live (23/12): the message pasted in « À ». Where it is written is said under the field. */}
          <p className="mw-ctx-small mw-ctx-muted" id="direct-later" data-testid="direct-later">{t('directLater')}</p>
          {full ? (
            <p className="mw-ctx-muted" data-testid="direct-full">
              {t('directMax', { n: props.max ?? 0 })}
            </p>
          ) : undefined}
          {needle === '' || full ? undefined : offered.length === 0 ? (
            <p className="mw-ctx-muted" role="status" data-testid="direct-no-match">{t('directNoMatch')}</p>
          ) : (
            <ul className="mw-ctx-actions" data-testid="direct-offered">
              {offered.map(m => (
                <li key={m}>
                  <button
                    type="button"
                    className="mw-secondary"
                    onClick={() => {
                      add(m)
                    }}
                  >
                    {shownName(m, props.names)}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="mw-ctx-actions">
            <button
              type="button"
              className="mw-primary"
              disabled={busy || chosen.length === 0}
              onClick={() => {
                void open()
              }}
            >
              {t('directOpen')}
            </button>
          </div>
          {error === undefined ? undefined : (
            <p role="alert" className="mw-decide-error">
              {error}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

/**
 * A direct's head: its people, its kind, and its two gestures: « Ajouter » (a new conversation)
 * and « Quitter la conversation », confirmed in place.
 */
export function DirectHead(props: {
  readonly channel: ChatChannel
  readonly you: string | undefined
  readonly names?: Readonly<Record<string, string>> | undefined
  /** Absent when the core opens no direct. */
  readonly onAdd?: (() => void) | undefined
  /** Absent when the core serves no leaving; resolves to the refusal's sentence, or undefined once left. */
  readonly onLeave?: (() => Promise<string | undefined>) | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { t } = props
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const leave = props.onLeave
  return (
    <header className="mw-channel-head" data-testid="direct-head">
      <div>
        <h1 className="mw-title">
          {directLabel(props.channel, props.you, props.names, t)}
        </h1>
        <p className="mw-subtitle">{t('directKind')}</p>
      </div>
      <div className="mw-ctx-actions">
        {props.onAdd === undefined ? undefined : (
          <button type="button" className="mw-secondary" onClick={props.onAdd}>
            <Icon name="UserPlus" /> {t('directAdd')}
          </button>
        )}
        {leave === undefined ? undefined : confirming ? (
          <span className="mw-decide-buttons" data-testid="direct-leave">
            <span className="mw-ctx-small">{t('directConfirmLeave')}</span>
            <button
              type="button"
              className="mw-primary"
              disabled={busy}
              onClick={() => {
                setBusy(true)
                void leave().then((refused) => {
                  setBusy(false)
                  setError(refused)
                  setConfirming(false)
                })
              }}
            >
              {t('directLeave')}
            </button>
            <button
              type="button"
              className="mw-secondary"
              disabled={busy}
              onClick={() => {
                setConfirming(false)
              }}
            >
              {t('cancel')}
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="mw-text-button"
            onClick={() => {
              setConfirming(true)
            }}
          >
            {t('directLeave')}
          </button>
        )}
      </div>
      {error === undefined ? undefined : (
        <p role="alert" className="mw-decide-error">
          {error}
        </p>
      )}
    </header>
  )
}
