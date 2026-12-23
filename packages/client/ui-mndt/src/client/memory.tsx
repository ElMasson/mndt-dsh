/**
 * The space's memory (tenth jump, on the names of `ecran_memoire_B_27-11.md`, validated 27/11): four
 * tabs, one per scope, a search the core runs, and on a company's note its audience. The screen never
 * infers a scope nor an audience: it shows what the core serves to this reader, drops what it cannot
 * read and any note of another scope than the one asked for. A note's text is plain text.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { ChatAgent, ChatChannel, ChatFace, MemoryScope } from './chat.ts'
import type { ChatKey, ChatTranslate } from './chatLocales.ts'
import { when } from './format.ts'
import { Icon } from './Icons.tsx'
import type { IconName } from './Icons.tsx'
import { shownName } from './TeamFeed.tsx'
import { reasonOf } from './ChannelView.tsx'

export const ROLES = ['viewer', 'operator', 'admin', 'owner'] as const
/** Who reads a company's note. */
export interface Audience { readonly minRole: (typeof ROLES)[number]; readonly domains: readonly string[] }

/** A note as the page reads it. */
export interface MemoryNote {
  readonly id: string
  readonly scope: { readonly kind: MemoryScope; readonly id: string }
  readonly kind: 'fact' | 'decision' | 'preference' | undefined
  readonly text: string
  readonly createdBy: string
  readonly createdAt: string
  readonly audience?: Audience
  readonly source?: { readonly kind: string; readonly at?: string }
  readonly replaces: boolean
  /** This reader may erase it for good (the owner), as the core says. */
  readonly canErase: boolean
}

const SCOPES: readonly MemoryScope[] = ['person', 'group', 'company', 'agent']
const KINDS = ['fact', 'decision', 'preference'] as const
/** A domain's name, as the core holds it. */
export const DOMAIN = /^[a-z0-9][a-z0-9-]{0,31}$/u

/** @param value - anything. @returns it when it is an object. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** @param value - anything. @returns it when it is a text that says something. */
export function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** @param raw - an audience as served. @returns it, or undefined: an unknown role or domain is unreadable. */
export function audienceOf(raw: unknown): Audience | undefined {
  const a = recordOf(raw)
  const minRole = ROLES.find(role => role === a?.minRole)
  const domains: unknown = a?.domains
  if (minRole === undefined || !Array.isArray(domains)) return undefined
  const read = domains.filter((d): d is string => typeof d === 'string' && DOMAIN.test(d))
  return read.length === domains.length ? { minRole, domains: read } : undefined
}

/**
 * The longest note: the core's own bound (POST /memory refuses beyond it). A note served longer is cut
 * to it, never laid out whole; a proposal longer is unreadable (approved only as read whole).
 */
export const NOTE_TEXT_MAX = 4000

/** @param raw - a scope as served. @returns it, or undefined. */
export function scopeOf(raw: unknown): MemoryNote['scope'] | undefined {
  const s = recordOf(raw)
  const kind = SCOPES.find(k => k === s?.kind)
  const id = textOf(s?.id)
  return kind === undefined || id === undefined ? undefined : { kind, id }
}

/** @param raw - a note as served. @returns it, or undefined when a field it needs cannot be read. */
export function noteOf(raw: unknown): MemoryNote | undefined {
  const n = recordOf(raw)
  const id = textOf(n?.id)
  const scope = scopeOf(n?.scope)
  const text = textOf(n?.text)?.slice(0, NOTE_TEXT_MAX)
  const createdBy = textOf(n?.createdBy)
  const createdAt = textOf(n?.createdAt)
  if (n === undefined || id === undefined || scope === undefined || text === undefined || createdBy === undefined
    || createdAt === undefined || Number.isNaN(Date.parse(createdAt))) return undefined
  const audience = audienceOf(n.audience)
  const source = recordOf(n.source)
  const sourceKind = textOf(source?.kind)
  const sourceAt = textOf(source?.at)
  return {
    id, scope, text, createdBy, createdAt,
    kind: KINDS.find(k => k === n.kind),
    replaces: textOf(n.supersedes) !== undefined,
    canErase: n.canErase === true,
    ...(audience === undefined ? {} : { audience }),
    ...(sourceKind === undefined ? {} : {
      source: { kind: sourceKind, ...(sourceAt === undefined || Number.isNaN(Date.parse(sourceAt)) ? {} : { at: sourceAt }) },
    }),
  }
}

