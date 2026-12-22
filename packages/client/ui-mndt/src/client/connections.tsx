/**
 * Réglages → Mes connecteurs (personal connectors, phase 1): the reader's own connections, one row
 * per catalogue entry the core serves. A key is typed once, out of every conversation, sent straight
 * to the core and never read back: the field is uncontrolled, so the key never sits in the page's
 * state nor in an attribute of the DOM, and it is emptied whatever the answer. Each row shows what
 * the core says it is and offers only the gesture the core allows (`can`); an OAuth connector waits
 * for its own flow (phase 2) and offers nothing here yet.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import { isHostDown } from './hostDown.ts'
import type { ChatFace, ChatTurn } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'
import { dayLong } from './format.ts'
import { shownName } from './names.ts'

export type ConnectionsFace = Pick<ChatFace, 'connections' | 'connectKey' | 'disconnect'>

/** One connection as the page reads it. */
export interface Connection {
  readonly connector: string
  readonly label: string
  readonly kind: 'key' | 'oauth'
  /** `damaged` (A1, 11/12): a file is there that does not open as this connection; never « not connected ». */
  /** `locked`: the vault's key rotated and this row is not readable yet (A1, #207); never a gesture. */
  readonly state: 'missing' | 'connected' | 'expired' | 'damaged' | 'locked'
  /** `true` only when served so: the vault's key read (absent or anything else, not usable). */
  readonly usable: boolean
  readonly account?: string | undefined
  readonly at?: string | undefined
  readonly expiresAt?: string | undefined
  readonly can: { readonly connect: boolean; readonly disconnect: boolean }
}

/** @param value - anything. @returns it as a record, or an empty one. */
function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** @param value - anything. @returns it when a non-empty string. */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** @param value - anything. @returns it when an instant the page can show. */
function instantOf(value: unknown): string | undefined {
  const text = textOf(value)
  return text !== undefined && !Number.isNaN(Date.parse(text)) ? text : undefined
}

/**
 * Read one served row; a row the page cannot read whole is left out, never guessed.
 * @param raw - the row. @returns the connection, or undefined.
 */
function connectionOf(raw: unknown): Connection | undefined {
  const row = recordOf(raw)
  const connector = textOf(row.connector)
  const { kind, state } = row
  if (connector === undefined) return undefined
  if (kind !== 'key' && kind !== 'oauth') return undefined
  if (state !== 'missing' && state !== 'connected' && state !== 'expired' && state !== 'damaged' && state !== 'locked') return undefined
  const can = recordOf(row.can)
  return {
    connector,
    label: textOf(row.label) ?? connector,
    kind,
    state,
    // A locked row is never usable, whatever else is served: « Momentanément indisponible. », no gesture.
    usable: row.usable === true && state !== 'locked',
    account: textOf(row.account),
    at: instantOf(row.at),
    expiresAt: instantOf(row.expiresAt),
    can: { connect: can.connect === true, disconnect: can.disconnect === true },
  }
}

/**
 * The reader's connections, as served (`{ connections: [...] }`).
 * @param raw - the body. @returns the rows it could read, or undefined when it is not a list.
 */
export function connectionsOf(raw: unknown): readonly Connection[] | undefined {
  const rows = recordOf(raw).connections
  if (!Array.isArray(rows)) return undefined
  return rows.map(connectionOf).filter((c): c is Connection => c !== undefined)
}

/**
 * @param failure - a refused gesture. @param label - the connector's name. @param t - the copy.
 * @param gesture - what was refused. @returns a fixed sentence, never the served text.
 */
export function refusalOf(failure: unknown, label: string, t: ChatTranslate, gesture: 'connect' | 'disconnect'): string {
  const code = failure instanceof ChatRefusal ? failure.code : undefined
  if (code === 'key-rejected') return t('myConnKeyRejected', { label })
  if (code === 'connector-busy') return t('myConnBusy')
  // Momentary, never a refusal for good (C on the 12th): the vault or the list could not be read now.
  if (code === 'vault-unavailable') return t('vaultUnavailable')
  if (code === 'connections-unreadable') return t('myConnMomentary')
  if (isHostDown(failure)) return t('myConnMomentary')
  return t(gesture === 'connect' ? 'myConnRefused' : 'myConnDisconnectRefused')
}

