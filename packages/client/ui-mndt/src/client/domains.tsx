/**
 * Réglages → Domaines (tenth jump, owner): the space's domains, and who has which. The catalogue and
 * the suggestions are the core's; a member's domains change in one click, against the version read
 * (a change made meanwhile is said, never overwritten). Removing a domain says its effect first, and
 * without that effect nothing is removed.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { ChatFace } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'
import { DOMAIN, ROLES } from './memory.tsx'
import { shownName } from './TeamFeed.tsx'

export type DomainsFace = Pick<ChatFace, 'domains' | 'addDomain' | 'domainImpact' | 'removeDomain' | 'memberDomains' | 'setMemberDomains'>

interface Domain {
  readonly id: string
  /** The core's label, plain text; absent, the id is the name. */
  readonly label: string | undefined
  /** How many members hold it (`members` is served as their subjects); unreadable, not said. */
  readonly members: number | undefined
}
interface Suggestion { readonly id: string; readonly label: string | undefined }
interface MemberDomains {
  readonly subject: string
  readonly role: (typeof ROLES)[number] | undefined
  readonly domains: readonly string[]
  /** Absent: the row cannot be changed (nothing to guard the change with). */
  readonly version: number | undefined
}

/** @param value - anything. @returns it when it is an object. */
function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** @param n - anything. @returns it when it is a count. */
function countOf(n: unknown): number | undefined {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined
}

/** @param value - anything. @returns whether it reads as a domain. */
function isDomain(value: unknown): value is string {
  return typeof value === 'string' && DOMAIN.test(value)
}

/** @param raw - a label as served. @returns it trimmed and bounded, or undefined. */
function labelOf(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const label = raw.trim().slice(0, 60)
  return label === '' ? undefined : label
}

/** @param raw - a member list as served. @returns how many, when it reads as subjects. */
function membersOf(raw: unknown): number | undefined {
  return Array.isArray(raw) && raw.every(s => typeof s === 'string') ? raw.length : undefined
}

interface Catalogue { readonly domains: readonly Domain[]; readonly suggestions: readonly Suggestion[] }

/** @param raw - `GET /domains`. @returns the catalogue and suggestions, or undefined when unreadable. */
export function catalogueOf(raw: unknown): Catalogue | undefined {
  const { domains, suggestions } = recordOf(raw)
  if (!Array.isArray(domains)) return undefined
  const read = domains.flatMap((row: unknown): Domain[] => {
    const { id, label, members } = recordOf(row)
    return isDomain(id) ? [{ id, label: labelOf(label), members: membersOf(members) }] : []
  })
  const taken = new Set(read.map(d => d.id))
  const offered = Array.isArray(suggestions) ? suggestions.flatMap((row: unknown): Suggestion[] => {
    const { id, label } = recordOf(row)
    return isDomain(id) && !taken.has(id) ? [{ id, label: labelOf(label) }] : []
  }) : []
  return { domains: read, suggestions: offered }
}

/** @param raw - the rows of `GET /members`. @returns the readable ones. */
export function memberDomainsOf(raw: unknown): readonly MemberDomains[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((row: unknown): MemberDomains[] => {
    const r = recordOf(row)
    if (typeof r.subject !== 'string' || r.subject.trim() === '') return []
    const domains: unknown = r.domains
    const whole = Array.isArray(domains) && domains.every(isDomain)
    return [{
      subject: r.subject,
      role: ROLES.find(role => role === r.role),
      domains: whole ? domains : [],
      // Domains the page cannot read whole would be lost by a change: no change then.
      version: whole ? countOf(r.domainsVersion) : undefined,
    }]
  })
}

/** @param failure - a refused call. @param t - the copy. @returns a fixed sentence, never the served text. */
function refusalOf(failure: unknown, t: ChatTranslate): string {
  const code = failure instanceof ChatRefusal ? failure.code : undefined
  return t(code === 'domains-changed' ? 'domainsChanged' : code === 'not-allowed' ? 'domainsNotAllowed' : 'domainsRefused')
}