/** @param audience - who reads. @param t - the copy. @returns it in words. */
export function audienceWords(audience: Audience, t: ChatTranslate, masked = false): string {
  // `masked`: a reader who lacks one of its domains does not read their names (C on #196); the owner does.
  const domains = !masked ? audience.domains : audience.domains.length === 0 ? [] : [t('memoryDomainNotHeld')]
  return [t(`memoryRole_${audience.minRole}`), ...domains].join(' · ')
}

/**
 * @param card - a memory card. @param isOwner - whether the reader is the space's owner.
 * @returns whether the audience's domain names are hidden from this reader: refused for a domain they
 * lack, and not the owner.
 */
export function domainsMasked(card: object, isOwner: boolean | undefined): boolean {
  return (card as { readonly refusedBecause?: unknown }).refusedBecause === 'domain-missing' && isOwner !== true
}

/**
 * @param scope - where a note lives. @param here - the channel shown, the agents and the names known.
 * @param t - the copy. @returns the place in words; one this reader does not read, without its name.
 */
export function memoryWhereOf(
  scope: MemoryNote['scope'],
  here: {
    readonly channel?: ChatChannel | undefined
    readonly agents?: ReadonlyMap<string, ChatAgent> | undefined
    readonly names?: Readonly<Record<string, string>> | undefined
  },
  t: ChatTranslate,
): string {
  const { kind, id } = scope
  if (kind === 'company') return t('memoryTab_company')
  if (kind === 'person') return shownName(id, here.names)
  if (kind === 'agent') {
    const agent = here.agents?.get(id)
    return agent === undefined ? t('memoryPlaceUnknown') : `@${agent.handle}`
  }
  return here.channel?.id === id ? `# ${here.channel.title || here.channel.name}` : t('memoryPlaceUnknown')
}

const SOURCES: ReadonlyMap<string, 'memoryFromMessage' | 'memoryFromMail' | 'memoryFromCall' | 'memoryFromMission'> = new Map([
  ['message', 'memoryFromMessage'], ['mail', 'memoryFromMail'], ['call', 'memoryFromCall'], ['mission', 'memoryFromMission'],
] as const)

/** @param source - where a note comes from. @param t - the copy. @returns it in words, or undefined. */
export function sourceWords(source: MemoryNote['source'], t: ChatTranslate): string | undefined {
  const key = source === undefined ? undefined : SOURCES.get(source.kind)
  return key === undefined ? undefined : `${t(key)}${source?.at === undefined ? '' : ` (${when(source.at)})`}`
}

/** One note. */
export function MemoryCard(props: {
  readonly note: MemoryNote
  readonly names?: Readonly<Record<string, string>> | undefined
  readonly children?: ReactNode
  readonly t: ChatTranslate
}): ReactNode {
  const { note, t } = props
  const from = sourceWords(note.source, t)
  return (
    <article className="mw-memory-card" data-testid="memory-note" data-id={note.id}>
      <p className="mw-memory-text">{note.text}</p>
      <p className="mw-memory-meta">
        <span className="mw-chip">{t(note.kind === undefined ? 'memoryKind_other' : `memoryKind_${note.kind}`)}</span>
        <span>{t('memoryKeptBy', { name: shownName(note.createdBy, props.names), date: when(note.createdAt) })}</span>
        {from === undefined ? undefined : <span data-testid="memory-source">{from}</span>}
        {note.replaces ? <span>{t('memoryReplaces')}</span> : undefined}
      </p>
      {note.scope.kind !== 'company' ? undefined : (
        // Never read as « everyone » for want of an audience: an unreadable one is said.
        <p className="mw-memory-meta" data-testid="memory-audience">
          {note.audience === undefined ? t('memoryAudienceUnknown') : t('memoryAudience', { who: audienceWords(note.audience, t) })}
        </p>
      )}
      {props.children}
    </article>
  )
}

/** A fact an agent proposes to remember (`propose_memory`), as the page reads it. */
export interface MemoryProposal {
  readonly kind: (typeof KINDS)[number]
  readonly text: string
  readonly scope: MemoryNote['scope']
  readonly audience?: Audience
  readonly source?: NonNullable<MemoryNote['source']>
}

