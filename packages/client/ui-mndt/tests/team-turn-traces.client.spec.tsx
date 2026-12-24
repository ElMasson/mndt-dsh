// @vitest-environment jsdom
/**
 * Traces (23/12, contract §C): under an agent's answer, one folded line « Réflexion · 41 s · 5 étapes »;
 * a click unfolds the steps in order, each with its duration, each unfolded on its own. Read at the
 * unfolding only, then every 2 s while unfolded and the turn runs. A step the reader may not read says
 * « Étape masquée (accès restreint) » and nothing else. No trace, an expired one: no line, no error.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatChannel, ChatFace, ChatMessage, ChatTurn } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'
import { createHttpChat } from '../src/client/httpChat.ts'
import { stepName, traceOf } from '../src/client/turnTrace.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const duke = 'duke@datanalysis.re'
const t0 = Date.parse('2026-12-23T08:00:00.000Z')
const at = (seconds: number): string => new Date(t0 + seconds * 1000).toISOString()

const channelOf = (kind: 'solo' | 'team' | 'direct'): ChatChannel => ({
  id: `chn_${kind}`,
  name: kind,
  title: kind === 'team' ? 'Compta' : '',
  kind,
  members: kind === 'solo' ? [you] : [you, duke],
  agents: ['agt_1'],
  connectors: [],
  createdBy: you,
  createdAt: at(0),
})

/** A turn: done in 41 s, unless it runs (then it has no end). */
const turnOf = (turn: Partial<ChatTurn> & { readonly id: string }): ChatTurn =>
  turn.status === 'running'
    ? { agentId: 'agt_1', startedAt: at(0), ...turn, status: 'running' }
    : { agentId: 'agt_1', status: 'done', startedAt: at(0), finishedAt: at(41), ...turn }
/** The face's trace read, spied: the mock always has it. */
const traceSpy = (chat: ChatFace) => vi.spyOn(chat as ChatFace & Required<Pick<ChatFace, 'turnTrace'>>, 'turnTrace')
const asking = (channel: ChatChannel, turn: Partial<ChatTurn> & { readonly id: string }): ChatMessage => ({
  id: 'msg_1',
  channelId: channel.id,
  author: { kind: 'human', email: you },
  text: '@assistant les virements de décembre ?',
  mentions: ['agt_1'],
  turns: [turnOf(turn)],
  createdAt: at(0),
  updatedAt: at(41),
})
const answer = (channel: ChatChannel): ChatMessage => ({
  id: 'msg_2',
  channelId: channel.id,
  author: { kind: 'agent', agentId: 'agt_1' },
  replyTo: 'msg_1',
  text: 'Trois virements en décembre.',
  mentions: [],
  createdAt: at(41),
  updatedAt: at(41),
})

const fullTrace = {
  turnId: 'trn_1',
  status: 'done',
  startedAt: at(0),
  finishedAt: at(41),
  kept: true,
  truncated: 'steps',
  steps: [
    { id: 's1', part: 'answer', type: 'memory', at: at(0), durationMs: 400, code: 'memory-note', label: 'Note de mémoire lue', note: { kind: 'fact', scope: 'group', text: 'Orange paie à 60 jours.' } },
    { id: 's2', part: 'answer', type: 'reasoning', at: at(1), durationMs: 12_000, code: 'reasoning', label: 'Thinking (engine words)', text: 'Je cherche <a href="https://x.example">ici</a> les virements.', textTruncated: true },
    { id: 's3', part: 'answer', type: 'tool-call', at: at(13), durationMs: 812, code: 'tool', label: 'Qonto : list_transactions', tool: { connector: 'qonto', name: 'list_transactions' }, arguments: '{"month":"2026-12"}', result: '3 lignes', isError: false },
    { id: 's4', part: 'verifier', type: 'compaction', at: at(20), durationMs: 5000, code: 'compaction', label: 'Contexte résumé' },
    { id: 's5', part: 'answer', type: 'subagent', at: at(25), parent: 's3', code: 'subagent', label: 'Sous-agent' },
    { id: 's6', part: 'answer', type: 'tool-call', at: at(30), durationMs: 120, masked: true, code: 'step-restricted', label: 'MUST NOT SHOW', tool: { connector: 'secret', name: 'x' } },
    { id: 's7', part: 'answer', type: 'tool-call', at: at(35), masked: true, code: 'step-unchecked' },
    { id: 's8', part: 'answer', type: 'tool-call', at: at(36), code: 'x-new', label: 'Nouvelle étape' },
  ],
}

