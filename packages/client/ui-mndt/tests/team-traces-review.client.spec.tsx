// @vitest-environment jsdom
/**
 * C's review of dc88dfa11e (23/12): each point, the test that fails first.
 * 1 a hole in the history; 2 a page of one channel landing in another; 3 a trace stuck on loading;
 * 4 stale contents; 5 an expired trace; 6 a trace unfolded while the turn runs; 7 `more` served;
 * 8 accessibility; 9 the rounding of durations.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatChannel, ChatFace, ChatMessage, ChatTurn, OlderMessages } from '../src/client/chat.ts'
import { ChatRefusal } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'
import { durationWords, TurnTraceLine } from '../src/client/turnTrace.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const t0 = Date.parse('2026-12-23T08:00:00.000Z')
const at = (minutes: number): string => new Date(t0 + minutes * 60_000).toISOString()
const channelNamed = (id: string): ChatChannel => ({
  id, name: id, title: id, kind: 'team', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at(0),
})
const said = (channel: ChatChannel, n: number): ChatMessage => ({
  id: `${channel.id}_${String(n).padStart(2, '0')}`, channelId: channel.id, author: { kind: 'human', email: you },
  text: `${channel.id} message ${String(n)}`, mentions: [], createdAt: at(n), updatedAt: at(n),
})
/** The props every thread of these tests shares. */
const threadOf = (chat: ChatFace, channel: ChatChannel) => ({
  chat, channel, agents: [], cards: [], canDecide: true, onDecide: vi.fn(async () => undefined), t: chatFrench,
})
const texts = (): string[] => screen.queryAllByTestId('chat-message').map(m => m.querySelector('.mw-message-body')?.textContent ?? '')

describe('1. the history has no hole', () => {
  it('an old message changed outside the loaded window waits for its page, and is not the cursor', async () => {
    const a = channelNamed('chn_a')
    const messages = Array.from({ length: 7 }, (_unused, i) => said(a, i + 1))
    const chat = createMockChat({ you, agents: [], channels: [a], messages, firstPage: 3 }, () => t0 + 3_600_000)
    render(<ChannelThread {...threadOf(chat, a)} pollMs={30} />)
    await screen.findByText('chn_a message 7')
    // Message 2, outside the window, is deleted: the next read of changes brings it.
    await chat.remove(a.id, 'chn_a_02')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)) })
    expect(screen.queryAllByTestId('chat-message').map(m => m.getAttribute('data-id'))).toEqual(['chn_a_05', 'chn_a_06', 'chn_a_07'])
    const older = vi.spyOn(chat as ChatFace & Required<Pick<ChatFace, 'older'>>, 'older')
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    await screen.findByText('chn_a message 1')
    expect(older).toHaveBeenCalledWith(a.id, 'chn_a_05')
    expect(screen.queryAllByTestId('chat-message').map(m => m.getAttribute('data-id')))
      .toEqual(['chn_a_01', 'chn_a_02', 'chn_a_03', 'chn_a_04', 'chn_a_05', 'chn_a_06', 'chn_a_07'])
  })
})