/**
 * @param card - a card. @returns what it proposes to remember, or undefined: a field that is present is
 * never dropped, so what is validated is never less than what the core holds; a company's note
 * without a readable audience is unreadable.
 */
export function memoryProposalOf(card: { readonly kind: string }): MemoryProposal | undefined {
  if (card.kind !== 'propose_memory') return undefined
  const p = recordOf((card as { readonly memoryProposal?: unknown }).memoryProposal)
  const kind = KINDS.find(k => k === p?.kind)
  const text = textOf(p?.text)
  const scope = scopeOf(p?.scope)
  if (p === undefined || kind === undefined || text === undefined || text.length > NOTE_TEXT_MAX || scope === undefined) return undefined
  const audience = p.audience === undefined ? undefined : audienceOf(p.audience)
  // An audience belongs to a company's note, and only to it.
  if ((scope.kind === 'company') !== (audience !== undefined) || (p.audience !== undefined && audience === undefined)) return undefined
  if (p.source === undefined) return { kind, text, scope, ...(audience === undefined ? {} : { audience }) }
  const raw = recordOf(p.source)
  const from = textOf(raw?.kind)
  const at = raw?.at === undefined ? undefined : textOf(raw.at)
  if (from === undefined || !SOURCES.has(from)) return undefined
  if (raw?.at !== undefined && (at === undefined || Number.isNaN(Date.parse(at)))) return undefined
  return {
    kind, text, scope, ...(audience === undefined ? {} : { audience }),
    source: { kind: from, ...(at === undefined ? {} : { at }) },
  }
}

/** The core's stable reasons (`refusedBecause`), each said in a fixed sentence; any other, the generic one. */
const REFUSALS: Readonly<Record<string, ChatKey>> = {
  'not-personal': 'memoryRefused_notPersonal',
  'person-only': 'memoryRefused_personOnly',
  'member-only': 'memoryRefused_memberOnly',
  'owner-or-admin': 'memoryRefused_ownerOrAdmin',
  'role-too-low': 'memoryRefused_roleTooLow',
  'domain-missing': 'memoryRefused_domainMissing',
  'author-only': 'memoryRefused_authorOnly',
  'note-gone': 'memoryRefused_noteGone',
  'memory-unavailable': 'memoryUnreadable',
}

/**
 * @param card - a propose_memory or propose_memory_scope card. @param audience - the audience it asks for.
 * @param t - the copy. @param isOwner - the owner reads the domains' names; nobody else.
 * @returns why this reader may not validate it, as the core says; undefined when they may.
 */
export function memoryRefusedWords(card: object, audience: Audience | undefined, t: ChatTranslate, isOwner?: boolean): string | undefined {
  const { canApprove, refusedBecause } = card as { readonly canApprove?: unknown; readonly refusedBecause?: unknown }
  if (refusedBecause === undefined && (canApprove === undefined || canApprove === true)) return undefined
  // The domains' names, to the owner alone: anyone else reads « a domain you do not hold » (C on #196).
  if (refusedBecause === 'domain-missing' && isOwner === true && audience !== undefined && audience.domains.length > 0) {
    return t('memoryDomainMissing', { domains: audience.domains.join(', ') })
  }
  // A reason the screen does not know, a future one included, blocks the same way, in the generic sentence.
  const key = typeof refusedBecause === 'string' && Object.hasOwn(REFUSALS, refusedBecause) ? REFUSALS[refusedBecause] : undefined
  return t(key ?? 'memoryNotYours')
}

/** A note an agent proposes to move to another scope (`propose_memory_scope`), as the page reads it. */
export interface MemoryScopeProposal {
  readonly noteId: string
  readonly scope: MemoryNote['scope']
  readonly audience?: Audience
}

/**
 * @param card - a card. @returns the move it proposes, or undefined: a field that is present is read
 * whole or the proposal is unreadable; an audience belongs to a company's note, and only to it.
 */