const draw = async (
  channel: ChatChannel,
  messages: readonly ChatMessage[],
  traces: Record<string, unknown> | undefined,
  tracePollMs = 10_000,
): Promise<ReturnType<typeof createMockChat>> => {
  const chat = createMockChat(
    { you, agents: [], channels: [channel], messages, ...(traces === undefined ? {} : { traces }) },
    () => t0 + 60_000,
  )
  render(
    <ChannelThread
      chat={chat}
      channel={channel}
      agents={[]}
      cards={[]}
      canDecide
      onDecide={vi.fn(async () => undefined)}
      names={{ [duke]: 'duke' }}
      t={chatFrench}
      pollMs={10_000}
      tracePollMs={tracePollMs}
    />,
  )
  await screen.findByText(messages[0]?.text ?? '', {}, { timeout: 5000 })
  return chat
}

const article = (id: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(`[data-testid="chat-message"][data-id="${id}"]`)
  if (found === null) throw new Error(`no message ${id}`)
  return found
}

describe('a turn\'s trace: one folded line under its answer, read only when unfolded', () => {
  for (const kind of ['solo', 'team', 'direct'] as const) {
    it(`${kind}: « Réflexion · 41 s · 8 étapes » under the answer, and nothing is read before the click`, async () => {
      const channel = channelOf(kind)
      const chat = await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 8 }), answer(channel)], { trn_1: fullTrace })
      const read = traceSpy(chat)
      const line = within(article('msg_2')).getByTestId('turn-trace-line')
      expect(line.textContent).toContain('Réflexion · 41 s · 8 étapes')
      // Under the answer only: not also under the turn's line of the asking message.
      expect(within(article('msg_1')).queryByTestId('turn-trace-line')).toBeNull()
      expect(read).not.toHaveBeenCalled()
      const head = within(line).getByRole('button', { name: /Réflexion · 41 s/u })
      expect(head.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(head)
      await within(line).findAllByTestId('trace-step')
      expect(read).toHaveBeenCalledTimes(1)
      expect(read).toHaveBeenCalledWith(channel.id, 'msg_1', 'trn_1')
      expect(head.getAttribute('aria-expanded')).toBe('true')
    })
  }

  it('no line without a trace: traceSteps absent or 0, and no face for it', async () => {
    const channel = channelOf('team')
    await draw(channel, [asking(channel, { id: 'trn_1' }), answer(channel)], { trn_1: fullTrace })
    expect(screen.queryByTestId('turn-trace-line')).toBeNull()
    cleanup()
    await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 0 }), answer(channel)], { trn_1: fullTrace })
    expect(screen.queryByTestId('turn-trace-line')).toBeNull()
    cleanup()
    await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 3 }), answer(channel)], undefined)
    expect(screen.queryByTestId('turn-trace-line')).toBeNull()
  })

  it('no request for the messages only shown: ten answered turns, nothing read', async () => {
    const channel = channelOf('team')
    const many: ChatMessage[] = []
    for (let i = 0; i < 10; i += 1) {
      many.push({ ...asking(channel, { id: `trn_${String(i)}`, traceReasoning: true, traceSteps: 2 }), id: `ask_${String(i)}`, createdAt: at(i * 100), text: `Question ${String(i)}` })
      many.push({ ...answer(channel), id: `ans_${String(i)}`, replyTo: `ask_${String(i)}`, createdAt: at(i * 100 + 50), text: `Réponse ${String(i)}` })
    }
    const chat = await draw(channel, many, { trn_0: fullTrace })
    const read = traceSpy(chat)
    expect(screen.getAllByTestId('turn-trace-line')).toHaveLength(10)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
    expect(read).not.toHaveBeenCalled()
  })

  it('the steps in order, each with its duration; the codes in the screen\'s words; a masked step says that and nothing else', async () => {
    const channel = channelOf('team')
    await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 8 }), answer(channel)], { trn_1: fullTrace })
    fireEvent.click(within(article('msg_2')).getByRole('button', { name: /Réflexion · 41 s/u }))
    const steps = await screen.findAllByTestId('trace-step')
    expect(steps.map(s => s.textContent.replace(/^[▸▾]\s*/u, ''))).toEqual([
      'Note de mémoire lue · < 1 s',
      'Réflexion · 12 s',
      'Qonto : list_transactions · < 1 s',
      'Vérification · Contexte résumé · 5 s',
      // No measure of its own: no duration, never one guessed from its neighbours' times.
      'Sous-agent',
      'Étape masquée (accès restreint)',
      'Étape masquée (vérification impossible)',
      'Nouvelle étape',
    ])
    // The sub-agent sits under its parent; nothing of the masked step leaks, not even its duration.
    expect(steps[4]?.getAttribute('data-sub')).toBe('true')
    expect(document.body.textContent).not.toContain('MUST NOT SHOW')
    expect(document.body.textContent).not.toContain('Secret')
    expect(steps[5]?.querySelector('button')).toBeNull()
    // The trace was cut: said once, briefly.
    expect(screen.getByTestId('trace-truncated').textContent).toBe('Contenu coupé, trop long.')
  })

  it('a step unfolds on its own: its text plain, never HTML nor a live link, in a box that scrolls; a cut text says so', async () => {
    const channel = channelOf('team')
    await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 8 }), answer(channel)], { trn_1: fullTrace })
    fireEvent.click(within(article('msg_2')).getByRole('button', { name: /Réflexion · 41 s/u }))
    const thinking = await screen.findByRole('button', { name: /^Réflexion · 12 s$/u })
    fireEvent.click(thinking)
    expect(thinking.getAttribute('aria-expanded')).toBe('true')
    const body = screen.getByTestId('trace-step-body')
    const box = body.querySelector('pre')
    expect(box?.textContent).toBe('Je cherche <a href="https://x.example">ici</a> les virements.')
    expect(body.querySelector('a')).toBeNull()
    expect(box?.getAttribute('tabindex')).toBe('0')
    expect(within(body).getByTestId('trace-cut').textContent).toBe('Contenu coupé, trop long.')
    // The tool: what was asked, what came back.
    fireEvent.click(screen.getByRole('button', { name: /Qonto : list_transactions/u }))
    expect(screen.getByText('{"month":"2026-12"}')).toBeTruthy()
    expect(screen.getByText('3 lignes')).toBeTruthy()
    expect(screen.getByText('Ce qui a été demandé')).toBeTruthy()
  })

  it('kept:false (none, or expired) and a 404: the line stays and says the steps are no longer kept, no error', async () => {
    const channel = channelOf('team')
    for (const traces of [{ trn_1: { turnId: 'trn_1', status: 'done', kept: false, code: 'trace-expired', steps: [] } }, {}]) {
      await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 4 }), answer(channel)], traces)
      fireEvent.click(within(article('msg_2')).getByRole('button', { name: /Réflexion/u }))
      expect((await screen.findByTestId('trace-gone')).textContent).toBe('Les étapes ne sont plus gardées.')
      expect(screen.getByTestId('turn-trace-line')).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByRole('note')).toBeNull()
      cleanup()
    }
  })

  it('a trace that cannot be read says so in one fixed sentence, never the core\'s words', async () => {
    const channel = channelOf('team')
    const chat = await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 4 }), answer(channel)], { trn_1: fullTrace })
    traceSpy(chat).mockImplementation((async () => { throw new Error('ECONNRESET upstream DSH') }))
    fireEvent.click(within(article('msg_2')).getByRole('button', { name: /Réflexion/u }))
    expect((await screen.findByRole('note')).textContent).toBe('Les étapes ne se lisent pas pour l\'instant : réessaie dans un moment.')
    expect(document.body.textContent).not.toContain('ECONNRESET')
  })
})