/** @param c - a connection. @param t - the copy. @returns its state in one sentence. */
function stateOf(c: Connection, t: ChatTranslate): string {
  if (!c.usable) return t('myConnUnavailable')
  if (c.state === 'missing') return t('myConnMissing')
  if (c.state === 'expired') return t('myConnExpired')
  if (c.state === 'damaged') return t('myConnDamaged')
  return [
    t('myConnConnected'),
    c.account,
    c.at === undefined ? undefined : t('myConnSince', { date: dayLong(c.at) }),
    c.expiresAt === undefined ? undefined : t('myConnExpires', { date: dayLong(c.expiresAt) }),
  ].filter((part): part is string => part !== undefined && part !== '').join(' · ')
}

/** The place; nothing where the core serves no connections. */
export function ConnectionsScreen(props: {
  readonly face: ConnectionsFace
  /** A connector whose key field opens at arrival (a card's « Connecter », B2). */
  readonly open?: string | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { face, t } = props
  const [rows, setRows] = useState<readonly Connection[] | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const [busy, setBusy] = useState(false)
  const [keyFor, setKeyFor] = useState<string | undefined>(props.open)
  const [filled, setFilled] = useState(false)
  const [leaving, setLeaving] = useState<string | undefined>(undefined)
  const field = useRef<HTMLInputElement | null>(null)
  const inFlight = useRef(false)
  const load = useCallback(async (): Promise<void> => {
    try {
      const read = connectionsOf(await face.connections?.())
      setRows(read)
      setFailed(read === undefined)
    } catch {
      setRows(undefined)
      setFailed(true)
    }
  }, [face])
  useEffect(() => { void load() }, [load])
  /** Empty the key field, whatever happened: nothing of the key stays in the page. */
  const forget = (): void => {
    if (field.current !== null) field.current.value = ''
    setFilled(false)
  }
  /** One gesture at a time; what it says stays after the list is read again. */
  const act = async (c: Connection, gesture: 'connect' | 'disconnect', run: () => Promise<void>): Promise<boolean> => {
    if (inFlight.current) return false
    inFlight.current = true
    setBusy(true)
    setErrors(held => ({ ...held, [c.connector]: '' }))
    let done = false
    try {
      await run()
      done = true
    } catch (failure) {
      setErrors(held => ({ ...held, [c.connector]: refusalOf(failure, c.label, t, gesture) }))
    }
    // Refused (a DELETE's 500 without a code, say): the row stays as it was read, never re-read into a gap.
    if (done) await load()
    inFlight.current = false
    setBusy(false)
    return done
  }
  const connect = (c: Connection): void => {
    // A gesture already under way: this send is refused and the field left as typed, never lost.
    if (inFlight.current) return
    // The only read of the key: here, at the send.
    const key = field.current?.value ?? ''
    forget()
    if (key.trim() === '') return
    void act(c, 'connect', async () => {
      if (face.connectKey === undefined) throw new ChatRefusal('no route', 404, 'not-served')
      await face.connectKey(c.connector, key)
    }).then((done) => {
      if (done) setKeyFor(undefined)
    })
  }
  const disconnect = (c: Connection): void => {
    void act(c, 'disconnect', async () => {
      if (face.disconnect === undefined) throw new ChatRefusal('no route', 404, 'not-served')
      await face.disconnect(c.connector)
    }).then(() => { setLeaving(undefined) })
  }
  return (
    <section className="mw-screen" data-testid="team-connections">
      <h1 className="mw-title">{t('myConnTitle')}</h1>
      <p className="mw-intro">{t('myConnIntro')}</p>
      {failed ? <p className="mw-empty" role="alert">{t('myConnUnreadable')}</p> : undefined}
      {rows === undefined && !failed ? <p className="mw-ctx-muted">{t('loading')}</p> : undefined}
      {rows === undefined ? undefined : (
        <div className="mw-card">
          {rows.length === 0 ? <p className="mw-memory-none">{t('myConnNone')}</p> : rows.map((c) => {
            const error = errors[c.connector]
            // A gesture the core does not serve is never offered: absent route, no button (never a click that does nothing).
            // A damaged connection: « Reconnecter » (a new key replaces the file) where the core offers it,
            // « Déconnecter » where it offers that; a closed vault, nothing (coordination, 11/12).
            const keyOpen = keyFor === c.connector && c.kind === 'key' && c.usable && c.can.connect && face.connectKey !== undefined
            const offersConnect = c.kind === 'key' && c.usable && c.can.connect && face.connectKey !== undefined && !keyOpen
            return (
              <div key={c.connector} className="mw-ctx-row" data-testid="connection-row" data-connector={c.connector} data-state={c.state}>
                <p className="mw-ctx-small">
                  <span className="mw-ctx-strong">{c.label}</span>
                  {` · ${stateOf(c, t)}`}
                </p>
                {error === undefined || error === '' ? undefined : (
                  <p className="mw-decide-error" role="alert" data-testid="connection-error">{error}</p>
                )}
                {keyOpen ? (
                  <form
                    className="mw-ctx-actions"
                    data-testid="connection-key"
                    onSubmit={(event) => { event.preventDefault(); connect(c) }}
                  >
                    <label className="mw-field">
                      {t('myConnKeyLabel', { label: c.label })}
                      <input
                        ref={field}
                        className="mw-input"
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        autoFocus
                        // Whether something other than blanks is typed: a boolean kept, never the key. React's
                        // onChange hears both the typing and a browser's autofill (its native change event).
                        onChange={(event) => { setFilled(event.currentTarget.value.trim() !== '') }}
                      />
                    </label>
                    <p className="mw-ctx-muted">{t('myConnKeyHint')}</p>
                    <button type="submit" className="mw-secondary" disabled={busy || !filled}>{t(c.state === 'damaged' ? 'myConnReconnect' : 'myConnConnect')}</button>
                    <button type="button" className="mw-text-button" onClick={() => { forget(); setKeyFor(undefined) }}>{t('cancel')}</button>
                  </form>
                ) : leaving === c.connector ? (
                  <div className="mw-ctx-actions" data-testid="connection-leave">
                    <p className="mw-ctx-small">{t('myConnConfirmDisconnect', { label: c.label })}</p>
                    <button type="button" className="mw-text-button" disabled={busy} onClick={() => { disconnect(c) }}>{t('myConnDisconnect')}</button>
                    <button type="button" className="mw-text-button" onClick={() => { setLeaving(undefined) }}>{t('cancel')}</button>
                  </div>
                ) : (
                  <div className="mw-ctx-actions">
                    {offersConnect ? (
                      <button type="button" className="mw-secondary" disabled={busy} onClick={() => { setLeaving(undefined); setKeyFor(c.connector) }}>
                        {t(c.state === 'damaged' ? 'myConnReconnect' : 'myConnConnect')}
                      </button>
                    ) : undefined}
                    {c.usable && c.can.disconnect && c.state !== 'missing' && face.disconnect !== undefined ? (
                      <button type="button" className="mw-text-button" disabled={busy} onClick={() => { forget(); setKeyFor(undefined); setLeaving(c.connector) }}>
                        {t('myConnDisconnect')}
                      </button>
                    ) : undefined}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

/**
 * What the team page lends the thread about the reader's connections (B2): their rows, the way to
 * the key field, and the disconnection. Absent (the advanced page, a core without the routes), the
 * thread offers no gesture on a connection: it only says.
 */
export interface ConnectionsReach {
  /** The reader's rows, as last read; undefined while unread or unreadable. */
  readonly rows: readonly Connection[] | undefined
  /** Open Réglages → Mes connecteurs, the key field of this connector open. */
  readonly open: (connector: string) => void
  /**
   * Disconnect; resolves to the refusal's fixed sentence, or undefined once done. Absent when the
   * core serves no disconnection: then no « Déconnecter » is offered (never a gesture that does nothing).
   */
  readonly disconnect?: ((connector: string) => Promise<string | undefined>) | undefined
}

export const ConnectionsContext = createContext<ConnectionsReach | undefined>(undefined)

/**
 * The catalogue's label of a connector, read in the reader's own rows only: an id that came with a
 * card or a turn is never shown as such (it may be the model's text).
 * @param reach - the page's connections. @param connector - an id. @returns its label, or undefined.
 */
export function connectionLabel(reach: ConnectionsReach | undefined, connector: string): string | undefined {
  return reach?.rows?.find(c => c.connector === connector)?.label
}

/**
 * Whether a propose_connection card is the reader's own to act on: the API grants it (`canDecide`
 * served, never inferred from a role) AND the reader asked for it. An owner or an admin acting on
 * another person's card would act on their own account (the routes are `/me/…`).
 * @param card - a card. @param you - the reader's address. @returns true only for their own card.
 */
export function connectionCardIsYours(
  card: { readonly kind?: string; readonly requestedBy?: unknown; readonly canDecide?: unknown },
  you: string | undefined,
): boolean {
  if (card.kind !== 'propose_connection' || card.canDecide !== true || you === undefined || you.trim() === '') return false
  return typeof card.requestedBy === 'string' && card.requestedBy.trim().toLowerCase() === you.trim().toLowerCase()
}

/**
 * Whether the reader may connect this connector from the page now: a key connector, a usable
 * vault, and the core allowing it. OAuth waits for its own flow (phase 2).
 * @param reach - the page's connections. @param connector - an id. @returns the row, when it may.
 */
export function connectableHere(reach: ConnectionsReach | undefined, connector: string): Connection | undefined {
  const row = reach?.rows?.find(c => c.connector === connector)
  return row !== undefined && row.kind === 'key' && row.usable && row.can.connect ? row : undefined
}

/** @param reach - the page's connections. @param connector - an id. @returns the row, when it may be disconnected. */
export function disconnectableHere(reach: ConnectionsReach | undefined, connector: string): Connection | undefined {
  const row = reach?.rows?.find(c => c.connector === connector)
  if (reach?.disconnect === undefined) return undefined
  return row !== undefined && row.usable && row.can.disconnect && row.state !== 'missing' ? row : undefined
}

/**
 * The connectors a turn needed and its actor had no live connection for (`missingConnection`).
 * @param raw - the served field. @returns the ids, once each; nothing when unreadable.
 */
export function missingOf(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((c): c is string => typeof c === 'string' && c.trim() !== '').map(c => c.trim()))]
}

/**
 * The line under a turn that missed its actor's connections: the actor alone is offered to connect
 * them (each one the page can connect now); everyone else reads whose connection was missing.
 */
export function MissingConnection(props: {
  readonly turn: ChatTurn
  readonly you?: string | undefined
  readonly names?: Readonly<Record<string, string>> | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { turn, t } = props
  const reach = useContext(ConnectionsContext)
  const missing = missingOf(turn.missingConnection)
  if (missing.length === 0) return undefined
  const actor = typeof turn.actor === 'string' && turn.actor.trim() !== '' ? turn.actor.trim() : undefined
  const mine = actor !== undefined && props.you !== undefined && actor.toLowerCase() === props.you.trim().toLowerCase()
  // Only the catalogue's labels are said; an id the page does not know gives the generic sentence.
  const labels = missing.flatMap(c => connectionLabel(reach, c) ?? []).join(', ')
  const name = actor === undefined ? undefined : shownName(actor, props.names)
  const said = labels === ''
    ? (mine ? t('missingConnMineAny') : name === undefined ? t('missingConnSomeoneAny') : t('missingConnOtherAny', { name }))
    : (mine ? t('missingConnMine', { labels }) : name === undefined ? t('missingConnSomeone', { labels }) : t('missingConnOther', { labels, name }))
  const connectable = mine && reach !== undefined ? missing.filter(c => connectableHere(reach, c) !== undefined) : []
  return (
    <div className="mw-turn-unchecked" role="note" data-testid="missing-connection">
      <span>{said}</span>
      {connectable.length === 0 ? undefined : (
        <span className="mw-ctx-actions">
          {connectable.map(c => (
            <button key={c} type="button" className="mw-text-button" onClick={() => { reach?.open(c) }}>
              {missing.length === 1 ? t('missingConnConnect') : t('proposeConnectTitle', { label: connectionLabel(reach, c) ?? '' })}
            </button>
          ))}
        </span>
      )}
    </div>
  )
}

export type TeamConnectionsFace = Pick<ChatFace, 'teamConnections'>

/** One cell of the team's grid: who has connected what, never with which account. */
export interface TeamConnection {
  readonly member: string
  readonly connector: string
  readonly connected: boolean
  /** `damaged: true` served (A1, 11/12) on a cell not connected: said apart, never « not connected ». */
  readonly damaged: boolean
  readonly at?: string | undefined
}

/**
 * The team's connections, as served to a decider (`GET /connections`): only who and what are read,
 * any other field left out, so an account or a value the core might add is never shown.
 * @param raw - the body. @returns the cells it could read, or undefined when it is not a list.
 */
export function teamConnectionsOf(raw: unknown): readonly TeamConnection[] | undefined {
  const rows = recordOf(raw).connections
  if (!Array.isArray(rows)) return undefined
  return rows.flatMap((item): TeamConnection[] => {
    const row = recordOf(item)
    const member = textOf(row.member)
    const connector = textOf(row.connector)
    if (member === undefined || connector === undefined) return []
    const connected = row.connected === true
    return [{ member, connector, connected, damaged: !connected && row.damaged === true, at: instantOf(row.at) }]
  })
}

/**
 * Réglages → Connexions de l'équipe (B3, deciders): a grid member × connector, ✓ or —. No account,
 * no value, no gesture: each member connects their own accounts, in their own screen.
 */
export function TeamConnectionsScreen(props: {
  readonly face: TeamConnectionsFace
  /** The reader's own rows: the catalogue's order and labels. */
  readonly catalogue?: readonly Connection[] | undefined
  readonly names?: Readonly<Record<string, string>> | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { face, t } = props
  const [cells, setCells] = useState<readonly TeamConnection[] | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    const read = async (): Promise<void> => {
      try {
        // No route: unreadable, never an empty grid that looks like « nobody connected ».
        if (face.teamConnections === undefined) throw new ChatRefusal('no route', 404, 'not-served')
        const read = teamConnectionsOf(await face.teamConnections())
        if (!live) return
        setCells(read)
        setFailed(read === undefined)
      } catch {
        if (!live) return
        setCells(undefined)
        setFailed(true)
      }
    }
    void read()
    return () => { live = false }
  }, [face])
  // The columns are the reader's catalogue, in its order and with its labels: an id out of it is never
  // shown. Without the catalogue the grid cannot be read.
  const columns = (props.catalogue ?? []).map(c => c.connector)
  const labelOf = (connector: string): string => props.catalogue?.find(c => c.connector === connector)?.label ?? ''
  const unreadable = failed || (cells !== undefined && props.catalogue === undefined)
  const members = [...new Set((cells ?? []).map(c => c.member))]
    .sort((a, b) => shownName(a, props.names).localeCompare(shownName(b, props.names)))
  const cellOf = (member: string, connector: string): TeamConnection | undefined =>
    cells?.find(c => c.member === member && c.connector === connector)
  return (
    <section className="mw-screen" data-testid="team-connections-grid">
      <h1 className="mw-title">{t('teamConnTitle')}</h1>
      <p className="mw-intro">{t('teamConnIntro')}</p>
      {unreadable ? <p className="mw-empty" role="alert">{t('teamConnUnreadable')}</p> : undefined}
      {cells === undefined && !failed ? <p className="mw-ctx-muted">{t('loading')}</p> : undefined}
      {cells === undefined || unreadable ? undefined : members.length === 0 ? <p className="mw-memory-none">{t('teamConnNone')}</p> : (
        <div className="mw-card mw-conn-scroll">
          <table className="mw-conn-grid">
            <thead>
              <tr>
                <th scope="col">{t('teamConnMember')}</th>
                {columns.map(c => <th key={c} scope="col">{labelOf(c)}</th>)}
              </tr>
            </thead>
            <tbody>
              {members.map(member => (
                // No address in the DOM: the row says its member by the shown name only.
                <tr key={member} data-testid="team-connection-member">
                  <th scope="row">{shownName(member, props.names)}</th>
                  {columns.map((connector) => {
                    const cell = cellOf(member, connector)
                    const said = cell?.connected === true
                      ? (cell.at === undefined ? t('teamConnYes') : t('teamConnYesSince', { date: dayLong(cell.at) }))
                      : cell?.damaged === true ? t('teamConnDamaged') : t('teamConnNo')
                    return (
                      <td key={connector} data-connector={connector} data-connected={cell?.connected === true} data-damaged={cell?.damaged === true ? 'true' : undefined} title={said}>
                        <span aria-hidden="true">{cell?.connected === true ? '✓' : cell?.damaged === true ? '!' : '—'}</span>
                        <span className="mw-visually-hidden">{said}</span>
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
