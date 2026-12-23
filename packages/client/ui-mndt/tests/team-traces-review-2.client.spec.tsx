// @vitest-environment jsdom
/**
 * The coordination's pass on 9482bfd947 (23/12): each point, its test red first.
 * 1 an older page racing a deletion; 2 a new message in the bound's millisecond; 3 an expired line
 * announcing steps; 4 the live region kept mounted; 5 `more` from the core alone; 6 another person.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatChanges, ChatChannel, ChatFace, ChatMessage, ChatTurn, OlderMessages } from '../src/client/chat.ts'
import { ChatRefusal } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'
import { TurnTraceLine } from '../src/client/turnTrace.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const t0 = Date.parse('2026-12-23T08:00:00.000Z')
const at = (minutes: number): string => new Date(t0 + minutes * 60_000).toISOString()
const c: ChatChannel = { id: 'chn_a', name: 'a', title: 'A', kind: 'team', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at(0) }
const said = (id: string, minute: number, text: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id, channelId: c.id, author: { kind: 'human', email: you }, text, mentions: [], createdAt: at(minute), updatedAt: at(minute), ...over,
})
const base = createMockChat({ you, agents: [], channels: [c], messages: [] }, () => t0)
/** A face whose pages the test writes. */
const face = (over: Partial<ChatFace>): ChatFace => ({ ...base, ...over })
const threadOf = (chat: ChatFace, extra: { you?: string; pollMs?: number } = {}) => (
  <ChannelThread chat={chat} channel={c} agents={[]} cards={[]} canDecide onDecide={vi.fn(async () => undefined)} t={chatFrench}
    pollMs={extra.pollMs ?? 30} you={extra.you ?? you} />
)
const ids = (): (string | null)[] => screen.queryAllByTestId('chat-message').map(m => m.getAttribute('data-id'))

describe('1. an older page never brings back a message deleted while it was on its way', () => {
  it('the deletion read during the request is replayed when the page comes', async () => {
    const two = said('m2', 2, 'Deux')
    let changes: readonly ChatMessage[] = []
    let answer: ((page: OlderMessages) => void) | undefined
    const chat = face({
      messages: async () => ({ messages: [said('m3', 3, 'Trois')], cursor: 'c0', more: true }),
      // Each change is read once, as a cursor reads it.
      changes: async (): Promise<ChatChanges> => {
        const page = changes
        changes = []
        return { messages: page, cursor: 'c1' }
      },
      older: async () => new Promise<OlderMessages>((resolve) => { answer = resolve }),
    })
    render(threadOf(chat))
    await screen.findByText('Trois')
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    // While the page is on its way, m2 is deleted: the read of changes brings its deletion.
    changes = [{ ...two, deletedAt: at(10), updatedAt: at(10) }]
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
    // The page was read before the deletion: it brings m2 alive.
    await act(async () => { answer?.({ messages: [said('m1', 1, 'Un'), two], more: false }) })
    await screen.findByText('Un')
    expect(ids()).toEqual(['m1', 'm2', 'm3'])
    expect(screen.queryByText('Deux')).toBeNull()
  })
})

describe('2. a new message in the very millisecond of the bound is never lost', () => {
  it('same createdAt as the oldest read, a smaller id: shown', async () => {
    let changes: readonly ChatMessage[] = []
    const chat = face({
      messages: async () => ({ messages: [said('m_b', 5, 'Borne'), said('m_c', 6, 'Après')], cursor: 'c0', more: true }),
      changes: async (): Promise<ChatChanges> => ({ messages: changes, cursor: 'c1' }),
    })
    render(threadOf(chat))
    await screen.findByText('Borne')
    changes = [said('m_a', 5, 'Même milliseconde')]
    expect(await screen.findByText('Même milliseconde', {}, { timeout: 2000 })).toBeTruthy()
  })
})

