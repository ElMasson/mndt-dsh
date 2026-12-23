// @vitest-environment jsdom
/**
 * Recette de la onzième (22/12, Stéphane) : une carte est un élément du fil, à sa date, comme un message.
 * Décidée, elle tient en une ligne à cette place (« ✓ Validée par … · date — texte »), dépliable au clic ;
 * en attente, elle reste entière à sa place. Rien n'est épinglé sous le fil, dans la lane comme dans un canal.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatChannel, ChatMessage } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const duke = 'duke@datanalysis.re'
const t0 = Date.parse('2026-12-22T09:00:00.000Z')
const at = (minutes: number): string =>
  new Date(t0 + minutes * 60_000).toISOString()

const lane: ChatChannel = {
  id: 'lane_1',
  name: 'lane',
  title: '',
  kind: 'solo',
  members: [you],
  agents: [],
  connectors: [],
  createdBy: you,
  createdAt: at(0),
}
const team: ChatChannel = {
  id: 'chn_c',
  name: 'compta',
  title: 'Compta',
  kind: 'team',
  members: [you, duke],
  agents: [],
  connectors: [],
  createdBy: you,
  createdAt: at(0),
}
const message = (
  channel: ChatChannel,
  id: string,
  minute: number,
  text: string,
): ChatMessage => ({
  id,
  channelId: channel.id,
  author: { kind: 'human', email: you },
  text,
  mentions: [],
  createdAt: at(minute),
  updatedAt: at(minute),
})
const note = (
  channel: ChatChannel,
  id: string,
  minute: number,
  text: string,
  over: Record<string, unknown> = {},
): ThreadCard =>
  ({
    id,
    kind: 'propose_memory',
    title: 'TITRE DU MODELE',
    requestedBy: you,
    requestedAt: at(minute),
    channelId: channel.id,
    state: 'approved',
    decidedBy: duke,
    decidedAt: at(minute + 1),
    memoryProposal: { kind: 'fact', text, scope: { kind: 'person', id: you } },
    ...over,
  }) as unknown as ThreadCard

const draw = async (
  channel: ChatChannel,
  messages: readonly ChatMessage[],
  cards: readonly ThreadCard[],
): Promise<HTMLElement> => {
  const chat = createMockChat(
    { you, agents: [], channels: [channel], messages },
    () => t0 + 3_600_000,
  )
  render(
    <ChannelThread
      chat={chat}
      channel={channel}
      agents={[]}
      cards={cards}
      canDecide
      onDecide={vi.fn(async () => undefined)}
      names={{ [duke]: 'duke' }}
      t={chatFrench}
      pollMs={10_000}
    />,
  )
  await screen.findByText(messages[0]?.text ?? '', {}, { timeout: 5000 })
  return screen.getByTestId('chat-thread')
}

/** The thread's items, in DOM order: a message by its text, a card by its line or its whole box. */
const order = (feed: HTMLElement, words: readonly string[]): string[] =>
  [...feed.querySelectorAll('.mw-feed-item')].flatMap((item) => {
    const said = words.find(w => item.textContent.includes(w))
    return said === undefined ? [] : [said]
  })

