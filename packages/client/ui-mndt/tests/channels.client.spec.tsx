// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelAgents, ChannelList, ChannelThread } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { renderBrief } from '../src/client/markdown.tsx'
import { chatEnglish } from '../src/client/chatLocales.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import type { MockChat } from '../src/client/mockChat.ts'
import type { ChatAgent, ChatChannel } from '../src/client/chat.ts'

afterEach(() => { cleanup() })

const AT = '2026-11-12T09:00:00.000Z'
const YOU = 'me@datanalysis.re'

/** @param over - fields to change. @returns one declared agent. */
function agent(over: Partial<ChatAgent> = {}): ChatAgent {
  return {
    id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'scaleway-genapi', model: 'glm-5.3',
    connectors: [], eurPerMonth: 5, eurThisMonth: 0.42, createdBy: YOU, createdAt: AT, ...over,
  }
}

/** @param over - fields to change. @returns one channel. */
function channel(over: Partial<ChatChannel> = {}): ChatChannel {
  return {
    id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [YOU],
    agents: ['agt_1'], connectors: [], createdBy: YOU, createdAt: AT, ...over,
  }
}

/** @returns a double with two agents, one of them in the channel. */
function double(agents: ChatAgent[] = [agent(), agent({ id: 'agt_2', handle: 'analyste', name: 'Analyste' })]): MockChat {
  return createMockChat({ you: YOU, agents, channels: [channel()] }, () => Date.parse(AT))
}

/** @param chat - the double. @param cards - the cards to show. @returns what to render. */
function thread(chat: MockChat, cards: ThreadCard[] = [], onDecide = vi.fn(() => Promise.resolve(undefined))) {
  return (
    <ChannelThread
      chat={chat}
      channel={channel()}
      agents={[agent(), agent({ id: 'agt_2', handle: 'analyste', name: 'Analyste' })]}
      cards={cards}
      canDecide
      onDecide={onDecide}
      t={chatEnglish}
      pollMs={20}
    />
  )
}