describe('3. an expired trace no longer announces its steps', () => {
  it('once known as no longer kept, the folded line says no count', async () => {
    const turn: ChatTurn = { id: 'trn_1', agentId: 'agt_1', status: 'done', startedAt: at(0), finishedAt: at(1), traceReasoning: true, traceSteps: 4 }
    const chat = face({ turnTrace: async () => { throw new ChatRefusal('gone', 404, 'trace-not-found') } })
    render(<TurnTraceLine chat={chat} channelId="chn_a" messageId="msg_1" turn={turn} t={chatFrench} />)
    const head = screen.getByRole('button', { name: /Réflexion · 1 min 0 s · 4 étapes/u })
    fireEvent.click(head)
    await screen.findByTestId('trace-gone')
    expect(head.textContent).not.toContain('étape')
    fireEvent.click(head)
    expect(head.textContent).not.toContain('étape')
    expect(head.textContent).toContain('Réflexion · 1 min 0 s')
  })
})

describe('4. the count of older messages: one live region, kept mounted', () => {
  it('there before any loading, empty, polite, not a second status; its text changes when they come', async () => {
    const chat = createMockChat({ you, agents: [], channels: [c], messages: [said('m1', 1, 'Un'), said('m2', 2, 'Deux'), said('m3', 3, 'Trois')], firstPage: 2 }, () => t0)
    render(threadOf(chat, { pollMs: 10_000 }))
    await screen.findByText('Trois')
    const live = screen.getByTestId('older-loaded')
    expect(live.textContent).toBe('')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.getAttribute('role')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    await screen.findByText('Un')
    expect(screen.getByTestId('older-loaded')).toBe(live)
    expect(live.textContent).toBe('1 message plus ancien chargé.')
  })
})

describe('5. `more` is the core\'s alone', () => {
  it('a full first page without `more`: no button', async () => {
    const chat = face({ messages: async () => ({ messages: [said('m1', 1, 'Un'), said('m2', 2, 'Deux')], cursor: 'c0' }), changes: async () => ({ messages: [], cursor: 'c1' }) })
    render(threadOf(chat, { pollMs: 10_000 }))
    await screen.findByText('Deux')
    expect(screen.queryByRole('button', { name: 'Messages plus anciens' })).toBeNull()
  })
})

describe('6. another person on the same page', () => {
  it('the thread is read anew for them: nothing of the other one stays', async () => {
    const asked: string[] = []
    let reader = you
    const chat = face({
      messages: async () => { asked.push(reader); return { messages: [said(`m_${reader}`, 1, `Fil de ${reader}`)], cursor: 'c0', more: false } },
      changes: async () => ({ messages: [], cursor: 'c1' }),
    })
    const { rerender } = render(threadOf(chat, { pollMs: 10_000 }))
    await screen.findByText(`Fil de ${you}`)
    reader = 'autre@datanalysis.re'
    rerender(threadOf(chat, { pollMs: 10_000, you: reader }))
    await screen.findByText(`Fil de ${reader}`)
    expect(screen.queryByText(`Fil de ${you}`)).toBeNull()
    expect(asked).toEqual([you, reader])
  })

  it('an older page asked for the one before lands on nothing, readable or not', async () => {
    let reader = you
    const answers: ((page: OlderMessages) => void)[] = []
    const failures: ((failure: Error) => void)[] = []
    const chat = face({
      messages: async () => ({ messages: [said(`m_${reader}`, 5, `Fil de ${reader}`)], cursor: 'c0', more: true }),
      changes: async () => ({ messages: [], cursor: 'c1' }),
      older: async () => new Promise<OlderMessages>((resolve, reject) => { answers.push(resolve); failures.push(reject) }),
    })
    const { rerender } = render(threadOf(chat, { pollMs: 10_000 }))
    await screen.findByText(`Fil de ${you}`)
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    reader = 'autre@datanalysis.re'
    rerender(threadOf(chat, { pollMs: 10_000, you: reader }))
    await screen.findByText(`Fil de ${reader}`)
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    // The first person's page fails, then the second's is still on its way: nothing said, nothing shown.
    await act(async () => { failures[0]?.(new Error('down')) })
    expect(screen.queryByTestId('older-unreadable')).toBeNull()
    await act(async () => { answers[0]?.({ messages: [said('m_old', 1, 'Ancien de l\'autre')], more: false }) })
    expect(screen.queryByText('Ancien de l\'autre')).toBeNull()
  })
})