describe('while the turn runs', () => {
  const running = (seconds: number, masked = false): unknown => ({
    turnId: 'trn_1',
    status: 'running',
    startedAt: at(0),
    kept: true,
    steps: [{ id: 's1', part: 'answer', type: 'reasoning', at: at(0), code: 'reasoning', text: 'Je regarde.' }],
    current: masked
      ? { type: 'tool-call', sinceMs: seconds * 1000, masked: true, code: 'step-restricted' }
      : { type: 'tool-call', sinceMs: seconds * 1000, code: 'tool', label: 'Qonto : list_transactions' },
  })

  it('the line is under the turn until its answer comes; unfolded, the step in course is said and read again every 2 s; folded, nothing more', async () => {
    const channel = channelOf('team')
    const traces: Record<string, unknown> = { trn_1: running(3) }
    const chat = await draw(channel, [asking(channel, { id: 'trn_1', status: 'running', traceReasoning: true, traceSteps: 2 })], traces, 50)
    const read = traceSpy(chat)
    const line = within(article('msg_1')).getByTestId('turn-trace-line')
    expect(line.textContent).toContain('Réflexion en cours · 2 étapes')
    fireEvent.click(within(line).getByRole('button', { name: /Réflexion en cours/u }))
    // The current step names no connector when it is masked; here it is readable.
    expect((await screen.findByTestId('trace-current')).textContent).toBe('En cours : Qonto : list_transactions · 3 s')
    traces.trn_1 = running(5, true)
    await waitFor(() => { expect(screen.getByTestId('trace-current').textContent).toBe('Étape masquée (accès restreint)') }, { timeout: 2000 })
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(within(line).getByRole('button', { name: /Réflexion en cours/u }))
    const after = read.mock.calls.length
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)) })
    expect(read.mock.calls.length).toBe(after)
  })

  it('a done turn unfolded is read once, not every 2 s', async () => {
    const channel = channelOf('team')
    const chat = await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 8 }), answer(channel)], { trn_1: fullTrace }, 50)
    const read = traceSpy(chat)
    fireEvent.click(within(article('msg_2')).getByRole('button', { name: /Réflexion/u }))
    await screen.findAllByTestId('trace-step')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)) })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('a step hidden between two reads loses its content on screen, even unfolded', async () => {
    const channel = channelOf('team')
    const open = running(1)
    const traces: Record<string, unknown> = { trn_1: open }
    await draw(channel, [asking(channel, { id: 'trn_1', status: 'running', traceReasoning: true, traceSteps: 1 })], traces, 50)
    fireEvent.click(screen.getByRole('button', { name: /Réflexion en cours/u }))
    fireEvent.click(await screen.findByRole('button', { name: /^Réflexion$/u }))
    expect(screen.getByText('Je regarde.')).toBeTruthy()
    traces.trn_1 = { ...(open as object), steps: [{ id: 's1', part: 'answer', type: 'reasoning', at: at(0), masked: true, code: 'step-restricted' }] }
    await waitFor(() => { expect(screen.queryByText('Je regarde.')).toBeNull() }, { timeout: 2000 })
    expect(screen.getByTestId('trace-step').textContent).toBe('Étape masquée (accès restreint)')
  })
})