describe('a card is an item of the thread, at its date (recette 22/12)', () => {
  for (const channel of [lane, team]) {
    it(`${channel.kind}: 3 decided cards then 2 messages, in the order of time, nothing pinned under the thread`, async () => {
      const feed = await draw(
        channel,
        [
          message(channel, 'msg_1', 5, 'Bonjour'),
          message(channel, 'msg_2', 40, 'Et la relance Orange ?'),
          message(channel, 'msg_3', 50, 'Merci'),
        ],
        [
          note(
            channel,
            'apr_1',
            10,
            'Stéphane relit les factures le vendredi.',
          ),
          note(channel, 'apr_2', 20, 'Orange paie à 60 jours.'),
          note(channel, 'apr_3', 30, 'Le comité se tient le mardi.', {
            state: 'rejected',
          }),
        ],
      )
      const words = [
        'Bonjour',
        'relit les factures',
        'paie à 60 jours',
        'comité se tient',
        'relance Orange',
        'Merci',
      ]
      expect(order(feed, words)).toEqual(words)
      // The last item of the thread is the last message, never a card.
      const items = [...feed.querySelectorAll('.mw-feed-item')]
      expect(items.at(-1)?.textContent).toContain('Merci')
      // Nothing pinned: every child of the thread is one of its items, cards included.
      expect([...feed.children].map(c => c.className)).toEqual(items.map(() => 'mw-feed-item'))
      expect(feed.querySelectorAll('[data-testid="card-decided-line"]')).toHaveLength(3)
    })
  }

  it('decided: one line « Validée par duke · date — the note », opened and closed on a click', async () => {
    await draw(
      lane,
      [message(lane, 'msg_1', 5, 'Bonjour')],
      [note(lane, 'apr_1', 10, 'Stéphane relit les factures le vendredi.')],
    )
    const line = screen.getByTestId('card-decided-line')
    expect(line.textContent).toMatch(
      /^Validée par duke · .+ — Stéphane relit les factures le vendredi\.$/u,
    )
    expect(line.getAttribute('aria-expanded')).toBe('false')
    // Folded: none of the whole card.
    expect(screen.queryByTestId('chat-card')).toBeNull()
    fireEvent.click(line)
    expect(line.getAttribute('aria-expanded')).toBe('true')
    const whole = screen.getByTestId('chat-card')
    expect(
      within(whole).getByTestId('chat-card-decision').textContent,
    ).toContain('Validée')
    fireEvent.click(line)
    expect(screen.queryByTestId('chat-card')).toBeNull()
  })

  it('refused: « Refusée par duke · … » on its line', async () => {
    await draw(
      lane,
      [message(lane, 'msg_1', 5, 'Bonjour')],
      [
        note(lane, 'apr_1', 10, 'Orange paie à 60 jours.', {
          state: 'rejected',
        }),
      ],
    )
    expect(screen.getByTestId('card-decided-line').textContent).toMatch(
      /^Refusée par duke · .+ — Orange paie à 60 jours\.$/u,
    )
  })

  it('waiting: the whole card at its place, between the messages around it', async () => {
    const feed = await draw(
      team,
      [
        message(team, 'msg_1', 5, 'Bonjour'),
        message(team, 'msg_2', 40, 'Merci'),
      ],
      [
        note(team, 'apr_1', 10, 'Le comité se tient le mardi.', {
          state: 'pending',
          decidedBy: undefined,
          decidedAt: undefined,
        }),
      ],
    )
    expect(screen.queryByTestId('card-decided-line')).toBeNull()
    const whole = screen.getByTestId('chat-card')
    expect(within(whole).getByRole('button', { name: 'Valider' })).toBeTruthy()
    expect(order(feed, ['Bonjour', 'comité se tient', 'Merci'])).toEqual([
      'Bonjour',
      'comité se tient',
      'Merci',
    ])
  })

  it('a decided card a message asked for: one line under its message too', async () => {
    await draw(
      team,
      [message(team, 'msg_1', 5, 'Bonjour')],
      [
        note(team, 'apr_1', 6, 'Orange paie à 60 jours.', {
          messageId: 'msg_1',
        }),
      ],
    )
    expect(screen.getByTestId('card-decided-line').textContent).toContain(
      'Orange paie à 60 jours.',
    )
    expect(screen.queryByTestId('chat-card')).toBeNull()
  })
})

