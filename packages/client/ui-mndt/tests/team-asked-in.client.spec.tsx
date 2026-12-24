// @vitest-environment jsdom
/**
 * « Une carte t'attend dans Ma lane » (23/12, A3 d5cdaf9bfd `askedIn`): under the answer a personal card was
 * asked from, for the card's person alone (the core serves askedIn to them only), while the card waits;
 * the link opens the card in the lane.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatCard, ChatChannel, ChatMessage } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const at = '2026-12-23T08:00:00.000Z'
const channelOf = (over: Partial<ChatChannel>): ChatChannel => ({
  id: 'chn_c', name: 'compta', title: 'Compta', kind: 'team', members: [you, sophie], agents: ['agt_1'], connectors: [],
  createdBy: you, createdAt: at, ...over,
})
const compta = channelOf({})
const lane = channelOf({ id: 'lane_1', name: 'lane', title: '', kind: 'solo', members: [you] })
const asking: ChatMessage = {
  id: 'msg_q', channelId: 'chn_c', author: { kind: 'human', email: you }, text: '@assistant retiens que je relis le vendredi', mentions: ['agt_1'],
  createdAt: at, updatedAt: at,
}
const answer: ChatMessage = {
  id: 'msg_a', channelId: 'chn_c', author: { kind: 'agent', agentId: 'agt_1' }, replyTo: 'msg_q', text: 'Je te propose une note.',
  mentions: [], createdAt: '2026-12-23T08:00:05.000Z', updatedAt: '2026-12-23T08:00:05.000Z',
}
const card = (over: Record<string, unknown> = {}): ChatCard => ({
  id: 'apr_1', kind: 'propose_memory', title: 'Retenir une note', requestedBy: 'agt_1', requestedAt: '2026-12-23T08:00:04.000Z',
  channelId: 'lane_1', state: 'pending', askedIn: { channelId: 'chn_c', messageId: 'msg_a' }, ...over,
} as ChatCard)

const thread = async (cards: readonly ThreadCard[], onAskedCard = vi.fn()): Promise<ReturnType<typeof vi.fn>> => {
  const chat = createMockChat({ you, agents: [], channels: [compta, lane], messages: [asking, answer] }, () => Date.parse(at))
  render(
    <ChannelThread
      chat={chat} channel={compta} agents={[]} cards={cards} canDecide onDecide={vi.fn(async () => undefined)}
      you={you} onAskedCard={onAskedCard} t={chatFrench} pollMs={10_000}
    />,
  )
  await screen.findByText('Je te propose une note.', {}, { timeout: 5000 })
  return onAskedCard
}

describe('under the answer the card was asked from', () => {
  it('one line under that answer, for its person; the link names that card', async () => {
    const open = await thread([card()])
    const line = screen.getByTestId('asked-in')
    expect(line.textContent).toBe('Une carte t\'attend dans Ma lane. Voir la carte')
    const item = line.closest('.mw-feed-item') as HTMLElement
    expect(within(item).getByText('Je te propose une note.')).toBeTruthy()
    expect(within(item).queryByText(/retiens que je relis/u)).toBeNull()
    fireEvent.click(within(line).getByRole('button', { name: 'Voir la carte' }))
    expect(open).toHaveBeenCalledTimes(1)
    expect((open.mock.calls[0]?.[0] as ThreadCard).id).toBe('apr_1')
  })

  it('nothing for another member: the core serves them no askedIn (beside one served, which shows)', async () => {
    const open = await thread([card({ id: 'apr_9', askedIn: undefined }), card()])
    const lines = screen.getAllByTestId('asked-in')
    expect(lines).toHaveLength(1)
    fireEvent.click(within(lines[0] as HTMLElement).getByRole('button', { name: 'Voir la carte' }))
    expect((open.mock.calls[0]?.[0] as ThreadCard).id).toBe('apr_1')
  })

  it('nothing for a malformed askedIn, nor for one naming another message or channel', async () => {
    await thread([
      card({ askedIn: 'chn_c/msg_a' }), card({ id: 'apr_2', askedIn: { channelId: 'chn_c' } }),
      card({ id: 'apr_3', askedIn: { channelId: 'chn_c', messageId: 'msg_q' } }), card({ id: 'apr_4', askedIn: { channelId: 'chn_x', messageId: 'msg_a' } }),
    ])
    const lines = screen.queryAllByTestId('asked-in')
    // apr_3 sits under the asking message, never under the answer; the others nowhere.
    expect(lines).toHaveLength(1)
    expect((lines[0]?.closest('.mw-feed-item') as HTMLElement).textContent).toMatch(/retiens que je relis/u)
  })

  it('gone once the card is decided, either way', async () => {
    for (const state of ['approved', 'rejected'] as const) {
      cleanup()
      const chat = createMockChat({ you, agents: [], channels: [compta, lane], messages: [asking, answer] }, () => Date.parse(at))
      const drawn = (cards: readonly ThreadCard[]): ReactNode => (
        <ChannelThread
          chat={chat} channel={compta} agents={[]} cards={cards} canDecide onDecide={vi.fn(async () => undefined)}
          you={you} onAskedCard={vi.fn()} t={chatFrench} pollMs={10_000}
        />
      )
      const { rerender } = render(drawn([card()]))
      expect(await screen.findByTestId('asked-in', {}, { timeout: 5000 })).toBeTruthy()
      rerender(drawn([card({ state, decidedBy: you, decidedAt: at })]))
      await waitFor(() => { expect(screen.queryByTestId('asked-in')).toBeNull() })
    }
  })
})

describe('the link opens the right card', () => {
  const face = (): MndtFace => {
    const page: PageStateRow = { you, canWrite: true, canAdmin: true, role: 'owner', missions: [], briefs: [], approvals: [], memories: [] }
    return new Proxy({}, {
      get: (_target, key) => {
        if (key === 'state') return async () => page
        if (key === 'members') return async () => [{ subject: you, role: 'owner' }, { subject: sophie, role: 'operator' }]
        if (key === 'search') return async () => ({ hits: [], memoryUnavailable: false })
        return async () => { throw new Error('non utilise') }
      },
    }) as MndtFace
  }

  it('from the channel, a click opens the lane with that card in focus, not another one', async () => {
    const other = card({ id: 'apr_0', title: 'Une autre carte', askedIn: undefined, requestedAt: '2026-12-23T07:00:00.000Z' })
    const chat = createMockChat(
      { you, agents: [], channels: [lane, compta], messages: [asking, answer], cards: [other, card()] },
      () => Date.parse('2026-12-23T08:01:00.000Z'),
    )
    render(<CollabPage api={face()} chat={chat} tc={chatFrench} team={{ names: {} }} />)
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    fireEvent.click(await within(rail).findByRole('button', { name: '# Compta' }))
    const line = await screen.findByTestId('asked-in', {}, { timeout: 5000 })
    fireEvent.click(within(line).getByRole('button', { name: 'Voir la carte' }))
    await waitFor(() => { expect(document.activeElement?.getAttribute('data-card-id')).toBe('apr_1') }, { timeout: 5000 })
    expect(screen.queryByText('Je te propose une note.')).toBeNull()
  })
})
