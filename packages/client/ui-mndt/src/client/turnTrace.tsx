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
import { useEffect, useId, useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { ChatFace, ChatTurn } from './chat.ts'
import type { ChatKey, ChatTranslate } from './chatLocales.ts'
import { isOpen } from './thread.ts'
import { connectorLabel } from './connectorLabel.ts'

/** How often an unfolded trace of a running turn is read again. */
export const TRACE_POLL_MS = 2000

/** One step as the screen shows it, read from the core's. */
export type TraceStep =
  | {
    readonly id: string
    readonly masked: true
    readonly code: 'step-restricted' | 'step-unchecked'
    readonly parent?: string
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
  /** Contents cut for their size (`steps`, `bytes`), or steps the capture could not keep (`capture`). */
  readonly truncated?: 'cut' | 'capture'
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
    return {
      id,
      masked: true,
      code: code === 'step-unchecked' ? 'step-unchecked' : 'step-restricted',
      ...(parent === undefined ? {} : { parent }),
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
  if (body.kept === false) return { kept: false, steps: [] }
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
    ...(body.truncated === 'capture'
      ? { truncated: 'capture' as const }
      : body.truncated === undefined || body.truncated === false ? {} : { truncated: 'cut' as const }),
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

/** An engine call by its part (A3, 23/12: `type: 'call'`, `code: 'call-<part>'`), in the screen's words. */
const CALLS: Readonly<Record<string, ChatKey>> = {
  'call-answer': 'traceCall_answer',
  'call-verifier': 'traceCall_verifier',
  'call-revision': 'traceCall_revision',
  'call-worker': 'traceCall_worker',
  'call-synthesis': 'traceCall_synthesis',
  'call-peer': 'traceCall_peer',
  'call-reading': 'traceCall_reading',
  'call-council': 'traceCall_council',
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
          connector: connectorName(step.tool.connector, t),
          tool: step.tool.name,
        })
      return step.label ?? t('traceStepOther')
    default: {
      const call = Object.hasOwn(CALLS, step.code) ? CALLS[step.code] : undefined
      return call === undefined ? step.label ?? t('traceStepOther') : t(call)
    }
  }
}

/**
 * « machine » → « Ordinateur des agents » (the page's name, as everywhere); « qonto » → « Qonto »: a
 * connector with no name of its own, its server's, capitalised.
 */
const connectorName = (server: string, t: ChatTranslate): string => {
  const label = connectorLabel(server, t)
  return label !== server ? label : `${server.charAt(0).toUpperCase()}${server.slice(1)}`
}

/**
 * How long each step took: its own measure, and nothing else. Never from the times of its neighbours:
 * over a masked or an absent step, that would lend their time to a visible one.
 * @param steps - the steps.
 * @returns the milliseconds by step id, for the steps that carry their own.
 */
function durations(steps: readonly TraceStep[]): ReadonlyMap<string, number> {
  const out = new Map<string, number>()
  for (const step of steps) {
    if (!step.masked && step.durationMs !== undefined) out.set(step.id, step.durationMs)
  }
  return out
}

/** The deepest a step is drawn indented: deeper, it stays at this level (no overflow on a phone). */
const MAX_INDENT_LEVELS = 4

/** @param depth - a step's depth under its calls. @returns its left margin in pixels, 16 a level, capped. */
export function indentOf(depth: number): number {
  return Math.min(Math.max(0, depth), MAX_INDENT_LEVELS) * 16
}

/**
 * How deep each step sits: under its call, its sub-agent, at any depth. A parent the trace does not hold
 * (cut, masked away) counts as one level; a loop is cut where it starts.
 * @param steps - the steps.
 * @returns the depth by step id.
 */
function depths(steps: readonly TraceStep[]): ReadonlyMap<string, number> {
  const parentOf = new Map(steps.map(step => [step.id, step.parent]))
  const out = new Map<string, number>()
  for (const step of steps) {
    let depth = 0
    const seen = new Set<string>([step.id])
    for (let up = step.parent; up !== undefined && !seen.has(up); up = parentOf.get(up)) {
      depth += 1
      seen.add(up)
    }
    out.set(step.id, depth)
  }
  return out
}

