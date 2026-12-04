/**
 * Réglages → Mes connecteurs (personal connectors, phase 1): the reader's own connections, one row
 * per catalogue entry the core serves. A key is typed once, out of every conversation, sent straight
 * to the core and never read back: the field is uncontrolled, so the key never sits in the page's
 * state nor in an attribute of the DOM, and it is emptied whatever the answer. Each row shows what
 * the core says it is and offers only the gesture the core allows (`can`); an OAuth connector waits
 * for its own flow (phase 2) and offers nothing here yet.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { ChatFace } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'
import { dayLong } from './format.ts'

export type ConnectionsFace = Pick<ChatFace, 'connections' | 'connectKey' | 'disconnect'>

/** One connection as the page reads it. */
export interface Connection {
  readonly connector: string
  readonly label: string
  readonly kind: 'key' | 'oauth'
  readonly state: 'missing' | 'connected' | 'expired'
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
  if (state !== 'missing' && state !== 'connected' && state !== 'expired') return undefined
  const can = recordOf(row.can)
  return {
    connector,
    label: textOf(row.label) ?? connector,
    kind,
    state,
    usable: row.usable === true,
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
function refusalOf(failure: unknown, label: string, t: ChatTranslate, gesture: 'connect' | 'disconnect'): string {
  const code = failure instanceof ChatRefusal ? failure.code : undefined
  if (code === 'key-rejected') return t('myConnKeyRejected', { label })
  if (code === 'connector-busy') return t('myConnBusy')
  return t(gesture === 'connect' ? 'myConnRefused' : 'myConnDisconnectRefused')
}

/** @param c - a connection. @param t - the copy. @returns its state in one sentence. */
function stateOf(c: Connection, t: ChatTranslate): string {
  if (!c.usable) return t('myConnUnavailable')
  if (c.state === 'missing') return t('myConnMissing')
  if (c.state === 'expired') return t('myConnExpired')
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
    await load()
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
                    <button type="submit" className="mw-secondary" disabled={busy || !filled}>{t('myConnConnect')}</button>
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
                        {t('myConnConnect')}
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
