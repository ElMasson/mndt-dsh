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
import type { ChatTranslate } from './chatLocales.ts'
import { when } from './format.ts'
import { Icon } from './Icons.tsx'
import type { IconName } from './Icons.tsx'
import { shownName } from './TeamFeed.tsx'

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
}

const SCOPES: readonly MemoryScope[] = ['person', 'group', 'company', 'agent']
const KINDS = ['fact', 'decision', 'preference'] as const
const DOMAIN = /^[a-z0-9][a-z0-9-]{0,31}$/u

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
  const text = textOf(n?.text)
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
    ...(audience === undefined ? {} : { audience }),
    ...(sourceKind === undefined ? {} : {
      source: { kind: sourceKind, ...(sourceAt === undefined || Number.isNaN(Date.parse(sourceAt)) ? {} : { at: sourceAt }) },
    }),
  }
}

/** @param audience - who reads. @param t - the copy. @returns it in words. */
export function audienceWords(audience: Audience, t: ChatTranslate): string {
  return [t(`memoryRole_${audience.minRole}`), ...audience.domains].join(' · ')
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

const TABS: readonly { readonly scope: MemoryScope; readonly icon: IconName }[] = [
  { scope: 'person', icon: 'Lock' }, { scope: 'group', icon: 'Hash' }, { scope: 'company', icon: 'Building2' }, { scope: 'agent', icon: 'Bot' },
]

/** The memory place: four tabs, a search; `fallback` where the core serves no memory yet. */
export function MemoryScreen(props: {
  readonly face: Pick<ChatFace, 'memory'>
  readonly channels: readonly ChatChannel[]
  readonly agents: readonly ChatAgent[]
  readonly names?: Readonly<Record<string, string>> | undefined
  /** Gestures of a note, when the reader has any. */
  readonly gestures?: ((note: MemoryNote, reload: () => void) => ReactNode) | undefined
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
  const asked = useRef(0)
  const load = useCallback(async (): Promise<void> => {
    if (face.memory === undefined) return
    asked.current += 1
    const mine = asked.current
    try {
      const raw = recordOf(await face.memory({ scope, ...(q === '' ? {} : { q }) }))
      // An older answer never replaces the tab shown now.
      if (mine !== asked.current) return
      const rows: unknown = raw?.notes
      if (!Array.isArray(rows)) throw new Error('unreadable memory')
      setNotes(rows.map(noteOf).filter((n): n is MemoryNote => n !== undefined && n.scope.kind === scope))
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
  const places = new Map<string | undefined, MemoryNote[]>()
  for (const note of notes ?? []) places.set(placeOf(note), [...places.get(placeOf(note)) ?? [], note])
  return (
    <section className="mw-screen" data-testid="team-memory">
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
        {state === 'failed' ? <p className="mw-empty" role="alert">{t('memoryUnreadable')}</p> : undefined}
        {state === 'ok' && notes === undefined ? <p className="mw-empty">{t('memoryLoading')}</p> : undefined}
        {notes?.length === 0 ? <p className="mw-memory-none">{t(q === '' ? 'memoryNone' : 'memoryNoneFound')}</p> : undefined}
        {[...places].map(([place, rows]) => (
          <section key={place ?? ''} className="mw-memory-column" aria-label={place}>
            {place === undefined ? undefined : <h2 className="mw-memory-title">{place}</h2>}
            {rows.map(note => (
              <MemoryCard key={note.id} note={note} names={props.names} t={t}>
                {props.gestures?.(note, () => { void load() })}
              </MemoryCard>
            ))}
          </section>
        ))}
      </div>
    </section>
  )
}