describe('the channel list', () => {
  it('the solo lane reads « My lane »; a channel is created from its title alone, a refusal said as served', async () => {
    const onCreate = vi.fn()
      .mockResolvedValueOnce('name taken')
      .mockResolvedValueOnce(undefined)
    render(
      <ChannelList
        channels={[channel({ id: 'chn_0', kind: 'solo', name: 'me', title: 'me' }), channel()]}
        selected="chn_1"
        onSelect={() => undefined}
        onCreate={onCreate}
        t={chatEnglish}
      />,
    )
    const list = screen.getByTestId('chat-channels')
    expect(within(list).getByText('My lane')).toBeTruthy()
    expect(within(list).getByText('Compta')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New channel' }))
    fireEvent.change(screen.getByLabelText('Channel name'), { target: { value: 'Compta Orange' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'name taken')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => { expect(screen.queryByLabelText('Channel name')).toBeNull() })
    expect(onCreate).toHaveBeenCalledWith('Compta Orange')
  })
})

describe('the thread', () => {
  it('offers only this channel\'s agents after @, sends, then shows the turn moving to its answer and cost', async () => {
    const chat = double()
    render(thread(chat))
    await screen.findByTestId('chat-empty')
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '@a', selectionStart: 2 } })
    const offered = within(screen.getByTestId('chat-mentions')).getAllByRole('option').map(o => o.textContent)
    expect(offered).toEqual(['@assistant Assistant'])
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(box.value).toBe('@assistant ') })
    fireEvent.change(box, { target: { value: '@assistant que dit la facture ?', selectionStart: 31 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(1) })
    expect(screen.getByRole('status').textContent).toBe('The agent\'s turn is queued.')
    act(() => { chat.tick() })
    act(() => { chat.tick() })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(2) })
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByTestId('chat-turn-cost').textContent).toMatch(/^@assistant · /u)
    // The team's look counts in the page's language, French when the page names none.
    expect(screen.getByTestId('chat-turn-cost').getAttribute('title')).toMatch(/1\D?500 tokens/u)
    expect(box.value).toBe('')
  })

  it('the advanced page follows each turn to its trace; the team page shows none', async () => {
    const answered = async (trace?: { readonly open?: (id: string) => void }): Promise<HTMLElement> => {
      cleanup()
      const chat = double()
      render((
        <ChannelThread
          chat={chat} channel={channel()} agents={[agent()]} cards={[]} canDecide
          onDecide={() => Promise.resolve(undefined)} trace={trace} t={chatEnglish} pollMs={20}
        />
      ))
      await screen.findByTestId('chat-empty')
      const box = screen.getByRole('textbox')
      fireEvent.change(box, { target: { value: '@assistant bonjour', selectionStart: 18 } })
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(1) })
      act(() => { chat.tick() })
      act(() => { chat.tick() })
      return screen.findByTestId('chat-turn-cost')
    }
    await answered()
    expect(screen.queryByTestId('turn-trace')).toBeNull()
    await answered({})
    expect(screen.getByTestId('turn-trace').textContent).toMatch(/^trace ses_/u)
    const open = vi.fn()
    await answered({ open })
    fireEvent.click(screen.getByRole('button', { name: 'Trace' }))
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/^ses_/u))
  })

  it('past the monthly ceiling the turn is refused and a system line says so', async () => {
    const chat = double([agent({ eurThisMonth: 5 })])
    render(thread(chat))
    await screen.findByTestId('chat-empty')
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '@assistant encore', selectionStart: 17 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(1) })
    act(() => { chat.tick() })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(2) })
    expect(screen.getByTestId('chat-turn').textContent).toBe('The agent\'s turn was refused : Plafond mensuel atteint')
    expect(screen.getByTestId('chat-turn-reason').textContent).toBe('Plafond mensuel atteint')
    // The core's reply is a system message without an event: found by its author, it shows no text of
    // its own (C, 11/12); the refusal is said once, by the turn's line above.
    const system = screen.getAllByTestId('chat-message').find(m => m.dataset['author'] === 'system')!
    expect(system).toBeTruthy()
    expect(system.textContent).not.toContain('Plafond mensuel atteint pour @assistant')
  })

  it('a card asked during a turn sits under its message, decided only by its button', async () => {
    const chat = double()
    const sent = await chat.post('chn_1', '@assistant prépare le brouillon')
    const onDecide = vi.fn(() => Promise.resolve(undefined))
    render(thread(chat, [
      { id: 'apr_1', kind: 'tool', title: 'Créer un brouillon de mail', requestedBy: 'assistant', requestedAt: AT, channelId: 'chn_1', messageId: sent.id },
      { id: 'apr_2', kind: 'tool', title: 'Ailleurs', requestedBy: 'assistant', requestedAt: AT, channelId: 'chn_9', messageId: sent.id },
    ], onDecide))
    const card = await screen.findByTestId('chat-card')
    expect(screen.getAllByTestId('chat-card')).toHaveLength(1)
    expect(card.textContent).toContain('Créer un brouillon de mail')
    fireEvent.change(within(card).getByLabelText('Comment (required to refuse)'), { target: { value: 'pas maintenant' } })
    fireEvent.click(within(card).getByRole('button', { name: 'Refuse' }))
    await waitFor(() => { expect(onDecide).toHaveBeenCalledWith('apr_1', 'rejected', 'pas maintenant') })
  })

  it('a refusal cannot be confirmed without its reason', async () => {
    const chat = double()
    const sent = await chat.post('chn_1', '@assistant prépare le brouillon')
    const onDecide = vi.fn(() => Promise.resolve(undefined))
    render(thread(chat, [
      { id: 'apr_1', kind: 'tool', title: 'Créer un brouillon de mail', requestedBy: 'assistant', requestedAt: AT, channelId: 'chn_1', messageId: sent.id },
    ], onDecide))
    const card = await screen.findByTestId('chat-card')
    fireEvent.click(within(card).getByRole('button', { name: 'Refuse' }))
    expect(within(card).getByRole('alert').textContent).toBe('Give a reason for the refusal.')
    fireEvent.change(within(card).getByLabelText('Comment (required to refuse)'), { target: { value: '   ' } })
    fireEvent.click(within(card).getByRole('button', { name: 'Refuse' }))
    expect(onDecide).not.toHaveBeenCalled()
  })

  it('a decided card stays under its message with who and when, and offers no button', async () => {
    const chat = double()
    const sent = await chat.post('chn_1', '@assistant deux brouillons')
    const decidedAt = '2026-11-13T08:40:00.000Z'
    render(thread(chat, [
      {
        id: 'apr_1', kind: 'tool', title: 'Premier brouillon', requestedBy: 'assistant', requestedAt: AT, channelId: 'chn_1', messageId: sent.id,
        state: 'approved', decidedBy: 'stephane@datanalysis.re', decidedAt,
      },
      {
        id: 'apr_2', kind: 'tool', title: 'Second brouillon', requestedBy: 'assistant', requestedAt: AT, channelId: 'chn_1', messageId: sent.id,
        state: 'rejected', decidedBy: 'stephane@datanalysis.re', decidedAt, reason: 'pas avant la revue',
      },
    ]))
    // Decided, each folds into one line in the thread (α); opened, the whole card says who and when.
    await waitFor(() => { expect(screen.getAllByTestId('card-decided-line')).toHaveLength(2) })
    for (const line of screen.getAllByTestId('card-decided-line')) fireEvent.click(line)
    await waitFor(() => { expect(screen.getAllByTestId('chat-card')).toHaveLength(2) })
    const [approved, refused] = screen.getAllByTestId('chat-card')
    expect(within(approved!).getByTestId('chat-card-decision').textContent).toMatch(/^Approved by stephane · /u)
    expect(within(refused!).getByTestId('chat-card-decision').textContent).toMatch(/^Declined by stephane · /u)
    expect(refused!.textContent).toContain('pas avant la revue')
    expect(within(approved!).queryAllByRole('button')).toHaveLength(0)
    expect(within(refused!).queryAllByRole('button')).toHaveLength(0)
  })

  it('cards that cannot be read are said so in the thread', async () => {
    const chat = double()
    render(
      <ChannelThread
        chat={chat}
        channel={channel()}
        agents={[agent()]}
        cards={[]}
        cardsError="the Host refused the call (500)"
        canDecide
        onDecide={() => Promise.resolve(undefined)}
        t={chatEnglish}
        pollMs={20}
      />,
    )
    expect((await screen.findByRole('alert')).textContent).toBe('The cards could not be read: the Host refused the call (500)')
  })

  it('a thread that cannot be read says why, never shows as empty', async () => {
    const chat = double()
    chat.messages = () => Promise.reject(new Error('channel_not_found'))
    render(thread(chat))
    // Fixed words, never the core's sentence (C on #211).
    const said = (await screen.findByRole('alert')).textContent
    expect(said).toContain('The workspace refused this action.')
    expect(said).not.toContain('channel_not_found')
    expect(screen.queryByTestId('chat-empty')).toBeNull()
  })

  it('a turn that ends is told once, so the cards and the spending it asked for are read at once', async () => {
    const chat = double()
    const onSettled = vi.fn()
    render(
      <ChannelThread
        chat={chat}
        channel={channel()}
        agents={[agent()]}
        cards={[]}
        canDecide
        onDecide={() => Promise.resolve(undefined)}
        onSettled={onSettled}
        t={chatEnglish}
        pollMs={20}
      />,
    )
    await screen.findByTestId('chat-empty')
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '@assistant bonjour', selectionStart: 18 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(1) })
    act(() => { chat.tick() })
    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('The agent is answering…') })
    expect(onSettled).not.toHaveBeenCalled()
    act(() => { chat.tick() })
    await waitFor(() => { expect(onSettled).toHaveBeenCalledTimes(1) })
    // Read again and again through the inclusive cursor, the ended turn is not told twice.
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('a channel without agents says that no one answers a mention', async () => {
    const chat = createMockChat({ you: YOU, agents: [], channels: [channel({ agents: [] })] }, () => Date.parse(AT))
    render(
      <ChannelThread
        chat={chat}
        channel={channel({ agents: [] })}
        agents={[]}
        cards={[]}
        canDecide={false}
        onDecide={() => Promise.resolve(undefined)}
        t={chatEnglish}
        pollMs={20}
      />,
    )
    expect((await screen.findByTestId('channel-welcome')).textContent).toBe(chatEnglish('channelWelcomeNoAgent'))
  })
})

