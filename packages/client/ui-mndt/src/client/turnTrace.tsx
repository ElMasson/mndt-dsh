/**
 * A turn's thinking and trajectory, under its answer (traces, 23/12; the core's contract §C).
 *
 * Folded, one line from what the message already carries (`traceSteps`, the turn's times): nothing is
 * read for a message only shown. The trace is read when the reader unfolds it, then every 2 s while it
 * stays unfolded and the turn runs. Every step is the core's, filtered for this reader at each read:
 * a step hidden at the next read loses its content on screen, unfolded or not. A step's text comes from
 * a model or a tool: plain text, never HTML nor a live link. The screen puts the codes in words; a
 * label is only its fallback.
 */
import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { ChatFace, ChatTurn } from './chat.ts'
import type { ChatKey, ChatTranslate } from './chatLocales.ts'
import { isOpen } from './thread.ts'

/** How often an unfolded trace of a running turn is read again. */
export const TRACE_POLL_MS = 2000

/** One step as the screen shows it, read from the core's. */
export type TraceStep =
  | {
    readonly id: string
    readonly masked: true
    readonly code: 'step-restricted' | 'step-unchecked'
    readonly parent?: string
    /** When it began: never shown, only where the step before it ends, so no time is lent to a visible step. */
    readonly at?: string
  }
  | {
    readonly id: string
    readonly masked: false
    readonly code: string
    readonly label?: string
    readonly part?: string
    readonly at?: string
    readonly durationMs?: number
    readonly parent?: string
    readonly text?: string
    readonly textCut: boolean
    readonly tool?: { readonly connector: string; readonly name: string }
    readonly arguments?: string
    readonly argumentsCut: boolean
    readonly result?: string
    readonly resultCut: boolean
    readonly isError: boolean
    readonly note?: string
  }

/** A trace as the screen shows it. */
export interface TraceView {
  /** `false`: nothing to show (none captured, or expired): no line, no error. */
  readonly kept: boolean
  readonly status?: string
  readonly finishedAt?: string
  readonly truncated: boolean
  readonly steps: readonly TraceStep[]
  readonly current?: {
    readonly masked: boolean
    readonly code: string
    readonly label?: string
    /** The tool in course, when the core says it (not masked): named by the screen, the label only a fallback. */
    readonly tool?: { readonly connector: string; readonly name: string }
    readonly sinceMs?: number
  }
}

const record = (raw: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Readonly<Record<string, unknown>>)
    : undefined
const text = (raw: unknown): string | undefined =>
  typeof raw === 'string' ? raw : undefined
const count = (raw: unknown): number | undefined =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined

/**
 * How many steps a turn's trace kept, as its message says: absent or 0, no line.
 * @param turn - the turn.
 * @returns the number, or 0.
 */
export function traceStepsOf(turn: ChatTurn): number {
  const n = count(turn.traceSteps)
  return n === undefined ? 0 : Math.floor(n)
}

const MASKED = new Set(['step-restricted', 'step-unchecked'])

/**
 * Read one step, never trusting it: a masked step keeps nothing but its code, whatever else it carries.
 * @param raw - the core's step.
 * @returns the step, or undefined when unreadable.
 */