describe('2. a page of one channel never lands in another', () => {
  it('older messages asked in A, answered once B is shown: ignored, and B starts clean', async () => {
    const a = channelNamed('chn_a')
    const b = channelNamed('chn_b')
    const messages = [
      ...Array.from({ length: 5 }, (_unused, i) => said(a, i + 1)),
      ...Array.from({ length: 2 }, (_unused, i) => said(b, i + 1)),
    ]
    const base = createMockChat({ you, agents: [], channels: [a, b], messages, firstPage: 3 }, () => t0 + 3_600_000)
    let answer: ((page: OlderMessages) => void) | undefined
    const chat: ChatFace = { ...base, older: async () => new Promise<OlderMessages>((resolve) => { answer = resolve }) }
    const { rerender } = render(<ChannelThread {...threadOf(chat, a)} pollMs={10_000} />)
    await screen.findByText('chn_a message 5')
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    rerender(<ChannelThread {...threadOf(chat, b)} pollMs={10_000} />)
    await screen.findByText('chn_b message 2')
    await act(async () => { answer?.({ messages: [said(a, 1), said(a, 2)], more: false }) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    expect(texts()).toEqual(['chn_b message 1', 'chn_b message 2'])
    // B's first page is short: no history to offer, whatever A was doing.
    expect(screen.queryByRole('button', { name: 'Messages plus anciens' })).toBeNull()
  })
})

const turnOf = (over: Partial<ChatTurn>): ChatTurn => ({ id: 'trn_1', agentId: 'agt_1', status: 'running', startedAt: at(0), traceReasoning: true, traceSteps: 1, ...over })
const step = (id: string, text: string): unknown => ({ id, part: 'answer', type: 'reasoning', at: at(0), durationMs: 2000, code: 'reasoning', text })
const body = (status: string, steps: unknown[], more: Record<string, unknown> = {}): unknown => ({ turnId: 'trn_1', status, kept: true, steps, ...more })
const faceWith = (read: NonNullable<ChatFace['turnTrace']>): ChatFace => ({ ...createMockChat({ you, agents: [], channels: [], messages: [] }), turnTrace: read })
interface LineOver { channelId?: string; messageId?: string; open?: boolean; onOpen?: (open: boolean) => void }
const line = (chat: ChatFace, turn: ChatTurn, over: LineOver = {}) => (
  <TurnTraceLine chat={chat} channelId={over.channelId ?? 'chn_a'} messageId={over.messageId ?? 'msg_1'} turn={turn} t={chatFrench} pollMs={40}
    {...(over.open === undefined ? {} : { open: over.open })} {...(over.onOpen === undefined ? {} : { onOpen: over.onOpen })} />
)

describe('3. a trace never stays on loading', () => {
  it('a read in flight when the turn ends is dropped, and the turn\'s end is always read once more', async () => {
    const calls: string[] = []
    const chat = faceWith(async (_c, _m, _t) => {
      calls.push('read')
      // The first read never answers; the next ones do, with the turn done.
      if (calls.length === 1) return new Promise<unknown>(() => undefined)
      return body('done', [step('a1b2c3d4', 'Fini.')])
    })
    const { rerender } = render(line(chat, turnOf({})))
    fireEvent.click(screen.getByRole('button', { name: /Réflexion en cours/u }))
    expect(screen.getByText('Chargement…')).toBeTruthy()
    rerender(line(chat, turnOf({ status: 'done', finishedAt: at(1) })))
    expect(await screen.findByRole('button', { name: /^Réflexion · 2 s$/u })).toBeTruthy()
    expect(screen.queryByText('Chargement…')).toBeNull()
  })
})

describe('4. no stale contents', () => {
  it('folded then unfolded: loading, never the old contents; a failed read takes the contents away', async () => {
    let fail = false
    const chat = faceWith(async () => {
      if (fail) throw new ChatRefusal('down', 503)
      return body('running', [step('a1b2c3d4', 'Ancien contenu.')])
    })
    render(line(chat, turnOf({})))
    const head = screen.getByRole('button', { name: /Réflexion en cours/u })
    fireEvent.click(head)
    fireEvent.click(await screen.findByRole('button', { name: /^Réflexion · 2 s$/u }))
    expect(screen.getByText('Ancien contenu.')).toBeTruthy()
    fireEvent.click(head)
    let release: (() => void) | undefined
    const slow = new Promise<void>((resolve) => { release = resolve })
    chat.turnTrace = async () => { await slow; return body('running', [step('a1b2c3d4', 'Nouveau.')]) }
    fireEvent.click(head)
    expect(screen.queryByText('Ancien contenu.')).toBeNull()
    expect(screen.getByText('Chargement…')).toBeTruthy()
    await act(async () => { release?.() })
    await screen.findAllByTestId('trace-step')
    // While unfolded and read every 2 s, a failed read takes the contents away.
    fail = true
    chat.turnTrace = async () => { throw new ChatRefusal('down', 503) }
    await waitFor(() => { expect(screen.queryAllByTestId('trace-step')).toHaveLength(0) }, { timeout: 2000 })
    expect(screen.getByRole('note').textContent).toBe('Les étapes ne se lisent pas pour l\'instant : réessaie dans un moment.')
  })

  it('another channel or message on the same line: its trace is read anew, the other one is gone', async () => {
    const chat = faceWith(async channelId => body('done', [step('a1b2c3d4', `Contenu de ${channelId}.`)]))
    const done = turnOf({ status: 'done', finishedAt: at(1) })
    const { rerender } = render(line(chat, done, { channelId: 'chn_a' }))
    fireEvent.click(screen.getByRole('button', { name: /Réflexion · 1 min/u }))
    fireEvent.click(await screen.findByRole('button', { name: /^Réflexion · 2 s$/u }))
    expect(screen.getByText('Contenu de chn_a.')).toBeTruthy()
    rerender(line(chat, done, { channelId: 'chn_b' }))
    expect(screen.queryByText('Contenu de chn_a.')).toBeNull()
  })
})

describe('5. an expired trace keeps its line, and says so', () => {
  for (const reply of ['expired', 'none', '404'] as const) {
    it(`${reply}: the line stays; unfolded, « Les étapes ne sont plus gardées. »`, async () => {
      const chat = faceWith(async () => {
        if (reply === '404') throw new ChatRefusal('gone', 404, 'trace-not-found')
        return { turnId: 'trn_1', status: 'done', kept: false, code: reply === 'expired' ? 'trace-expired' : 'trace-none', steps: [] }
      })
      render(line(chat, turnOf({ status: 'done', finishedAt: at(1), traceReasoning: true, traceSteps: 4 })))
      fireEvent.click(screen.getByRole('button', { name: /Réflexion/u }))
      expect(await screen.findByText('Les étapes ne sont plus gardées.')).toBeTruthy()
      expect(screen.getByTestId('turn-trace-line')).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  }
})

describe('6. unfolded while the turn runs, still unfolded when the answer comes', () => {
  it('the line moves under the answer, unfolded: its state is the thread\'s, by turn', async () => {
    const c = channelNamed('chn_a')
    const ask: ChatMessage = { ...said(c, 1), mentions: ['agt_1'], turns: [turnOf({ traceReasoning: true, traceSteps: 1 })] }
    const done: ChatMessage = { ...ask, turns: [turnOf({ status: 'done', finishedAt: at(2), traceReasoning: true, traceSteps: 1 })], updatedAt: at(2) }
    const reply: ChatMessage = {
      id: 'chn_a_02', channelId: c.id, author: { kind: 'agent', agentId: 'agt_1' }, replyTo: ask.id, text: 'Voilà.', mentions: [], createdAt: at(2), updatedAt: at(2),
    }
    let answered = false
    const base = createMockChat({ you, agents: [], channels: [c], messages: [ask], traces: { trn_1: body('running', [step('a1b2c3d4', 'Je lis.')]) } }, () => t0 + 3_600_000)
    const chat: ChatFace = {
      ...base,
      messages: async () => ({ messages: [ask], cursor: 'c0' }),
      changes: async () => ({ messages: answered ? [done, reply] : [], cursor: 'c1' }),
    }
    render(<ChannelThread {...threadOf(chat, c)} pollMs={30} tracePollMs={30} />)
    await screen.findByText('chn_a message 1')
    fireEvent.click(screen.getByRole('button', { name: /Réflexion en cours/u }))
    await screen.findAllByTestId('trace-step')
    // The answer arrives, the turn is done: the line moves under the answer, still unfolded.
    answered = true
    const text = await screen.findByText('Voilà.', {}, { timeout: 2000 })
    const article = text.closest<HTMLElement>('[data-testid="chat-message"]')
    expect(article).not.toBeNull()
    await waitFor(() => { expect(within(article!).getByTestId('turn-trace-line').querySelector('button')?.getAttribute('aria-expanded')).toBe('true') })
  })
})

describe('7. `more` served with the first page', () => {
  for (const [more, shown] of [[true, true], [false, false]] as const) {
    it(`more: ${String(more)} wins over the count of the page`, async () => {
      const c = channelNamed('chn_a')
      // Two messages, a first page of two: by the count, « full »; by `more`, what the core says.
      const base = createMockChat({ you, agents: [], channels: [c], messages: [said(c, 1), said(c, 2)] }, () => t0 + 3_600_000)
      const chat: ChatFace = { ...base, messages: async id => ({ ...(await base.messages(id)), more }) }
      render(<ChannelThread {...threadOf(chat, c)} pollMs={10_000} />)
      await screen.findByText('chn_a message 2')
      expect(screen.queryByRole('button', { name: 'Messages plus anciens' }) !== null).toBe(shown)
    })
  }
})

describe('8. accessibility', () => {
  it('after older messages: focus on the newest loaded, and how many said once', async () => {
    const c = channelNamed('chn_a')
    const messages = Array.from({ length: 5 }, (_unused, i) => said(c, i + 1))
    const chat = createMockChat({ you, agents: [], channels: [c], messages, firstPage: 3 }, () => t0 + 3_600_000)
    render(<ChannelThread {...threadOf(chat, c)} pollMs={10_000} />)
    await screen.findByText('chn_a message 5')
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    await screen.findByText('chn_a message 1')
    expect(document.activeElement?.getAttribute('data-id')).toBe('chn_a_02')
    expect(screen.getByTestId('older-loaded').textContent).toBe('2 messages plus anciens chargés.')
  })

  it('aria-controls only when the panel exists; a scrolling text is a named region; no live region read every 2 s', async () => {
    const chat = faceWith(async () => body('running', [step('a1b2c3d4', 'Texte.')], { current: { type: 'tool-call', sinceMs: 1000, code: 'tool', label: 'Qonto : x' } }))
    render(line(chat, turnOf({})))
    const head = screen.getByRole('button', { name: /Réflexion en cours/u })
    expect(head.hasAttribute('aria-controls')).toBe(false)
    fireEvent.click(head)
    expect(document.getElementById(head.getAttribute('aria-controls') ?? '')).not.toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: /^Réflexion · 2 s$/u }))
    expect(screen.getByRole('region', { name: 'Réflexion' }).textContent).toBe('Texte.')
    expect(screen.getByTestId('trace-current').closest('[role="status"], [aria-live]')).toBeNull()
  })
})

describe('9. durations: rounded once, then written', () => {
  it('59.5 s is a minute: « 1 min 0 s », as 60 s is; 59.4 s is « 59 s »', () => {
    expect(durationWords(59_500, chatFrench)).toBe(durationWords(60_000, chatFrench))
    expect(durationWords(59_499, chatFrench)).toBe('59 s')
    expect(durationWords(119_600, chatFrench)).toBe('2 min 0 s')
  })
})