describe('deleting one\'s own message (R-16)', () => {
  it('only the author is offered it; after the confirmation the text goes and the pending turn stops', async () => {
    const chat = double()
    render(
      <ChannelThread
        chat={chat}
        channel={channel()}
        agents={[agent(), agent({ id: 'agt_2', handle: 'analyste', name: 'Analyste' })]}
        cards={[]}
        canDecide
        onDecide={() => Promise.resolve(undefined)}
        you={YOU}
        t={chatEnglish}
        pollMs={20}
      />,
    )
    await screen.findByTestId('chat-empty')
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '@assistant résume', selectionStart: 17 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(1) })
    act(() => { chat.tick() })
    act(() => { chat.tick() })
    // The agent's answer is not the reader's: it offers nothing.
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(2) })
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(1)
    fireEvent.change(box, { target: { value: '@assistant une autre', selectionStart: 20 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(3) })
    const mine = screen.getAllByTestId('chat-message')[2]!
    fireEvent.click(within(mine).getByRole('button', { name: 'Delete' }))
    // Nothing goes before the confirmation; cancelling keeps the message.
    fireEvent.click(within(mine).getByRole('button', { name: 'Cancel' }))
    expect(within(mine).getByText('@assistant une autre')).toBeTruthy()
    fireEvent.click(within(mine).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(mine).getByRole('button', { name: 'Confirm the deletion' }))
    await waitFor(() => { expect(within(mine).getByText('This message was removed.')).toBeTruthy() })
    expect(within(mine).queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('a refused deletion is said as served and the message stays', async () => {
    const chat = double()
    chat.remove = () => Promise.reject(new Error('not_the_author'))
    render(
      <ChannelThread
        chat={chat}
        channel={channel()}
        agents={[agent()]}
        cards={[]}
        canDecide
        onDecide={() => Promise.resolve(undefined)}
        you={YOU}
        t={chatEnglish}
        pollMs={20}
      />,
    )
    await screen.findByTestId('chat-empty')
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'bonjour', selectionStart: 7 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    const mine = await screen.findByTestId('chat-message')
    fireEvent.click(within(mine).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(mine).getByRole('button', { name: 'Confirm the deletion' }))
    expect((await within(mine).findByRole('alert')).textContent).toBe('The workspace refused this action.')
    expect(within(mine).getByText('bonjour')).toBeTruthy()
  })
})

