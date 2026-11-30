/**
 * What a turn did on its actor's computer (`machineActivity`, #180): one line under the turn, what was
 * done counted by kind. The core serves by reader: only the actor receives the pages, the commands'
 * first word and the last capture. The page adds its own lock: the detail unfolds only for the actor,
 * whatever was served; to anyone else the line says whose computer and how much, nothing more.
 */
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { ChatTurn } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'
import { clock } from './format.ts'

const API = '/mndt-api'
const CAPTURE = /^\/channels\/[\w-]+\/messages\/[\w-]+\/turns\/[\w-]+\/capture$/u
const KINDS = ['page', 'command', 'click', 'type'] as const

/** One action as the page reads it. */
interface Action {
  readonly at: string
  readonly kind: (typeof KINDS)[number]
  readonly url?: string
  readonly title?: string
  readonly command?: string
  readonly imageUrl?: string
}

/** @param value - anything. @returns it on one line, bounded, when it is a text. */
function lineOf(value: unknown): string | undefined {
  const line = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, 200) : ''
  return line === '' ? undefined : line
}

/** @param raw - a served url. @returns its address without query nor fragment, http or https only. */
function addressOf(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.host}${url.pathname}`.slice(0, 200) : undefined
  } catch {
    return undefined
  }
}

/** @param turn - a turn. @returns its readable actions, twenty at most. */
export function actionsOf(turn: ChatTurn): readonly Action[] {
  if (!Array.isArray(turn.machineActivity)) return []
  return turn.machineActivity.slice(-20).flatMap((row: unknown): Action[] => {
    if (typeof row !== 'object' || row === null) return []
    const r = row as Record<string, unknown>
    const kind = KINDS.find(k => k === r.kind)
    if (kind === undefined || typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))) return []
    const url = addressOf(r.url)
    const title = lineOf(r.title)
    // The first word only, as the core serves it: an argument may hold a secret.
    const command = lineOf(r.command)?.split(' ')[0]
    const imageUrl = typeof r.imageUrl === 'string' && CAPTURE.test(r.imageUrl) ? `${API}${r.imageUrl}` : undefined
    return [{
      at: r.at, kind,
      ...(url === undefined ? {} : { url }), ...(title === undefined ? {} : { title }),
      ...(command === undefined ? {} : { command }), ...(imageUrl === undefined ? {} : { imageUrl }),
    }]
  })
}

/** The last capture, the actor's alone: a thumbnail, larger in one click; gone once it is no longer kept. */
function Capture(props: { readonly src: string; readonly t: ChatTranslate }): ReactNode {
  const [large, setLarge] = useState(false)
  const [gone, setGone] = useState(false)
  if (gone) return <p className="mw-ctx-small mw-ctx-muted" data-testid="capture-gone">{props.t('captureGone')}</p>
  return (
    <button
      type="button"
      className="mw-ctx-link"
      aria-expanded={large}
      aria-label={props.t(large ? 'captureSmaller' : 'captureLarger')}
      onClick={() => { setLarge(on => !on) }}
    >
      <img
        src={props.src}
        alt={props.t('captureAlt')}
        loading="lazy"
        style={{ maxWidth: large ? '100%' : '240px', height: 'auto' }}
        onError={() => { setGone(true) }}
      />
    </button>
  )
}

/** The line under a turn that used its actor's computer; nothing when it did not. */
export function MachineActivity(props: {
  readonly turn: ChatTurn
  /** The reader's address; unknown, no detail is shown. */
  readonly you?: string | undefined
  readonly whose: string
  readonly t: ChatTranslate
}): ReactNode {
  const { turn, t } = props
  const actions = actionsOf(turn)
  if (actions.length === 0) return undefined
  const count = (...kinds: readonly Action['kind'][]): number => actions.filter(a => kinds.includes(a.kind)).length
  const pages = count('page')
  const commands = count('command')
  const gestures = count('click', 'type')
  const mine = props.you !== undefined && typeof turn.actor === 'string'
    && turn.actor.trim().toLowerCase() === props.you.trim().toLowerCase()
  const line = [
    mine ? t('machineUsedYours') : t('machineUsed', { name: props.whose }),
    pages === 0 ? undefined : t(pages === 1 ? 'machinePage' : 'machinePages', { n: pages }),
    commands === 0 ? undefined : t(commands === 1 ? 'machineCommand' : 'machineCommands', { n: commands }),
    gestures === 0 ? undefined : t(gestures === 1 ? 'machineGesture' : 'machineGestures', { n: gestures }),
  ].filter((part): part is string => part !== undefined).join(' · ')
  if (!mine) return <p className="mw-ctx-small mw-ctx-muted" data-testid="machine-activity">{line}</p>
  const image = actions.findLast(a => a.imageUrl !== undefined)?.imageUrl
  return (
    <details className="mw-turn-steps" data-testid="machine-activity">
      <summary>{line}</summary>
      <ol>
        {actions.map((a, i) => (
          <li key={`${a.at}-${i}`} data-testid="machine-action" data-kind={a.kind}>
            {clock(a.at)} · {t(`machineAction_${a.kind}`)}
            {a.title === undefined ? '' : ` · ${a.title}`}{a.url === undefined ? '' : ` · ${a.url}`}{a.command === undefined ? '' : ` · ${a.command}`}
          </li>
        ))}
      </ol>
      {image === undefined ? undefined : <Capture src={image} t={t} />}
    </details>
  )
}

/** Whether every computer was taken when the turn needed one (`toolRefusals`, kind busy). */
export function machinesWereBusy(turn: ChatTurn): boolean {
  return Array.isArray(turn.toolRefusals) && turn.toolRefusals.some((row: unknown) =>
    typeof row === 'object' && row !== null && (row as { readonly reasonKind?: unknown }).reasonKind === 'busy')
}