describe('traceOf never trusts the body', () => {
  it('a masked step keeps nothing but its code; an unreadable body is undefined', () => {
    const read = traceOf({ kept: true, steps: [{ id: 's1', masked: true, code: 'step-restricted', label: 'x', text: 'secret', tool: { connector: 'a', name: 'b' } }] })
    expect(read?.steps).toEqual([{ id: 's1', masked: true, code: 'step-restricted' }])
    expect(traceOf({ kept: true })).toBeUndefined()
    expect(traceOf('nope')).toBeUndefined()
    expect(traceOf({ kept: false, code: 'trace-none', steps: [] })).toEqual({ kept: false, steps: [] })
  })
})

describe('the routes, as the core serves them (§C, §D)', () => {
  it('the trace and the history: their exact paths, ids encoded', async () => {
    const urls: string[] = []
    const fetcher = vi.fn(async (input: string) => {
      urls.push(input)
      return new Response(JSON.stringify({ messages: [], more: false, kept: false, steps: [] }), { status: 200 })
    })
    const http = createHttpChat(fetcher)
    await http.turnTrace?.('chn 1', 'msg/2', 'trn_3')
    await http.older?.('chn_1', 'msg_9')
    await http.older?.('chn_1', 'msg_9', 20)
    expect(urls).toEqual([
      '/mndt-api/channels/chn%201/messages/msg%2F2/turns/trn_3/trace',
      '/mndt-api/channels/chn_1/messages?before=msg_9',
      '/mndt-api/channels/chn_1/messages?before=msg_9&limit=20',
    ])
  })

  it('a 404 of the trace comes back as a refusal with its code, so the screen draws no line', async () => {
    const http = createHttpChat(async () => new Response(JSON.stringify({ error: 'no', code: 'trace-not-found' }), { status: 404 }))
    await expect(http.turnTrace?.('c', 'm', 't')).rejects.toMatchObject({ status: 404, code: 'trace-not-found' })
  })
})