describe('the thread follows the newest message', () => {
  /** @param box - the feed. @param height - its content height. */
  function sized(box: HTMLElement, height: number): void {
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => height })
    Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 100 })
  }

  it('at the bottom it follows; scrolled up to read, it stays where the reader is', async () => {
    const chat = double()
    render(thread(chat))
    await screen.findByTestId('chat-empty')
    const feed = screen.getByTestId('chat-thread')
    sized(feed, 600)
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '@assistant bonjour', selectionStart: 18 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(feed.scrollTop).toBe(600) })
    // The reader scrolls up: a new answer does not pull them down.
    feed.scrollTop = 50
    fireEvent.scroll(feed)
    sized(feed, 900)
    act(() => { chat.tick() })
    act(() => { chat.tick() })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(2) })
    expect(feed.scrollTop).toBe(50)
  })
})

describe('an agent\'s answer is read, not shown as raw Markdown', () => {
  it('bold, a table and a list become elements, and nothing in the text becomes HTML', () => {
    const answer = 'Voici **#compta** :\n\n| Facture | Montant |\n|---|---:|\n| FA2610-031 | 1 640,00 € |\n\n- relancer Sodiac\n- <img src=x onerror=alert(1)>'
    const { container } = render(<div>{renderBrief(answer)}</div>)
    expect(container.querySelector('strong')!.textContent).toBe('#compta')
    expect([...container.querySelectorAll('th')].map(th => th.textContent)).toEqual(['Facture', 'Montant'])
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(container.querySelectorAll('li')).toHaveLength(2)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).not.toContain('**')
    expect(container.textContent).not.toContain('|---')
  })

  it('in the thread, an agent\'s message goes through it and a person\'s keeps its own lines', async () => {
    const chat = double()
    render(thread(chat))
    await screen.findByTestId('chat-empty')
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '@assistant ligne une', selectionStart: 20 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(1) })
    act(() => { chat.tick() })
    act(() => { chat.tick() })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(2) })
    const [human, agentMessage] = screen.getAllByTestId('chat-message')
    expect(within(agentMessage!).getByTestId('chat-markdown')).toBeTruthy()
    expect(within(human!).queryByTestId('chat-markdown')).toBeNull()
  })
})