/** A long text of a step: plain, folded in a box that scrolls on its own, reachable from the keyboard. */
function StepText(props: {
  readonly label?: string | undefined
  /** What the region is called when it has no label of its own: the step's name. */
  readonly name: string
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
      <pre className="mw-trace-text" tabIndex={0} role="region" aria-label={props.label ?? props.name}>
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
  /** How deep under its calls and sub-agents. */
  readonly depth: number
  readonly t: ChatTranslate
}): ReactNode {
  const { step, t } = props
  const [open, setOpen] = useState(false)
  const body = useId()
  if (step.masked) {
    // Nothing else: no name, no tool, no duration.
    return (
      <li className="mw-trace-step" data-testid="trace-step" data-masked="true" data-depth={props.depth} style={{ marginLeft: indentOf(props.depth) }}>
        {stepName(step, t)}
      </li>
    )
  }
  // The part is said once, by the call: never again in front of a step under it, nor on the call itself.
  const said = step.parent !== undefined || step.code.startsWith('call-')
  const part = said || step.part === undefined ? undefined : PARTS[step.part]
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
      data-depth={props.depth}
      style={{ marginLeft: indentOf(props.depth) }}
    >
      {!hasBody ? (
        <span>{head}</span>
      ) : (
        <button
          type="button"
          className="mw-trace-toggle"
          aria-expanded={open}
          aria-controls={open ? body : undefined}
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
            <StepText name={stepName(step, t)} text={step.note} cut={false} t={t} />
          )}
          {step.text === undefined ? undefined : (
            <StepText name={stepName(step, t)} text={step.text} cut={step.textCut} t={t} />
          )}
          {step.arguments === undefined ? undefined : (
            <StepText
              name={stepName(step, t)}
              label={t('traceArguments')}
              text={step.arguments}
              cut={step.argumentsCut}
              t={t}
            />
          )}
          {step.result === undefined ? undefined : (
            <StepText
              name={stepName(step, t)}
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
  | { readonly state: 'idle' }
  | { readonly state: 'reading' | 'gone' | 'unreadable'; readonly of: string }
  | { readonly state: 'shown'; readonly of: string; readonly trace: TraceView }

/**
 * A turn's trace, folded under its answer: « Réflexion · 12 s · 5 étapes ».
 * @param props - the face, where the turn lives, the turn and the copy.
 * @param props.chat - the face; without `turnTrace`, no line.
 * @param props.channelId - the channel of the message that carries the turn.
 * @param props.messageId - the message that carries the turn (the one that mentioned the agent).
 * @param props.turn - the turn.
 * @param props.t - the copy.
 * @param props.pollMs - for tests: how often an unfolded running turn is read again.
 * @param props.open - unfolded or not, when the thread holds it (the line moves when the answer comes).
 * @param props.onOpen - told when the reader unfolds or folds it.
 * @returns the line, or nothing when the turn has no trace.
 */
export function TurnTraceLine(props: {
  readonly chat: ChatFace
  readonly channelId: string
  readonly messageId: string
  readonly turn: ChatTurn
  readonly t: ChatTranslate
  readonly pollMs?: number | undefined
  readonly open?: boolean
  readonly onOpen?: (open: boolean) => void
}): ReactNode {
  const { chat, channelId, messageId, turn, t } = props
  const steps = traceStepsOf(turn)
  const [ownOpen, setOwnOpen] = useState(false)
  const open = props.open ?? ownOpen
  const [held, setRead] = useState<Read>({ state: 'idle' })
  // Known as no longer kept: remembered when folded, so the line stops announcing steps there are no more of.
  const [goneOf, setGoneOf] = useState<string | undefined>(undefined)
  const panel = useId()
  const running = isOpen(turn)
  // « Réflexion » only when the core says a reasoning step was kept; else « Étapes », never changed by
  // what an unfolding reads (coordination, 23/12).
  const thought = turn.traceReasoning === true
  // What was read is this line's only while it reads the same turn of the same message, in the same channel.
  const of = `${channelId}\u0000${messageId}\u0000${turn.id}`
  const read: Read = held.state !== 'idle' && held.of !== of ? { state: 'idle' } : held

  useEffect(() => {
    // Folded: what was read goes, so the next unfolding never shows it again.
    if (!open || chat.turnTrace === undefined) {
      setRead({ state: 'idle' })
      return undefined
    }
    let live = true
    // One read at a time, for this effect alone: a read left by an earlier one never holds this one up.
    let busy = false
    const fetchTrace = async (): Promise<void> => {
      if (busy) return
      busy = true
      try {
        const reading = chat.turnTrace
        if (reading === undefined) return
        const trace = traceOf(await reading.call(chat, channelId, messageId, turn.id))
        if (!live) return
        if (trace === undefined) setRead({ state: 'unreadable', of })
        else if (trace.kept) setRead({ state: 'shown', of, trace })
        else {
          setRead({ state: 'gone', of })
          setGoneOf(of)
        }
      } catch (failure) {
        if (!live) return
        // None kept, gone, or not the reader's to see: said as no longer kept, never as an error.
        const gone = failure instanceof ChatRefusal && failure.status === 404
        setRead(gone ? { state: 'gone', of } : { state: 'unreadable', of })
        if (gone) setGoneOf(of)
      } finally {
        busy = false
      }
    }
    // While it runs, what is shown stays shown between two reads; a new unfolding starts from loading.
    setRead(now => (now.state === 'shown' && now.of === of ? now : { state: 'reading', of }))
    void fetchTrace()
    // Read again while unfolded and the turn runs; its end is read once more by the effect it triggers.
    const timer = running
      ? setInterval(() => {
        void fetchTrace()
      }, props.pollMs ?? TRACE_POLL_MS)
      : undefined
    return () => {
      live = false
      if (timer !== undefined) clearInterval(timer)
    }
  }, [open, chat, channelId, messageId, turn.id, of, running, steps, props.pollMs])

  if (chat.turnTrace === undefined || steps === 0) return undefined
  const toggle = (): void => {
    if (props.onOpen === undefined) setOwnOpen(!open)
    else props.onOpen(!open)
  }
  // Once read, the steps received: a peer's or the council's come only when their view is revealed.
  const shownSteps = read.state === 'shown' ? read.trace.steps.length : steps
  const stepsWords =
    shownSteps === 1
      ? t('traceStepsOne')
      : t('traceStepsMany', { n: String(shownSteps) })
  const total =
    turn.startedAt !== undefined && turn.finishedAt !== undefined
      ? Date.parse(turn.finishedAt) - Date.parse(turn.startedAt)
      : Number.NaN
  const timed = Number.isFinite(total) && total >= 0
  const line =
    goneOf === of && !running
      ? timed ? t(thought ? 'traceLineGone' : 'traceStepsLineGone', { duration: durationWords(total, t) }) : t(thought ? 'traceLineBare' : 'traceStepsLineBare')
      : running || !timed
        ? t(thought ? 'traceLineRunning' : 'traceStepsLineRunning', { steps: stepsWords })
        : t(thought ? 'traceLine' : 'traceStepsLine', {
          duration: durationWords(total, t),
          steps: stepsWords,
        })
  const trace = read.state === 'shown' ? read.trace : undefined
  const times = trace === undefined ? new Map<string, number>() : durations(trace.steps)
  const levels = trace === undefined ? new Map<string, number>() : depths(trace.steps)
  return (
    <div className="mw-trace" data-testid="turn-trace-line">
      <button
        type="button"
        className="mw-trace-toggle mw-trace-head"
        aria-expanded={open}
        aria-controls={open ? panel : undefined}
        title={open ? t('traceHide') : t('traceShow')}
        onClick={toggle}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> {line}
      </button>
      {!open ? undefined : (
        <div id={panel} className="mw-trace-panel" data-testid="turn-trace">
          {read.state === 'reading' || read.state === 'idle' ? (
            <p className="mw-ctx-small mw-ctx-muted">{t('loading')}</p>
          ) : undefined}
          {read.state === 'gone' ? (
            <p className="mw-ctx-small mw-ctx-muted" data-testid="trace-gone">{t('traceGone')}</p>
          ) : undefined}
          {read.state === 'unreadable' ? (
            <p className="mw-ctx-small mw-turn-unchecked" role="note">
              {t('traceUnreadable')}
            </p>
          ) : undefined}
          {trace === undefined ? undefined : (
            <ol className="mw-trace-steps">
              {trace.steps.map(step => (
                <Step key={step.id} step={step} ms={times.get(step.id)} depth={levels.get(step.id) ?? 0} t={t} />
              ))}
            </ol>
          )}
          {trace?.truncated === undefined ? undefined : (
            <p
              className="mw-ctx-small mw-ctx-muted"
              data-testid="trace-truncated"
            >
              {t(trace.truncated === 'capture' ? 'traceCaptureLost' : 'traceCut')}
            </p>
          )}
          {/* Not a live region: read every 2 s, it would be said every 2 s. */}
          {trace?.current === undefined || !running ? undefined : (
            <p className="mw-ctx-small mw-trace-now" data-testid="trace-current">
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
