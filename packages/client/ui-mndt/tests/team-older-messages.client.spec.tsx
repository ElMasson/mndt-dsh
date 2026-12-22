// @vitest-environment jsdom
/**
 * History (23/12, contract §D): a full first page may have older messages; « Messages plus anciens »
 * at the top of the thread reads the ones before the first shown, and puts them above without moving
 * what the reader is reading. A decided card whose message was not loaded joins it when it comes.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatChannel, ChatFace, ChatMessage } from '../src/client/chat.ts'
import { ChatRefusal } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const t0 = Date.parse('2026-12-23T08:00:00.000Z')
const at = (minutes: number): string => new Date(t0 + minutes * 60_000).toISOString()
const channel: ChatChannel = {
  id: 'chn_c', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at(0),
}
const said = (n: number): ChatMessage => ({
  id: `msg_${String(n).padStart(2, '0')}`, channelId: channel.id, author: { kind: 'human', email: you }, text: `Message ${String(n)}`,
  mentions: [], createdAt: at(n), updatedAt: at(n),
})
const thread = (n: number): ChatMessage[] => Array.from({ length: n }, (_unused, i) => said(i + 1))

const draw = async (
  messages: readonly ChatMessage[],
  firstPage: number,
  cards: readonly ThreadCard[] = [],
): Promise<ReturnType<typeof createMockChat>> => {
  const chat = createMockChat({ you, agents: [], channels: [channel], messages, firstPage }, () => t0 + 3_600_000)
  render(
    <ChannelThread
      chat={chat} channel={channel} agents={[]} cards={cards} canDecide onDecide={vi.fn(async () => undefined)}
      t={chatFrench} pollMs={10_000} firstPage={firstPage}
    />,
  )
  await screen.findByText(messages.at(-1)?.text ?? '', {}, { timeout: 5000 })
  return chat
}
/** The face's history read, spied: the mock always has it. */
const olderSpy = (chat: ChatFace) => vi.spyOn(chat as ChatFace & Required<Pick<ChatFace, 'older'>>, 'older')
const shown = (): string[] => screen.getAllByTestId('chat-message').map(m => m.querySelector('.mw-message-body')?.textContent ?? '')

describe('« Messages plus anciens »', () => {
  it('a full first page offers it; each click reads the messages before the first shown, until none remain', async () => {
    const chat = await draw(thread(7), 3)
    const older = olderSpy(chat)
    expect(shown()).toEqual(['Message 5', 'Message 6', 'Message 7'])
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    await screen.findByText('Message 4')
    expect(older).toHaveBeenLastCalledWith(channel.id, 'msg_05')
    // The mock serves up to 50 at a time: the four older ones, and nothing remains.
    expect(shown()).toEqual(['Message 1', 'Message 2', 'Message 3', 'Message 4', 'Message 5', 'Message 6', 'Message 7'])
    expect(screen.queryByRole('button', { name: 'Messages plus anciens' })).toBeNull()
  })

  it('a page shorter than full is the whole thread: no button, nothing read', async () => {
    const chat = await draw(thread(2), 3)
    const older = olderSpy(chat)
    expect(screen.queryByRole('button', { name: 'Messages plus anciens' })).toBeNull()
    expect(older).not.toHaveBeenCalled()
  })

  it('older messages that cannot be read: one fixed sentence, the button stays to try again', async () => {
    const chat = await draw(thread(5), 3)
    olderSpy(chat).mockImplementation((async () => { throw new ChatRefusal('upstream raw words', 500) }))
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    expect((await screen.findByTestId('older-unreadable')).textContent)
      .toBe('Les messages plus anciens ne se lisent pas pour l\'instant : réessaie dans un moment.')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(document.body.textContent).not.toContain('upstream raw words')
    expect(screen.getByRole('button', { name: 'Messages plus anciens' })).toBeTruthy()
  })

  it('a decided card whose message was not loaded joins its message when it comes, once', async () => {
    const card = {
      id: 'apr_1', kind: 'propose_memory', title: 'x', requestedBy: you, requestedAt: at(1), channelId: channel.id, messageId: 'msg_01',
      state: 'approved', decidedBy: you, decidedAt: at(1), memoryProposal: { kind: 'fact', text: 'Orange paie à 60 jours.', scope: { kind: 'group', id: channel.id } },
    } as unknown as ThreadCard
    await draw(thread(5), 3, [card])
    // Older than every message shown, decided: not shown, as its message is not.
    expect(screen.queryByText(/Orange paie à 60 jours/u)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    await screen.findByText('Message 1')
    await waitFor(() => { expect(screen.getAllByText(/Orange paie à 60 jours/u)).toHaveLength(1) })
    const first = screen.getAllByTestId('chat-message')[0]
    expect(first?.textContent).toContain('Orange paie à 60 jours')
  })

  it('the history keeps the reader on what they read: the thread\'s distance to its end is restored', async () => {
    await draw(thread(5), 3)
    const feed = screen.getByTestId('chat-thread')
    // jsdom has no layout: the box is 200 px a message, as a browser would lay it out.
    Object.defineProperty(feed, 'scrollHeight', { configurable: true, get: () => feed.querySelectorAll('[data-testid="chat-message"]').length * 200 })
    feed.scrollTop = 0
    fireEvent.click(screen.getByRole('button', { name: 'Messages plus anciens' }))
    await screen.findByText('Message 1')
    // 3 messages (600 px), read from the top; 2 come above (400 px): the reader is moved down by them, on the same message.
    await waitFor(() => { expect(feed.scrollTop).toBe(400) })
  })
})