describe('edges of the thread (C on α, 22/12)', () => {
  const pending = { state: 'pending', decidedBy: undefined, decidedAt: undefined }

  it('a card after the last message: last, after it', async () => {
    const feed = await draw(team, [message(team, 'msg_1', 5, 'Bonjour')], [note(team, 'apr_1', 30, 'Clôture le 30.')])
    expect(order(feed, ['Bonjour', 'Clôture'])).toEqual(['Bonjour', 'Clôture'])
    expect([...feed.querySelectorAll('.mw-feed-item')].at(-1)?.textContent).toContain('Clôture le 30.')
  })

  it('a card at the same minute as a message: after it, never before', async () => {
    const feed = await draw(
      team,
      [message(team, 'msg_1', 5, 'Bonjour'), message(team, 'msg_2', 10, 'Merci')],
      [note(team, 'apr_1', 10, 'Même minute.')],
    )
    expect(order(feed, ['Bonjour', 'Merci', 'Même minute'])).toEqual(['Bonjour', 'Merci', 'Même minute'])
  })

  it('a card being written (`writing`): at its place, said, no button', async () => {
    const feed = await draw(
      team,
      [message(team, 'msg_1', 5, 'Bonjour'), message(team, 'msg_2', 40, 'Merci')],
      [note(team, 'apr_1', 10, 'En écriture.', { state: 'writing' })],
    )
    expect(order(feed, ['Bonjour', 'En écriture', 'Merci'])).toEqual(['Bonjour', 'En écriture', 'Merci'])
    const card = screen.getByTestId('chat-card')
    expect(within(card).getByTestId('card-writing')).toBeTruthy()
    expect(within(card).queryAllByRole('button', { name: /Valider|Refuser/u })).toHaveLength(0)
  })

  it('an empty title: the decision alone, no dangling dash', async () => {
    await draw(team, [message(team, 'msg_1', 5, 'Bonjour')], [
      { ...note(team, 'apr_1', 10, ''), kind: 'propose_context', title: '', memoryProposal: undefined },
    ])
    const line = screen.getByTestId('card-decided-line').textContent
    expect(line).toMatch(/^Validée par duke · .+$/u)
    expect(line).not.toMatch(/—\s*$/u)
    expect(line).not.toContain('—')
  })

  it('a card whose message is not on the page: at its date, as a free card; under its message once it comes, never twice', async () => {
    const feed = await draw(
      team,
      [message(team, 'msg_1', 5, 'Bonjour'), message(team, 'msg_3', 40, 'Merci')],
      [note(team, 'apr_1', 20, 'Hors page.', { messageId: 'msg_2' })],
    )
    expect(order(feed, ['Bonjour', 'Hors page', 'Merci'])).toEqual(['Bonjour', 'Hors page', 'Merci'])
    expect(screen.getAllByText(/Hors page\./u)).toHaveLength(1)
  })

  it('its message on the page: under it alone, not also free', async () => {
    await draw(
      team,
      [message(team, 'msg_1', 5, 'Bonjour'), message(team, 'msg_2', 20, 'La question'), message(team, 'msg_3', 40, 'Merci')],
      [note(team, 'apr_1', 21, 'Hors page.', { messageId: 'msg_2' })],
    )
    expect(screen.getAllByText(/Hors page\./u)).toHaveLength(1)
    expect(screen.queryByTestId('loose-card')).toBeNull()
  })

  it('older than the 200 messages read (no way back yet, ticket of the 13th): decided, not shown, as its message; pending, in sight', async () => {
    const feed = await draw(
      team,
      [message(team, 'msg_5', 50, 'Bonjour'), message(team, 'msg_6', 60, 'Merci')],
      [
        note(team, 'apr_old', 2, 'Ancienne décidée.', { messageId: 'msg_1' }),
        note(team, 'apr_wait', 3, 'Ancienne en attente.', { messageId: 'msg_1', ...pending }),
      ],
    )
    expect(screen.queryByText(/Ancienne décidée/u)).toBeNull()
    expect(order(feed, ['Ancienne en attente', 'Bonjour', 'Merci'])).toEqual(['Ancienne en attente', 'Bonjour', 'Merci'])
  })

  it('its message absent, then read by the next poll: the card goes under it, once', async () => {
    const chat = createMockChat(
      { you, agents: [], channels: [team], messages: [message(team, 'msg_1', 5, 'Bonjour'), message(team, 'msg_3', 40, 'Merci')] },
      () => t0 + 3_600_000,
    )
    // The message comes on a later poll only, never before the first look (a 50 ms poll could win the race).
    let polls = 0
    let shown = false
    const changes = vi.spyOn(chat, 'changes').mockImplementation(async () => {
      polls += 1
      return shown ? { messages: [message(team, 'msg_2', 20, 'La question')], cursor: at(41) } : { messages: [], cursor: at(40) }
    })
    render(
      <ChannelThread
        chat={chat} channel={team} agents={[]} cards={[note(team, 'apr_1', 21, 'Hors page.', { messageId: 'msg_2' })]} canDecide
        onDecide={vi.fn(async () => undefined)} names={{ [duke]: 'duke' }} t={chatFrench} pollMs={50}
      />,
    )
    await screen.findByText('Bonjour', {}, { timeout: 5000 })
    expect(screen.getByTestId('loose-card').textContent).toContain('Hors page.')
    shown = true
    await screen.findByText('La question', {}, { timeout: 5000 })
    expect(polls).toBeGreaterThan(0)
    expect(changes).toHaveBeenCalled()
    expect(screen.queryByTestId('loose-card')).toBeNull()
    expect(screen.getAllByText(/Hors page\./u)).toHaveLength(1)
    const feed = screen.getByTestId('chat-thread')
    expect(order(feed, ['Bonjour', 'La question', 'Merci'])).toEqual(['Bonjour', 'La question', 'Merci'])
    const asked = [...feed.querySelectorAll('.mw-feed-item')].find(item => item.textContent.includes('La question'))
    expect(asked?.textContent).toContain('Hors page.')
  })

  it('a card without a date: at the head, never dropped', async () => {
    const feed = await draw(
      team,
      [message(team, 'msg_1', 5, 'Bonjour'), message(team, 'msg_2', 40, 'Merci')],
      [note(team, 'apr_1', 10, 'Sans date.', { requestedAt: undefined })],
    )
    expect(order(feed, ['Sans date', 'Bonjour', 'Merci'])).toEqual(['Sans date', 'Bonjour', 'Merci'])
  })
})