describe('the cause of a turn, said in the page\'s words first', () => {
  it('without the core\'s category, no raw cause is shown, whatever the status (C on #211)', async () => {
    const chat = double()
    const failed = await chat.post('chn_1', '@assistant un tour qui échoue')
    const refused = await chat.post('chn_1', '@assistant un tour refusé')
    const turn = (status: 'failed' | 'refused', reason: string) => [{ id: `trn_${status}`, agentId: 'agt_1', status, reason }]
    chat.messages = () => Promise.resolve({
      messages: [
        { ...failed, turns: turn('failed', 'llm-pi-ai: no credential for provider route') },
        { ...refused, turns: turn('refused', 'Plafond mensuel atteint pour @assistant') },
      ],
      cursor: AT,
    })
    chat.changes = () => Promise.resolve({ messages: [], cursor: AT })
    render(thread(chat))
    await waitFor(() => { expect(screen.getAllByTestId('chat-turn-reason')).toHaveLength(1) })
    const [first] = screen.getAllByTestId('chat-turn-reason')
    // An older turn without the core's category: never the provider's raw text, « unexpected ending ».
    expect(first!.textContent).toBe('unexpected ending')
    // A refused turn without a category: its status line alone, never the reason as carried.
    const refusedLine = document.querySelector('[data-testid="chat-turn"][data-status="refused"]')
    expect(refusedLine?.textContent).toBe('The agent\'s turn was refused')
    expect(document.body.textContent).not.toContain('Plafond mensuel atteint')
  })

  it('every ending passes the one rule: a category without a sentence says its word, in any status', async () => {
    const chat = double()
    const a = await chat.post('chn_1', '@assistant un')
    const b = await chat.post('chn_1', '@assistant deux')
    chat.messages = () => Promise.resolve({
      messages: [
        { ...a, turns: [{ id: 'trn_a', agentId: 'agt_1', status: 'cancelled', reasonKind: 'restart', reason: '' }] },
        { ...b, turns: [{ id: 'trn_b', agentId: 'agt_1', status: 'failed', reasonKind: 'cut' }] },
      ],
      cursor: AT,
    })
    chat.changes = () => Promise.resolve({ messages: [], cursor: AT })
    render(thread(chat))
    await waitFor(() => { expect(screen.getAllByTestId('chat-turn-reason')).toHaveLength(2) })
    const [restart, cut] = screen.getAllByTestId('chat-turn-reason')
    expect(restart!.textContent).toBe('interrupted by a restart')
    expect(cut!.textContent).toBe('answer cut off: length limit reached')
  })
})

describe('times and numbers follow the page language, not the browser', () => {
  it('a French page reads a 24-hour time and spaced thousands, even in an English browser', async () => {
    document.documentElement.lang = 'fr'
    try {
      const chat = double()
      const sent = await chat.post('chn_1', '@assistant prépare le brouillon')
      const decidedAt = '2026-11-13T17:50:00.000Z'
      render(thread(chat, [{
        id: 'apr_1', kind: 'tool', title: 'Brouillon', requestedBy: 'assistant', requestedAt: AT, channelId: 'chn_1', messageId: sent.id,
        state: 'approved', decidedBy: 'stephane@datanalysis.re', decidedAt,
      }]))
      fireEvent.click(await screen.findByTestId('card-decided-line'))
      const decision = await screen.findByTestId('chat-card-decision')
      const french = new Date(decidedAt).toLocaleTimeString('fr', { hour: '2-digit', minute: '2-digit' })
      expect(decision.textContent).toContain(french)
      expect(decision.textContent).not.toMatch(/AM|PM/u)
      act(() => { chat.tick() })
      act(() => { chat.tick() })
      const cost = (await screen.findByTestId('chat-turn-cost')).getAttribute('title') ?? ''
      expect(cost).toContain((1500).toLocaleString('fr'))
      expect(cost).not.toContain('1,500')
    } finally {
      document.documentElement.lang = ''
    }
  })
})

describe('the channel agents', () => {
  it('model and this month\'s spending against the ceiling', () => {
    render(<ChannelAgents channel={channel()} agents={[agent(), agent({ id: 'agt_2', handle: 'analyste' })]} t={chatEnglish} />)
    const rows = screen.getAllByTestId('chat-agent')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.textContent).toContain('scaleway-genapi · glm-5.3')
    expect(screen.getByTestId('chat-agent-month').textContent).toMatch(/this month, of /u)
  })
})

describe('adding an agent to a channel, as a colleague', () => {
  it('offers the declared agents not yet here nor retired; a refusal is said as served', async () => {
    const onAdd = vi.fn()
      .mockResolvedValueOnce('me@datanalysis.re is viewer and does not hold workflows.write')
      .mockResolvedValueOnce(undefined)
    render(
      <ChannelAgents
        channel={channel()}
        agents={[agent(), agent({ id: 'agt_2', handle: 'analyste', name: 'Analyste' }), agent({ id: 'agt_3', handle: 'ancien', name: 'Ancien', retiredAt: AT })]}
        onAdd={onAdd}
        t={chatEnglish}
      />,
    )
    const pick = screen.getByLabelText('Add an agent to this channel')
    expect(within(pick).getAllByRole('option').map(o => o.textContent)).toEqual(['Choose an agent', '@analyste · Analyste'])
    fireEvent.change(pick, { target: { value: 'agt_2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((await screen.findByRole('alert')).textContent).toContain('does not hold workflows.write')
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull() })
    expect(onAdd).toHaveBeenLastCalledWith('agt_2')
  })
})