describe('7. a change set aside replays only over its own page (coordination, 23/12)', () => {
  it('m3 changed while m50-m99 came: not shown above them, then deleted with its own page', async () => {
    const three = said('m3', 3, 'Trois')
    let changes: readonly ChatMessage[] = []
    const answers: ((page: OlderMessages) => void)[] = []
    const chat = face({
      messages: async () => ({ messages: [said('m100', 100, 'Cent')], cursor: 'c0', more: true }),
      changes: async (): Promise<ChatChanges> => {
        const page = changes
        changes = []
        return { messages: page, cursor: 'c1' }
      },
      older: async () => new Promise<OlderMessages>((resolve) => { answers.push(resolve) }),
    })
    render(threadOf(chat))
    await screen.findByText('Cent')
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    changes = [{ ...three, text: 'Trois modifié', updatedAt: at(200) }]
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
    await act(async () => { answers[0]?.({ messages: [said('m50', 50, 'Cinquante'), said('m99', 99, 'Quatre-vingt-dix-neuf')], more: true }) })
    await screen.findByText('Cinquante')
    expect(ids()).toEqual(['m50', 'm99', 'm100'])
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    await act(async () => { answers[1]?.({ messages: [{ ...three, deletedAt: at(201), updatedAt: at(201) }, said('m4', 4, 'Quatre')], more: false }) })
    await screen.findByText('Quatre')
    expect(ids()).toEqual(['m3', 'm4', 'm50', 'm99', 'm100'])
    expect(screen.queryByText('Trois modifié')).toBeNull()
  })

  it('an empty page replays nothing', async () => {
    let changes: readonly ChatMessage[] = []
    let answer: ((page: OlderMessages) => void) | undefined
    const chat = face({
      messages: async () => ({ messages: [said('m100', 100, 'Cent')], cursor: 'c0', more: true }),
      changes: async (): Promise<ChatChanges> => {
        const page = changes
        changes = []
        return { messages: page, cursor: 'c1' }
      },
      older: async () => new Promise<OlderMessages>((resolve) => { answer = resolve }),
    })
    render(threadOf(chat))
    await screen.findByText('Cent')
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    changes = [said('m3', 3, 'Trois')]
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
    await act(async () => { answer?.({ messages: [], more: false }) })
    expect(ids()).toEqual(['m100'])
  })
})

describe('8. two loads of the same count are both said', () => {
  it('the live region is emptied while a page is read, then says the same sentence again', async () => {
    const answers: ((page: OlderMessages) => void)[] = []
    const chat = face({
      messages: async () => ({ messages: [said('m9', 9, 'Neuf')], cursor: 'c0', more: true }),
      changes: async () => ({ messages: [], cursor: 'c1' }),
      older: async () => new Promise<OlderMessages>((resolve) => { answers.push(resolve) }),
    })
    render(threadOf(chat, { pollMs: 10_000 }))
    await screen.findByText('Neuf')
    const live = screen.getByTestId('older-loaded')
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    await act(async () => { answers[0]?.({ messages: [said('m7', 7, 'Sept'), said('m8', 8, 'Huit')], more: true }) })
    expect(live.textContent).toBe('2 messages plus anciens chargés.')
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    // On its way: emptied, so the next sentence is a change, said even when it is the same.
    expect(live.textContent).toBe('')
    await act(async () => { answers[1]?.({ messages: [said('m5', 5, 'Cinq'), said('m6', 6, 'Six')], more: false }) })
    expect(live.textContent).toBe('2 messages plus anciens chargés.')
  })
})