/** The place; nothing where the core serves no domains. */
export function DomainsScreen(props: {
  readonly face: DomainsFace
  readonly names?: Readonly<Record<string, string>> | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { face, t } = props
  const [catalogue, setCatalogue] = useState<ReturnType<typeof catalogueOf>>(undefined)
  const [members, setMembers] = useState<readonly MemberDomains[]>([])
  const [failed, setFailed] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState<{ readonly id: string; readonly notes: number } | undefined>(undefined)
  const inFlight = useRef(false)
  const load = useCallback(async (): Promise<void> => {
    try {
      const [domains, rows] = await Promise.all([face.domains?.(), face.memberDomains?.()])
      const read = catalogueOf(domains)
      setCatalogue(read)
      setMembers(memberDomainsOf(rows))
      setFailed(read === undefined)
    } catch {
      setCatalogue(undefined)
      setFailed(true)
    }
  }, [face])
  useEffect(() => { void load() }, [load])
  /** One gesture at a time; what it says stays after the page is read again. */
  const act = async (gesture: () => Promise<void>): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(undefined)
    try {
      await gesture()
    } catch (failure) {
      setError(refusalOf(failure, t))
    }
    await load()
    inFlight.current = false
    setBusy(false)
  }
  const add = (id: string): void => {
    if (!DOMAIN.test(id)) { setError(t('domainsInvalid')); return }
    void act(async () => {
      await face.addDomain?.(id)
      setTyped('')
    })
  }
  const askRemoval = (id: string): void => {
    void act(async () => {
      const notes = countOf(recordOf(await face.domainImpact?.(id)).notes)
      // Its effect unknown, it is not removed blind.
      if (notes === undefined) throw new Error('unreadable impact')
      setRemoving({ id, notes })
    })
  }
  const toggle = (member: MemberDomains, id: string): void => {
    const { version } = member
    if (version === undefined) return
    const domains = member.domains.includes(id) ? member.domains.filter(d => d !== id) : [...member.domains, id]
    void act(async () => { await face.setMemberDomains?.(member.subject, { domains, version }) })
  }
  return (
    <section className="mw-screen" data-testid="team-domains">
      <h1 className="mw-title">{t('domainsTitle')}</h1>
      <p className="mw-intro">{t('domainsIntro')}</p>
      {failed ? <p className="mw-empty" role="alert">{t('domainsUnreadable')}</p> : undefined}
      {error === undefined ? undefined : <p className="mw-decide-error" role="alert" data-testid="domains-error">{error}</p>}
      {catalogue === undefined ? undefined : (
        <>
          <div className="mw-card">
            {catalogue.domains.length === 0 ? <p className="mw-memory-none">{t('domainsNone')}</p> : catalogue.domains.map(d => (
              <div key={d.id} className="mw-ctx-row" data-testid="domain-row">
                <p className="mw-ctx-small">
                  <span className="mw-ctx-strong">{d.label ?? d.id}</span>
                  {d.members === undefined ? '' : ` · ${t(d.members === 1 ? 'domainMember' : 'domainMembers', { n: d.members })}`}
                </p>
                {removing?.id === d.id ? (
                  <div data-testid="domain-confirm">
                    <p className="mw-ctx-small">{t(removing.notes === 1 ? 'domainImpactOne' : 'domainImpact', { n: removing.notes })}</p>
                    <div className="mw-ctx-actions">
                      <button
                        type="button"
                        className="mw-text-button"
                        data-tone="danger"
                        disabled={busy}
                        onClick={() => {
                          setRemoving(undefined)
                          void act(async () => { await face.removeDomain?.(d.id) })
                        }}
                      >
                        {t('domainRemoveConfirm', { id: d.id })}
                      </button>
                      <button type="button" className="mw-text-button" onClick={() => { setRemoving(undefined) }}>{t('cancel')}</button>
                    </div>
                  </div>
                ) : (
                  <button type="button" className="mw-text-button" disabled={busy} onClick={() => { askRemoval(d.id) }}>
                    {t('domainRemove', { id: d.id })}
                  </button>
                )}
              </div>
            ))}
            <form className="mw-ctx-actions" onSubmit={(event) => { event.preventDefault(); add(typed.trim()) }}>
              <input
                className="mw-input"
                value={typed}
                maxLength={32}
                placeholder={t('domainName')}
                aria-label={t('domainName')}
                onChange={(event) => { setTyped(event.target.value) }}
              />
              <button type="submit" className="mw-secondary" disabled={busy || typed.trim() === ''}>{t('domainAdd')}</button>
            </form>
            {catalogue.suggestions.length === 0 ? undefined : (
              <div className="mw-pills" role="group" aria-label={t('domainSuggestions')}>
                {catalogue.suggestions.map(s => (
                  <button key={s.id} type="button" className="mw-pill" disabled={busy} onClick={() => { add(s.id) }}>{`+ ${s.label ?? s.id}`}</button>
                ))}
              </div>
            )}
          </div>
          <h2 className="mw-memory-title">{t('domainsWho')}</h2>
          <div className="mw-card">
            {members.map(m => (
              <div key={m.subject} className="mw-ctx-row" data-testid="domain-member">
                <p className="mw-ctx-small">
                  <span className="mw-ctx-strong">{shownName(m.subject, props.names)}</span>
                  {m.role === undefined ? '' : ` · ${m.role}`}
                </p>
                <div className="mw-pills" role="group" aria-label={shownName(m.subject, props.names)}>
                  {catalogue.domains.map(d => (
                    <button
                      key={d.id}
                      type="button"
                      className="mw-pill"
                      aria-pressed={m.domains.includes(d.id)}
                      disabled={busy || m.version === undefined}
                      onClick={() => { toggle(m, d.id) }}
                    >
                      {d.label ?? d.id}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