describe('the step in course: its tool named by the screen, the label only a fallback (decision 23/12)', () => {
  const body = (current: Record<string, unknown>): unknown => ({ turnId: 'trn_1', status: 'running', kept: true, steps: [], current })

  it('with its tool: the screen names it, whatever the label says', () => {
    const read = traceOf(body({ type: 'tool-call', sinceMs: 3000, code: 'tool', label: 'core words', tool: { connector: 'qonto', name: 'list_transactions' } }))
    expect(read?.current).toEqual({ masked: false, code: 'tool', label: 'core words', tool: { connector: 'qonto', name: 'list_transactions' }, sinceMs: 3000 })
    expect(stepName(read!.current!, chatFrench)).toBe('Qonto : list_transactions')
  })

  it('without its tool: the label, as a fallback', () => {
    const read = traceOf(body({ type: 'tool-call', sinceMs: 3000, code: 'tool', label: 'Qonto : list_transactions' }))
    expect(read?.current?.tool).toBeUndefined()
    expect(stepName(read!.current!, chatFrench)).toBe('Qonto : list_transactions')
  })

  it('a tool half given is no tool: the label, as a fallback', () => {
    const read = traceOf(body({ code: 'tool', label: 'Repli', tool: { connector: 'qonto' } }))
    expect(read?.current?.tool).toBeUndefined()
    expect(stepName(read!.current!, chatFrench)).toBe('Repli')
  })

  it('masked: nothing but its code, even when a tool or a label comes with it', () => {
    for (const code of ['step-restricted', 'step-unchecked'] as const) {
      const read = traceOf(body({ type: 'tool-call', sinceMs: 1000, masked: true, code, label: 'MUST NOT', tool: { connector: 'secret', name: 'x' } }))
      expect(read?.current).toEqual({ masked: true, code, sinceMs: 1000 })
    }
  })

  it('on screen: the tool in course, named from its code and tool', async () => {
    const channel = channelOf('team')
    const traces = { trn_1: body({ type: 'tool-call', sinceMs: 4000, code: 'tool', label: 'core words', tool: { connector: 'dolibarr', name: 'get_invoices' } }) }
    await draw(channel, [asking(channel, { id: 'trn_1', status: 'running', traceReasoning: true, traceSteps: 1 })], traces)
    fireEvent.click(screen.getByRole('button', { name: /Réflexion en cours/u }))
    expect((await screen.findByTestId('trace-current')).textContent).toBe('En cours : Dolibarr : get_invoices · 4 s')
    expect(document.body.textContent).not.toContain('core words')
  })
})