export function memoryScopeProposalOf(card: object): MemoryScopeProposal | undefined {
  const p = recordOf((card as { readonly memoryScopeProposal?: unknown }).memoryScopeProposal)
  const noteId = textOf(p?.noteId)
  const scope = scopeOf(p?.scope)
  if (p === undefined || noteId === undefined || scope === undefined) return undefined
  const audience = p.audience === undefined ? undefined : audienceOf(p.audience)
  if ((scope.kind === 'company') !== (audience !== undefined) || (p.audience !== undefined && audience === undefined)) return undefined
  return { noteId, scope, ...(audience === undefined ? {} : { audience }) }
}

/**
 * @param raw - `GET /memory` as served. @param noteId - the note a move is about.
 * @returns whether the answer is a readable list, and the note's text when it is among it.
 */
export function noteTextIn(raw: unknown, noteId: string): { readonly listed: boolean; readonly text?: string } {
  const rows = recordOf(raw)?.notes
  if (!Array.isArray(rows)) return { listed: false }
  const text = rows.map(noteOf).find(n => n?.id === noteId)?.text
  return text === undefined ? { listed: true } : { listed: true, text }
}

/** The whole move, read-only: the note's text, where it goes, and who reads it there. */
export function MemoryScopeSheet(props: {
  readonly proposal: MemoryScopeProposal
  readonly where: string
  /** The audience's domain names hidden (`domainsMasked`). */
  readonly masked?: boolean
  /** The note as the reader may read it: its text, or none (not shown, and said); undefined while read. */
  readonly note?: { readonly text: string | undefined } | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { proposal, t } = props
  return (
    <div className="mw-context" data-testid="memory-scope-proposal">
      {props.note === undefined ? undefined : props.note.text === undefined
        ? <p className="mw-ctx-muted" data-testid="memory-scope-unread">{t('proposeMemoryScopeUnread')}</p>
        : <p className="mw-memory-text" data-testid="memory-scope-text">{props.note.text}</p>}
      <p className="mw-memory-meta">
        <span>{t('memoryMoveTo', { where: props.where })}</span>
        {proposal.audience === undefined ? undefined : <span>{t('memoryAudience', { who: audienceWords(proposal.audience, t, props.masked) })}</span>}
      </p>
    </div>
  )
}

/** The whole proposal, read-only, so one click validates what was read. */
export function MemoryProposalSheet(props: {
  readonly proposal: MemoryProposal
  readonly where: string
  /** The audience's domain names hidden (`domainsMasked`). */
  readonly masked?: boolean
  readonly t: ChatTranslate
}): ReactNode {
  const { proposal, t } = props
  const from = sourceWords(proposal.source, t)
  return (
    <div className="mw-context" data-testid="memory-proposal">
      <p className="mw-memory-text" data-testid="memory-proposed">{proposal.text}</p>
      <p className="mw-memory-meta">
        <span>{t('memoryField_kind', { value: t(`memoryKind_${proposal.kind}`) })}</span>
        <span>{t('memoryField_scope', { value: props.where })}</span>
        {proposal.audience === undefined ? undefined : <span>{t('memoryAudience', { who: audienceWords(proposal.audience, t, props.masked) })}</span>}
        {from === undefined ? undefined : <span>{from}</span>}
      </p>
    </div>
  )
}

/** What the core's refusal of a share says, by its code (integ a44ab5ec2b, api.ts POST /memory/:id/scope). */
const SHARE_REFUSALS: Readonly<Record<string, ChatKey>> = {
  'not-personal': 'memoryShareNotPersonal',
  'not-author': 'memoryShareNotAuthor',
  'unknown-channel': 'memoryShareUnknownChannel',
  'not-a-member': 'memoryShareNotMember',
  'not-found': 'memoryShareGone',
}

/** A channel a note may be shared with, as the reader names it, and who will read it there. */
export interface ShareTarget {
  readonly id: string
  readonly label: string
  /** Its people, as the page names them. */
  readonly readers: readonly string[]
  /** A direct: its people are named, it has no « dans » (C on 5a4dc1bdde). */
  readonly direct: boolean
}

/**
 * A note's gestures, under its text (Stéphane, 23/12: twice he did not find a « … » at the far right of
 * a full-width card). The usual one in clear: « Partager avec un canal », a text button, on the reader's
 * own personal note. The rare one behind « … », next to it and contrasted: « Effacer », to an owner —
 * never in clear (his rule). Nothing to offer, no row.
 */
function NoteMenu(props: {
  readonly erase?: (() => Promise<void>) | undefined
  readonly share?: ((channelId: string) => Promise<void>) | undefined
  readonly targets: readonly ShareTarget[]
  readonly days: number | undefined
  readonly onErased: () => void
  readonly onShared: (target: ShareTarget) => void
  readonly t: ChatTranslate
}): ReactNode {
  const { t } = props
  const [step, setStep] = useState<'closed' | 'open' | 'share' | 'confirm'>('closed')
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string | undefined>(undefined)
  const [chosen, setChosen] = useState<string | undefined>(undefined)
  const inFlight = useRef(false)
  const sharable = props.share !== undefined && props.targets.length > 0
  if (!sharable && props.erase === undefined) return undefined
  const run = async (act: () => Promise<void>, done: () => void, words: (failure: unknown) => string): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setRefused(undefined)
    try {
      await act()
      done()
    } catch (failure) {
      setRefused(words(failure))
    }
    inFlight.current = false
    setBusy(false)
  }
  const close = (): void => { setStep('closed'); setRefused(undefined); setChosen(undefined) }
  const target = props.targets.find(c => c.id === chosen)
  return (
    <div className="mw-note-menu">
      <div className="mw-note-actions" data-testid="memory-actions">
        {!sharable ? undefined : (
          <button
            type="button"
            className="mw-text-button mw-note-share"
            data-testid="memory-share-open"
            aria-expanded={step === 'share'}
            onClick={() => { if (step === 'share') close(); else { close(); setStep('share') } }}
          >
            {t('memoryShare')}
          </button>
        )}
        {props.erase === undefined ? undefined : (
          <button
            type="button"
            className="mw-note-more"
            data-testid="memory-more"
            aria-label={t('memoryMore')}
            aria-expanded={step === 'open' || step === 'confirm'}
            onClick={() => { if (step === 'open' || step === 'confirm') close(); else { close(); setStep('open') } }}
          >
            …
          </button>
        )}
      </div>
      {step !== 'open' ? undefined : (
        <div className="mw-note-panel mw-decide-buttons">
          {props.erase === undefined ? undefined : (
            <button type="button" className="mw-secondary" data-tone="danger" onClick={() => { setStep('confirm') }}>{t('memoryErase')}</button>
          )}
          <button type="button" className="mw-secondary" onClick={close}>{t('cancel')}</button>
        </div>
      )}
      {step !== 'share' || props.share === undefined ? undefined : (
        <div className="mw-note-panel" data-testid="memory-share">
          <label className="mw-field">
            {t('memoryShareWith')}
            <select className="mw-input" value={chosen ?? ''} onChange={(event) => { setChosen(event.target.value || undefined); setRefused(undefined) }}>
              <option value="">{t('memoryShareChoose')}</option>
              {props.targets.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          </label>
          {/* Who will read it, said before the click: the channel's people, by name. */}
          {target === undefined ? undefined : (
            <p className="mw-ctx-small" data-testid="memory-share-readers">
              {target.direct
                ? t('memoryShareReadersDirect', { who: target.readers.join(', ') })
                : t('memoryShareReaders', { where: target.label, who: target.readers.join(', ') })}
            </p>
          )}
          {refused === undefined ? undefined : <p className="mw-ctx-error" role="alert">{refused}</p>}
          <div className="mw-decide-buttons">
            <button
              type="button"
              className="mw-primary"
              disabled={busy || target === undefined}
              onClick={() => {
                const share = props.share
                if (target === undefined || share === undefined) return
                void run(() => share(target.id), () => { close(); props.onShared(target) }, (failure) => {
                  const code = failure instanceof ChatRefusal ? failure.code : undefined
                  const key = code !== undefined && Object.hasOwn(SHARE_REFUSALS, code) ? SHARE_REFUSALS[code] : undefined
                  return key === undefined ? reasonOf(failure, t) : t(key)
                })
              }}
            >
              {t('memoryShareConfirm')}
            </button>
            <button type="button" className="mw-secondary" disabled={busy} onClick={close}>{t('cancel')}</button>
          </div>
        </div>
      )}
      {step !== 'confirm' || props.erase === undefined ? undefined : (
        <div className="mw-note-panel" data-testid="memory-erase-confirm">
          <p className="mw-ctx-small">
            {t('memoryEraseAsk')}
            {' '}{props.days === undefined ? t('memoryEraseBackups') : t(props.days === 1 ? 'memoryEraseDay' : 'memoryEraseDays', { n: props.days })}
          </p>
          {refused === undefined ? undefined : <p className="mw-ctx-error" role="alert">{refused}</p>}
          <div className="mw-decide-buttons">
            <button
              type="button"
              className="mw-primary"
              data-tone="danger"
              disabled={busy}
              onClick={() => {
                const erase = props.erase
                if (erase !== undefined) void run(erase, props.onErased, () => t('memoryEraseRefused'))
              }}
            >
              {t('memoryErase')}
            </button>
            <button type="button" className="mw-secondary" disabled={busy} onClick={close}>{t('cancel')}</button>
          </div>
        </div>
      )}
    </div>
  )
}

const TABS: readonly { readonly scope: MemoryScope; readonly icon: IconName }[] = [
  { scope: 'person', icon: 'Lock' }, { scope: 'group', icon: 'Hash' }, { scope: 'company', icon: 'Building2' }, { scope: 'agent', icon: 'Bot' },
]

/** The memory place: four tabs, a search; `fallback` where the core serves no memory yet. */
export function MemoryScreen(props: {
  readonly face: Pick<ChatFace, 'memory' | 'eraseMemory' | 'shareNote'>
  readonly channels: readonly ChatChannel[]
  /** The reader: their own personal notes may be shared with a channel. */
  readonly you?: string | undefined
  readonly agents: readonly ChatAgent[]
  readonly names?: Readonly<Record<string, string>> | undefined
  readonly title: string
  readonly fallback: ReactNode
  readonly t: ChatTranslate
}): ReactNode {
  const { face, t } = props
  const [scope, setScope] = useState<MemoryScope>('person')
  const [typed, setTyped] = useState('')
  const [q, setQ] = useState('')
  const [notes, setNotes] = useState<readonly MemoryNote[] | undefined>(undefined)
  const [state, setState] = useState<'ok' | 'failed' | 'absent'>('ok')
  const [days, setDays] = useState<number | undefined>(undefined)
  const [erased, setErased] = useState(false)
  const [shared, setShared] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!erased && shared === undefined) return
    const timer = setTimeout(() => { setErased(false); setShared(undefined) }, 5000)
    return () => { clearTimeout(timer) }
  }, [erased, shared])
  const asked = useRef(0)
  const load = useCallback(async (): Promise<void> => {
    if (face.memory === undefined) return
    asked.current += 1
    const mine = asked.current
    try {
      const raw = recordOf(await face.memory({ scope, ...(q === '' ? {} : { q }) }))
      // An older answer never replaces the tab shown now.
      if (mine !== asked.current) return
      // A host without the memory base serves the former shape alone (`memories`): the former view.
      if (raw !== undefined && !('notes' in raw) && Array.isArray(raw.memories)) {
        setState('absent')
        return
      }
      const rows: unknown = raw?.notes
      if (!Array.isArray(rows)) throw new Error('unreadable memory')
      setNotes(rows.map(noteOf).filter((n): n is MemoryNote => n !== undefined && n.scope.kind === scope))
      const kept: unknown = raw?.eraseRetentionDays
      setDays(typeof kept === 'number' && Number.isInteger(kept) && kept > 0 ? kept : undefined)
      setState('ok')
    } catch (failure) {
      if (mine !== asked.current) return
      setNotes(undefined)
      setState(failure instanceof ChatRefusal && failure.status === 404 ? 'absent' : 'failed')
    }
  }, [face, scope, q])
  useEffect(() => { void load() }, [load])
  useEffect(() => {
    const timer = setTimeout(() => { setQ(typed.trim().slice(0, 200)) }, 300)
    return () => { clearTimeout(timer) }
  }, [typed])
  if (face.memory === undefined || state === 'absent') return props.fallback
  const placeOf = (note: MemoryNote): string | undefined => {
    if (scope === 'group') {
      const channel = props.channels.find(c => c.id === note.scope.id)
      return channel === undefined ? t('memoryPlaceUnknown') : `# ${channel.title || channel.name}`
    }
    if (scope !== 'agent') return undefined
    const agent = props.agents.find(a => a.id === note.scope.id)
    return agent === undefined ? t('memoryPlaceUnknown') : `@${agent.handle}`
  }
  // Where a note may go: a channel or a direct the reader is in (the core refuses a lane), its people named.
  const you = props.you?.trim().toLowerCase()
  const targets: readonly ShareTarget[] = you === undefined ? [] : props.channels
    .filter(c => c.kind !== 'solo' && c.members.some(m => m.trim().toLowerCase() === you))
    .map((c) => {
      const others = c.members.filter(m => m.trim().toLowerCase() !== you).map(m => shownName(m, props.names))
      return {
        id: c.id,
        label: c.kind === 'team' ? `# ${c.title || c.name}` : others.join(', '),
        readers: c.members.map(m => shownName(m, props.names)),
        direct: c.kind === 'direct',
      }
    })
  const eraseMemory = face.eraseMemory?.bind(face)
  const shareNote = face.shareNote?.bind(face)
  const mineToShare = (note: MemoryNote): boolean =>
    note.scope.kind === 'person' && you !== undefined && note.createdBy.trim().toLowerCase() === you
  const places = new Map<string | undefined, MemoryNote[]>()
  for (const note of notes ?? []) places.set(placeOf(note), [...places.get(placeOf(note)) ?? [], note])
  return (
    <section className="mw-screen mw-memory-screen" data-testid="team-memory">
      <h1 className="mw-title">{props.title}</h1>
      <p className="mw-intro">{t('memoryIntro')}</p>
      <div className="mw-pills" role="tablist" aria-label={t('memoryTabs')}>
        {TABS.map(tab => (
          <button
            key={tab.scope}
            type="button"
            role="tab"
            className="mw-pill"
            aria-selected={tab.scope === scope}
            aria-pressed={tab.scope === scope}
            onClick={() => { if (tab.scope !== scope) { setNotes(undefined); setScope(tab.scope) } }}
          >
            <Icon name={tab.icon} size={14} /> {t(`memoryTab_${tab.scope}`)}
          </button>
        ))}
      </div>
      <input
        type="search"
        className="mw-input"
        value={typed}
        maxLength={200}
        placeholder={t('memorySearch')}
        aria-label={t('memorySearch')}
        onChange={(event) => { setTyped(event.target.value) }}
      />
      <div role="tabpanel" aria-label={t(`memoryTab_${scope}`)} className="mw-memory-column">
        {erased ? <p className="mw-ctx-small" role="status" data-testid="memory-erased">{t('memoryErased')}</p> : undefined}
        {shared === undefined ? undefined : (
          <p className="mw-ctx-small" role="status" data-testid="memory-shared">{t('memoryShared', { where: shared })}</p>
        )}
        {state === 'failed' ? <p className="mw-empty" role="alert">{t('memoryUnreadable')}</p> : undefined}
        {state === 'ok' && notes === undefined ? <p className="mw-empty">{t('memoryLoading')}</p> : undefined}
        {notes?.length === 0 ? <p className="mw-memory-none">{t(q === '' ? 'memoryNone' : 'memoryNoneFound')}</p> : undefined}
        {[...places].map(([place, rows]) => (
          <section key={place ?? ''} className="mw-memory-column" aria-label={place}>
            {place === undefined ? undefined : <h2 className="mw-memory-title">{place}</h2>}
            {rows.map(note => (
              <MemoryCard key={note.id} note={note} names={props.names} t={t}>
                <NoteMenu
                  erase={!note.canErase || eraseMemory === undefined ? undefined : () => eraseMemory(note.id)}
                  share={!mineToShare(note) || shareNote === undefined ? undefined : channelId => shareNote(note.id, channelId)}
                  targets={targets}
                  days={days}
                  onErased={() => {
                    setErased(true)
                    // Gone at once here too; the list read again confirms it.
                    setNotes(held => held?.filter(n => n.id !== note.id))
                    void load()
                  }}
                  onShared={(target) => {
                    setShared(target.label)
                    // It is the channel's now: gone from « Personnel », found under « Canaux ».
                    setNotes(held => held?.filter(n => n.id !== note.id))
                    void load()
                  }}
                  t={t}
                />
              </MemoryCard>
            ))}
          </section>
        ))}
      </div>
    </section>
  )
}