function stepOf(raw: unknown): TraceStep | undefined {
  const s = record(raw)
  const id = text(s?.id)
  if (s === undefined || id === undefined) return undefined
  const parent = text(s.parent)
  const code = text(s.code)
  if (s.masked === true || (code !== undefined && MASKED.has(code))) {
    const began = text(s.at)
    return {
      id,
      masked: true,
      code: code === 'step-unchecked' ? 'step-unchecked' : 'step-restricted',
      ...(parent === undefined ? {} : { parent }),
      ...(began === undefined ? {} : { at: began }),
    }
  }
  const tool = record(s.tool)
  const connector = text(tool?.connector)
  const name = text(tool?.name)
  const note = text(record(s.note)?.text)
  const label = text(s.label)
  const part = text(s.part)
  const at = text(s.at)
  const durationMs = count(s.durationMs)
  const stepText = text(s.text)
  const args = text(s.arguments)
  const result = text(s.result)
  return {
    id,
    masked: false,
    code: code ?? text(s.type) ?? '',
    textCut: s.textTruncated === true,
    argumentsCut: s.argumentsTruncated === true,
    resultCut: s.resultTruncated === true,
    isError: s.isError === true,
    ...(label === undefined ? {} : { label }),
    ...(part === undefined ? {} : { part }),
    ...(at === undefined ? {} : { at }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(parent === undefined ? {} : { parent }),
    ...(stepText === undefined ? {} : { text: stepText }),
    ...(connector === undefined || name === undefined
      ? {}
      : { tool: { connector, name } }),
    ...(args === undefined ? {} : { arguments: args }),
    ...(result === undefined ? {} : { result }),
    ...(note === undefined ? {} : { note }),
  }
}

/**
 * Read a trace as the core serves it, never trusting it.
 * @param raw - the body of `GET …/turns/:tid/trace`.
 * @returns the trace, or undefined when unreadable.
 */
export function traceOf(raw: unknown): TraceView | undefined {
  const body = record(raw)
  if (body === undefined) return undefined
  if (body.kept === false) return { kept: false, truncated: false, steps: [] }
  if (body.kept !== true || !Array.isArray(body.steps)) return undefined
  const steps = (body.steps as readonly unknown[]).flatMap((raw) => {
    const step = stepOf(raw)
    return step === undefined ? [] : [step]
  })
  const now = record(body.current)
  const nowCode = text(now?.code)
  const nowLabel = text(now?.label)
  const nowTool = record(now?.tool)
  const nowConnector = text(nowTool?.connector)
  const nowName = text(nowTool?.name)
  const sinceMs = count(now?.sinceMs)
  const status = text(body.status)
  const finishedAt = text(body.finishedAt)
  return {
    kept: true,
    truncated: body.truncated !== undefined && body.truncated !== false,
    steps,
    ...(status === undefined ? {} : { status }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(now === undefined
      ? {}
      : {
        // A masked step in course keeps nothing but its code, whatever else it carries.
        current: now.masked === true || (nowCode !== undefined && MASKED.has(nowCode))
          ? {
            masked: true,
            code: nowCode === 'step-unchecked' ? 'step-unchecked' : 'step-restricted',
            ...(sinceMs === undefined ? {} : { sinceMs }),
          }
          : {
            masked: false,
            code: nowCode ?? '',
            ...(nowLabel === undefined ? {} : { label: nowLabel }),
            ...(nowConnector === undefined || nowName === undefined ? {} : { tool: { connector: nowConnector, name: nowName } }),
            ...(sinceMs === undefined ? {} : { sinceMs }),
          },
      }),
  }
}

/**
 * A duration in words: « < 1 s », « 12 s », « 2 min 5 s ».
 * @param ms - milliseconds.
 * @param t - the copy.
 * @returns the words.
 */
export function durationWords(ms: number, t: ChatTranslate): string {
  if (ms < 1000) return t('traceLessThanSecond')
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return t('traceSeconds', { n: String(seconds) })
  return t('traceMinutes', {
    m: String(Math.floor(seconds / 60)),
    s: String(seconds % 60),
  })
}

const PARTS: Readonly<Record<string, ChatKey>> = {
  worker: 'tracePart_worker',
  synthesis: 'tracePart_synthesis',
  peer: 'tracePart_peer',
  reading: 'tracePart_reading',
  council: 'tracePart_council',
  verifier: 'tracePart_verifier',
  revision: 'tracePart_revision',
}

/**
 * A step's name: its code in the screen's words, its label only as a fallback.
 * @param step - the step's code, label and tool.
 * @param step.code - the core's code.
 * @param step.label - the core's label, for a code the screen does not know.
 * @param step.tool - the tool it called.
 * @param t - the copy.
 * @returns the name.
 */
export function stepName(
  step: {
    readonly code: string
    readonly label?: string | undefined
    readonly tool?:
      { readonly connector: string; readonly name: string } | undefined
  },
  t: ChatTranslate,
): string {
  switch (step.code) {
    case 'reasoning':
      return t('traceStepReasoning')
    case 'memory-note':
      return t('traceStepMemory')
    case 'compaction':
      return t('traceStepCompaction')
    case 'subagent':
      return t('traceStepSubagent')
    case 'step-restricted':
      return t('traceRestricted')
    case 'step-unchecked':
      return t('traceUnchecked')
    case 'tool':
      if (step.tool !== undefined)
        return t('traceStepTool', {
          connector: connectorName(step.tool.connector),
          tool: step.tool.name,
        })
      return step.label ?? t('traceStepOther')
    default:
      return step.label ?? t('traceStepOther')
  }
}

/** « qonto » → « Qonto »: the connector's server, as a name. */
const connectorName = (server: string): string =>
  `${server.charAt(0).toUpperCase()}${server.slice(1)}`

/**
 * How long each step took: its own measure, else until the next step, else until the turn's end.
 * @param steps - the steps, in order.
 * @param end - when the turn finished, if it did.
 * @returns the milliseconds by step id, for the steps it is known for.
 */
function durations(
  steps: readonly TraceStep[],
  end: string | undefined,
): ReadonlyMap<string, number> {
  const out = new Map<string, number>()
  steps.forEach((step, index) => {
    if (step.masked) return
    if (step.durationMs !== undefined) {
      out.set(step.id, step.durationMs)
      return
    }
    if (step.at === undefined) return
    // The next step that says when it began, masked or not: a visible step ends where the next begins.
    const next = steps.slice(index + 1).find(s => s.at !== undefined)
    const until = next?.at ?? end
    if (until === undefined) return
    const ms = Date.parse(until) - Date.parse(step.at)
    if (Number.isFinite(ms) && ms >= 0) out.set(step.id, ms)
  })
  return out
}

/** A long text of a step: plain, folded in a box that scrolls on its own, reachable from the keyboard. */
function StepText(props: {
  readonly label?: string | undefined
  readonly text: string
  readonly cut: boolean
  readonly t: ChatTranslate
}): ReactNode {
  return (
    <div className="mw-trace-block">
      {props.label === undefined ? undefined : (
        <p className="mw-ctx-small mw-ctx-muted">{props.label}</p>
      )}
      {/* Plain text: React escapes it; never parsed as Markdown nor HTML, no link made live. */}
      <pre className="mw-trace-text" tabIndex={0} aria-label={props.label}>
        {props.text}
      </pre>
      {props.cut ? (
        <p className="mw-ctx-small mw-ctx-muted" data-testid="trace-cut">
          {props.t('traceCut')}
        </p>
      ) : undefined}
    </div>
  )
}

/** One step: its name, its part, its duration; unfolded on its own when it has something to show. */
function Step(props: {
  readonly step: TraceStep
  readonly ms: number | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { step, t } = props
  const [open, setOpen] = useState(false)
  const body = useId()
  if (step.masked) {
    // Nothing else: no name, no tool, no duration.
    return (
      <li className="mw-trace-step" data-testid="trace-step" data-masked="true">
        {stepName(step, t)}
      </li>
    )
  }
  const part = step.part === undefined ? undefined : PARTS[step.part]
  const head = [
    ...(part === undefined ? [] : [t(part)]),
    stepName(step, t),
    ...(props.ms === undefined ? [] : [durationWords(props.ms, t)]),
  ].join(' · ')
  const hasBody =
    step.text !== undefined ||
    step.arguments !== undefined ||
    step.result !== undefined ||
    step.note !== undefined ||
    step.isError
  return (
    <li
      className="mw-trace-step"
      data-testid="trace-step"
      data-code={step.code}
      data-sub={step.parent === undefined ? undefined : 'true'}
    >
      {!hasBody ? (
        <span>{head}</span>
      ) : (
        <button
          type="button"
          className="mw-trace-toggle"
          aria-expanded={open}
          aria-controls={body}
          onClick={() => {
            setOpen(!open)
          }}
        >
          <span aria-hidden="true">{open ? '▾' : '▸'}</span> {head}
        </button>
      )}
      {!hasBody || !open ? undefined : (
        <div id={body} className="mw-trace-body" data-testid="trace-step-body">
          {step.note === undefined ? undefined : (
            <StepText text={step.note} cut={false} t={t} />
          )}
          {step.text === undefined ? undefined : (
            <StepText text={step.text} cut={step.textCut} t={t} />
          )}
          {step.arguments === undefined ? undefined : (
            <StepText
              label={t('traceArguments')}
              text={step.arguments}
              cut={step.argumentsCut}
              t={t}
            />
          )}
          {step.result === undefined ? undefined : (
            <StepText
              label={t('traceResult')}
              text={step.result}
              cut={step.resultCut}
              t={t}
            />
          )}
          {step.isError ? (
            <p className="mw-ctx-small mw-turn-unchecked" role="note">
              {t('traceToolError')}
            </p>
          ) : undefined}
        </div>
      )}
    </li>
  )
}

/** Where the trace stands, read. */
type Read =
  | { readonly state: 'idle' | 'reading' }
  | { readonly state: 'shown'; readonly trace: TraceView }
  | { readonly state: 'gone' }
  | { readonly state: 'unreadable' }

/**
 * A turn's trace, folded under its answer: « Réflexion · 12 s · 5 étapes ».
 * @param props - the face, where the turn lives, the turn and the copy.
 * @param props.chat - the face; without `turnTrace`, no line.
 * @param props.channelId - the channel of the message that carries the turn.
 * @param props.messageId - the message that carries the turn (the one that mentioned the agent).
 * @param props.turn - the turn.
 * @param props.t - the copy.
 * @param props.pollMs - for tests: how often an unfolded running turn is read again.
 * @returns the line, or nothing when there is no trace to show.
 */
export function TurnTraceLine(props: {
  readonly chat: ChatFace
  readonly channelId: string
  readonly messageId: string
  readonly turn: ChatTurn
  readonly t: ChatTranslate
  readonly pollMs?: number | undefined
}): ReactNode {
  const { chat, channelId, messageId, turn, t } = props
  const steps = traceStepsOf(turn)
  const [open, setOpen] = useState(false)
  const [read, setRead] = useState<Read>({ state: 'idle' })
  const panel = useId()
  const running = isOpen(turn)
  const reading = useRef(false)

  useEffect(() => {
    if (!open || chat.turnTrace === undefined) return undefined
    let live = true
    const fetchTrace = async (): Promise<void> => {
      // One read at a time: a slow answer is never overtaken by a second request.
      if (reading.current || chat.turnTrace === undefined) return
      reading.current = true
      try {
        const trace = traceOf(
          await chat.turnTrace(channelId, messageId, turn.id),
        )
        if (!live) return
        if (trace === undefined) setRead({ state: 'unreadable' })
        else
          setRead(trace.kept ? { state: 'shown', trace } : { state: 'gone' })
      } catch (failure) {
        if (!live) return
        // No trace for this turn (none kept, gone, or not the reader's to see): no line, no error.
        setRead(
          failure instanceof ChatRefusal && failure.status === 404
            ? { state: 'gone' }
            : { state: 'unreadable' },
        )
      } finally {
        reading.current = false
      }
    }
    setRead(held => (held.state === 'shown' ? held : { state: 'reading' }))
    void fetchTrace()
    // Read again while unfolded and the turn runs; folded, or the turn done, nothing more is asked.
    const timer = running
      ? setInterval(() => {
        void fetchTrace()
      }, props.pollMs ?? TRACE_POLL_MS)
      : undefined
    return () => {
      live = false
      if (timer !== undefined) clearInterval(timer)
    }
  }, [open, chat, channelId, messageId, turn.id, running, steps, props.pollMs])

  if (chat.turnTrace === undefined || steps === 0 || read.state === 'gone')
    return undefined
  const stepsWords =
    steps === 1
      ? t('traceStepsOne')
      : t('traceStepsMany', { n: String(steps) })
  const total =
    turn.startedAt !== undefined && turn.finishedAt !== undefined
      ? Date.parse(turn.finishedAt) - Date.parse(turn.startedAt)
      : Number.NaN
  const line =
    running || !Number.isFinite(total) || total < 0
      ? t('traceLineRunning', { steps: stepsWords })
      : t('traceLine', {
        duration: durationWords(total, t),
        steps: stepsWords,
      })
  const trace = read.state === 'shown' ? read.trace : undefined
  const times =
    trace === undefined
      ? new Map<string, number>()
      : durations(trace.steps, trace.finishedAt ?? turn.finishedAt)
  return (
    <div className="mw-trace" data-testid="turn-trace-line">
      <button
        type="button"
        className="mw-trace-toggle mw-trace-head"
        aria-expanded={open}
        aria-controls={panel}
        title={open ? t('traceHide') : t('traceShow')}
        onClick={() => {
          setOpen(!open)
        }}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> {line}
      </button>
      {!open ? undefined : (
        <div id={panel} className="mw-trace-panel" data-testid="turn-trace">
          {read.state === 'reading' || read.state === 'idle' ? (
            <p className="mw-ctx-small mw-ctx-muted">{t('loading')}</p>
          ) : undefined}
          {read.state === 'unreadable' ? (
            <p className="mw-ctx-small mw-turn-unchecked" role="note">
              {t('traceUnreadable')}
            </p>
          ) : undefined}
          {trace === undefined ? undefined : (
            <ol className="mw-trace-steps">
              {trace.steps.map(step => (
                <Step key={step.id} step={step} ms={times.get(step.id)} t={t} />
              ))}
            </ol>
          )}
          {trace?.truncated === true ? (
            <p
              className="mw-ctx-small mw-ctx-muted"
              data-testid="trace-truncated"
            >
              {t('traceCut')}
            </p>
          ) : undefined}
          {trace?.current === undefined || !running ? undefined : (
            <p
              className="mw-ctx-small mw-trace-now"
              role="status"
              data-testid="trace-current"
            >
              {trace.current.masked
                ? stepName({ code: trace.current.code === 'step-unchecked' ? 'step-unchecked' : 'step-restricted' }, t)
                : t('traceNow', {
                  step: stepName(trace.current, t),
                  duration: durationWords(trace.current.sinceMs ?? 0, t),
                })}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