describe('the core\'s shapes after review (23/12)', () => {
  it('a step without its own measure shows no duration, even between two that have one', async () => {
    const channel = channelOf('team')
    const trace = {
      turnId: 'trn_1', status: 'done', kept: true, startedAt: at(0), finishedAt: at(41),
      steps: [
        { id: 'a1b2c3d4', part: 'answer', type: 'reasoning', at: at(0), durationMs: 2000, code: 'reasoning', text: 'a' },
        { id: 'e5f6a7b8', masked: true, code: 'step-restricted' },
        { id: 'c9d0e1f2', part: 'answer', type: 'reasoning', at: at(30), code: 'reasoning', text: 'b' },
      ],
    }
    await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 3 }), answer(channel)], { trn_1: trace })
    fireEvent.click(within(article('msg_2')).getByRole('button', { name: /Réflexion · 41 s/u }))
    const steps = await screen.findAllByTestId('trace-step')
    expect(steps.map(step => step.textContent.replace(/^[▸▾]\s*/u, ''))).toEqual(['Réflexion · 2 s', 'Étape masquée (accès restreint)', 'Réflexion'])
  })

  it('« capture »: some steps could not be kept, said in its own words', async () => {
    const channel = channelOf('team')
    for (const [truncated, said] of [['capture', 'Une partie des étapes n\'a pas pu être gardée.'], ['bytes', 'Contenu coupé, trop long.'], ['steps', 'Contenu coupé, trop long.']] as const) {
      const trace = { turnId: 'trn_1', status: 'done', kept: true, truncated, steps: [{ id: 'a1b2c3d4', part: 'answer', type: 'compaction', at: at(0), code: 'compaction' }] }
      await draw(channel, [asking(channel, { id: 'trn_1', traceReasoning: true, traceSteps: 1 }), answer(channel)], { trn_1: trace })
      fireEvent.click(within(article('msg_2')).getByRole('button', { name: /Réflexion/u }))
      expect((await screen.findByTestId('trace-truncated')).textContent).toBe(said)
      cleanup()
    }
  })

  it('unfolded, the line counts the steps received: fewer than announced, then more when a peer\'s view is revealed', async () => {
    const channel = channelOf('team')
    const step = (id: string, part: string): unknown => ({ id, part, type: 'reasoning', at: at(0), code: 'reasoning', text: id })
    const traces: Record<string, unknown> = { trn_1: { turnId: 'trn_1', status: 'running', kept: true, steps: [step('a1b2c3d4', 'answer')] } }
    await draw(channel, [asking(channel, { id: 'trn_1', status: 'running', traceReasoning: true, traceSteps: 4 })], traces, 50)
    const line = within(article('msg_1')).getByTestId('turn-trace-line')
    expect(line.textContent).toContain('4 étapes')
    fireEvent.click(within(line).getByRole('button', { name: /Réflexion en cours/u }))
    await waitFor(() => { expect(line.textContent).toContain('Réflexion en cours · 1 étape') })
    traces.trn_1 = { turnId: 'trn_1', status: 'running', kept: true, steps: [step('a1b2c3d4', 'answer'), step('b1b2c3d4', 'peer'), step('c1b2c3d4', 'peer'), step('d1b2c3d4', 'council')] }
    await waitFor(() => { expect(line.textContent).toContain('Réflexion en cours · 4 étapes') }, { timeout: 2000 })
    expect(screen.getAllByTestId('trace-step')).toHaveLength(4)
  })

  it('a step stays unfolded across reads by its opaque id, wherever it moves', async () => {
    const channel = channelOf('team')
    const step = (id: string, text: string): unknown => ({ id, part: 'answer', type: 'reasoning', at: at(0), code: 'reasoning', text })
    const traces: Record<string, unknown> = { trn_1: { turnId: 'trn_1', status: 'running', kept: true, steps: [step('9f8e7d6c', 'Je lis.')] } }
    await draw(channel, [asking(channel, { id: 'trn_1', status: 'running', traceReasoning: true, traceSteps: 1 })], traces, 50)
    fireEvent.click(screen.getByRole('button', { name: /Réflexion en cours/u }))
    fireEvent.click(await screen.findByRole('button', { name: /^Réflexion$/u }))
    expect(screen.getByText('Je lis.')).toBeTruthy()
    // A peer's step revealed before it: the unfolded one is still unfolded, the new one folded.
    traces.trn_1 = { turnId: 'trn_1', status: 'running', kept: true, steps: [step('0a1b2c3d', 'Avis du pair.'), step('9f8e7d6c', 'Je lis.')] }
    await waitFor(() => { expect(screen.getAllByTestId('trace-step')).toHaveLength(2) }, { timeout: 2000 })
    expect(screen.getByText('Je lis.')).toBeTruthy()
    expect(screen.queryByText('Avis du pair.')).toBeNull()
  })
})
