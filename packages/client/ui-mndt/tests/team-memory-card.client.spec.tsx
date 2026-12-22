// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatAgent, ChatChannel, ChatMessage } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { memoryProposalOf, memoryScopeProposalOf } from '../src/client/memory.tsx'
import { createMockChat } from '../src/client/mockChat.ts'
import { WebCard } from '../src/client/TeamFeed.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-11-30T08:00:00.000Z'
const channel: ChatChannel = {
  id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at,
}
const agent: ChatAgent = {
  id: 'agt_1', handle: 'analyste', name: 'Analyste', provider: 'p', model: 'm', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at,
}
const company = {
  kind: 'fact', text: 'Orange paie à 60 jours. <b>x</b>', scope: { kind: 'company', id: 'space' },
  audience: { minRole: 'operator', domains: ['finance'] }, source: { kind: 'message', at },
}
const cardOf = (memoryProposal: unknown, over: Record<string, unknown> = {}): ThreadCard => ({
  id: 'apr_1', kind: 'propose_memory', title: 'TITRE DU MODELE', requestedBy: you, requestedAt: at, state: 'pending', memoryProposal, ...over,
}) as unknown as ThreadCard
const draw = (card: ThreadCard, isOwner?: boolean): ReturnType<typeof vi.fn> => {
  cleanup()
  const onDecide = vi.fn(async () => undefined)
  render((
    <WebCard
      you={undefined}
      card={card} canDecide onDecide={onDecide} names={{ [you]: 'Stéphane' }} channel={channel}
      agents={new Map([[agent.id, agent]])} isOwner={isOwner} t={chatFrench}
    />
  ))
  return onDecide
}
const validate = (): HTMLButtonElement | null => screen.queryByRole('button', { name: 'Valider' })

describe('a fact an agent proposes to remember', () => {
  it('the whole proposal under a fixed heading, plain text, validated in one click', async () => {
    const onDecide = draw(cardOf(company))
    const card = screen.getByTestId('chat-card')
    expect(card.textContent).toContain('Un agent propose de retenir un fait')
    expect(card.textContent).not.toContain('TITRE DU MODELE')
    expect(card.querySelector('b b, .mw-memory-text b')).toBeNull()
    const sheet = screen.getByTestId('memory-proposal').textContent ?? ''
    for (const said of ['Orange paie à 60 jours. <b>x</b>', 'Sorte : Fait', 'Portée : Entreprise', 'lisible par : operator et plus · finance', 'd\'après un message']) {
      expect(sheet).toContain(said)
    }
    const button = validate()
    if (button !== null) fireEvent.click(button)
    await waitFor(() => { expect(onDecide).toHaveBeenCalledWith('apr_1', 'approved', undefined, { showsProposal: true }) })
  })

  it('each scope in words; a place the reader does not read, without its name', () => {
    const where = (scope: Record<string, string>): string => {
      draw(cardOf({ kind: 'decision', text: 'x', scope }))
      return screen.getByTestId('memory-proposal').textContent ?? ''
    }
    expect(where({ kind: 'person', id: you })).toContain('Portée : Stéphane')
    expect(where({ kind: 'group', id: 'chn_1' })).toContain('Portée : # Compta')
    expect(where({ kind: 'agent', id: 'agt_1' })).toContain('Portée : @analyste')
    expect(where({ kind: 'group', id: 'chn_secret' })).toContain('Portée : Un lieu que vous ne lisez pas')
    expect(where({ kind: 'agent', id: 'agt_x' })).toContain('Portée : Un lieu que vous ne lisez pas')
  })

  it('not allowed by the core: greyed, with the reason; a reason it does not know blocks too', () => {
    // The domains' names, to the owner alone (C on #196): anyone else reads « a domain you do not hold ».
    draw(cardOf(company, { canApprove: false, refusedBecause: 'domain-missing' }))
    expect(validate()?.disabled).toBe(true)
    expect(screen.getByTestId('memory-refused').textContent).toBe('Cette note demande un domaine que vous ne détenez pas.')
    expect(screen.getByTestId('chat-card').textContent).not.toContain('finance')
    expect(screen.getByTestId('memory-proposal').textContent).toContain('lisible par : operator et plus · un domaine que vous ne détenez pas')
    draw(cardOf(company, { canApprove: false, refusedBecause: 'domain-missing' }), true)
    expect(screen.getByTestId('memory-refused').textContent).toBe('Vous n\'avez pas tous les domaines de son audience (finance).')
    expect(screen.getByTestId('memory-proposal').textContent).toContain('finance')
    for (const over of [{ refusedBecause: 'later' }, { refusedBecause: null }, { canApprove: false }, { canApprove: 'yes' }]) {
      draw(cardOf(company, over))
      expect(validate()?.disabled).toBe(true)
      expect(screen.getByTestId('memory-refused').textContent).toBe('Vous ne pouvez pas valider cette proposition.')
    }
    draw(cardOf(company, { canApprove: true }))
    expect(validate()?.disabled).toBe(false)
  })

  it('a proposal it cannot read whole can only be refused, with a reason', async () => {
    const { audience: _none, ...noAudience } = company
    for (const bad of [
      undefined, {}, noAudience, { ...company, kind: 'rumour' }, { ...company, text: ' ' }, { ...company, text: 'x'.repeat(4001) },
      { ...company, scope: { kind: 'everyone', id: 'x' } }, { ...company, audience: { minRole: 'king', domains: [] } },
      { ...company, scope: { kind: 'group', id: 'chn_1' } }, { ...company, source: { kind: 'rumour' } },
      { ...company, source: 'x' }, { ...company, source: { kind: 'mail', at: 'hier' } },
    ]) {
      expect(memoryProposalOf(cardOf(bad))).toBeUndefined()
    }
    const onDecide = draw(cardOf(noAudience))
    expect(screen.getByTestId('memory-unreadable')).toBeTruthy()
    expect(validate()).toBeNull()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'illisible' } })
    fireEvent.click(screen.getByRole('button', { name: 'Refuser' }))
    await waitFor(() => { expect(onDecide).toHaveBeenCalledWith('apr_1', 'rejected', 'illisible') })
  })
})

describe('the core\'s reasons, each in a fixed sentence', () => {
  it('a known code says why; never the core\'s own words', () => {
    const said: Record<string, string> = {
      'person-only': 'Une note personnelle se valide par la personne elle-même.',
      'member-only': 'Une note de canal se valide par un membre de ce canal.',
      'owner-or-admin': 'La mémoire d\'un agent ou une note d\'entreprise se valide par un owner ou un admin.',
      'role-too-low': 'L\'audience demandée est au-dessus de votre rôle.',
      'author-only': 'Le déplacement d\'une note se valide par son auteur seul.',
      'note-gone': 'La note à déplacer n\'existe plus, ou vous ne pouvez pas la lire.',
      'memory-unavailable': 'La mémoire ne répond pas pour l\'instant : réessayez dans un moment.',
      'toString': 'Vous ne pouvez pas valider cette proposition.',
    }
    for (const [code, sentence] of Object.entries(said)) {
      draw(cardOf(company, { canApprove: false, refusedBecause: code, error: 'texte du cœur' }))
      expect(validate()?.disabled).toBe(true)
      expect(screen.getByTestId('memory-refused').textContent).toBe(sentence)
    }
    // A domain missing, the audience's domains unknown: the bare sentence.
    draw(cardOf({ kind: 'fact', text: 'x', scope: { kind: 'person', id: you } }, { canApprove: false, refusedBecause: 'domain-missing' }))
    expect(screen.getByTestId('memory-refused').textContent).toBe('Cette note demande un domaine que vous ne détenez pas.')
  })
})

describe('a note an agent proposes to move', () => {
  const moveOf = (memoryScopeProposal: unknown, over: Record<string, unknown> = {}): ThreadCard => ({
    id: 'apr_2', kind: 'propose_memory_scope', title: 'Déplacer une note', requestedBy: you, requestedAt: at, state: 'pending',
    memoryScopeProposal, ...over,
  }) as unknown as ThreadCard
  const toCompany = { noteId: 'mem_1', scope: { kind: 'company', id: 'space' }, audience: { minRole: 'viewer', domains: [] } }

  it('where it goes, under a fixed heading, validated in one click as read', async () => {
    const onDecide = draw(moveOf(toCompany))
    expect(screen.getByTestId('chat-card').textContent).toContain('Un agent propose de déplacer une note')
    const sheet = screen.getByTestId('memory-scope-proposal').textContent ?? ''
    expect(sheet).toContain('Vers : Entreprise')
    expect(sheet).toContain('lisible par')
    const button = validate()
    if (button !== null) fireEvent.click(button)
    await waitFor(() => { expect(onDecide).toHaveBeenCalledWith('apr_2', 'approved', undefined, { showsProposal: true }) })
  })

  it('only its author validates it; one it cannot read is refused only', () => {
    draw(moveOf(toCompany, { canApprove: false, refusedBecause: 'author-only' }))
    expect(validate()?.disabled).toBe(true)
    expect(screen.getByTestId('memory-refused').textContent).toBe('Le déplacement d\'une note se valide par son auteur seul.')
    for (const bad of [
      undefined, {}, { ...toCompany, noteId: ' ' }, { noteId: 'mem_1', scope: { kind: 'company', id: 'space' } },
      { ...toCompany, scope: { kind: 'group', id: 'chn_1' } }, { ...toCompany, scope: { kind: 'everyone', id: 'x' } },
    ]) {
      expect(memoryScopeProposalOf(moveOf(bad))).toBeUndefined()
    }
    draw(moveOf({ noteId: 'mem_1' }))
    expect(screen.getByTestId('memory-unreadable')).toBeTruthy()
    expect(validate()).toBeNull()
  })
})

describe('a memory card being written (`writing`, #195)', () => {
  it('approved, its note being written: said, and no button', () => {
    draw(cardOf(company, { state: 'writing', canDecide: true, decidedBy: you, decidedAt: at }))
    const card = screen.getByTestId('chat-card')
    expect(card.getAttribute('data-state')).toBe('writing')
    expect(card.textContent).toContain('En cours d\'écriture')
    expect(screen.getByTestId('card-writing').textContent).toBe('Validée : la note s\'écrit dans la mémoire.')
    expect(card.textContent).not.toContain('Refusée')
    expect(within(card).queryAllByRole('button')).toHaveLength(0)
  })

  it('a state this page does not know: said, never a button, never « rejected »', () => {
    for (const odd of ['archived', 7, null]) {
      draw(cardOf(company, { state: odd, canDecide: true }))
      const card = screen.getByTestId('chat-card')
      expect(card.getAttribute('data-state')).toBe('unknown')
      expect(within(card).getByTestId('card-state-unknown').textContent).toBe('Cette carte est dans un état que cette page ne connaît pas : rien à faire ici.')
      expect(card.textContent).toContain('État inconnu')
      expect(card.textContent).not.toContain('Refusée')
      expect(within(card).queryAllByRole('button')).toHaveLength(0)
    }
  })
})

describe('a personal note\'s card born in a team channel', () => {
  const lane: ChatChannel = { ...channel, id: 'lane_1', name: 'lane', title: '', kind: 'solo' }
  const mine = { kind: 'fact', text: 'Je préfère le matin', scope: { kind: 'person', id: you } }
  const personal = cardOf(mine, { channelId: 'lane_1', canDecide: true })
  const thread = async (where: ChatChannel): Promise<void> => {
    cleanup()
    const chat = createMockChat({ you, agents: [], channels: [channel, lane], messages: [] }, () => Date.parse(at))
    render((
      <ChannelThread chat={chat} channel={where} agents={[]} cards={[personal]} canDecide onDecide={vi.fn()} t={chatFrench} />
    ))
    await screen.findByTestId('chat-thread')
  }

  it('shows once, in the person\'s lane; never in the team channel', async () => {
    await thread(lane)
    await waitFor(() => { expect(screen.getAllByTestId('chat-card')).toHaveLength(1) })
    // At its date in the thread (α), never pinned in a block at the bottom.
    expect(within(screen.getByTestId('loose-card')).getByTestId('chat-card')).toBeTruthy()
    await thread(channel)
    expect(screen.queryByTestId('chat-card')).toBeNull()
    expect(screen.queryByTestId('loose-card')).toBeNull()
  })
})

describe('a memory card in the advanced page\'s thread (C on #196): the same card, its few props', () => {
  // The advanced page passes no names, no connectors: the card still shows its sheet and says so.
  const light = async (card: ThreadCard): Promise<ReturnType<typeof vi.fn>> => {
    cleanup()
    const onDecide = vi.fn(async () => undefined)
    const chat = createMockChat({ you, agents: [agent], channels: [channel], messages: [] }, () => Date.parse(at))
    render((
      <ChannelThread
        chat={chat} channel={channel} agents={[agent]} cards={[{ ...card, channelId: channel.id }]}
        canDecide onDecide={onDecide} t={chatFrench}
      />
    ))
    await screen.findByTestId('chat-card')
    return onDecide
  }

  it('the whole sheet, and « Valider » says it shows it: never a 409 on each click', async () => {
    const onDecide = await light(cardOf(company))
    expect(screen.getByTestId('memory-proposal').textContent).toContain('Orange paie à 60 jours.')
    fireEvent.click(screen.getByRole('button', { name: 'Valider' }))
    await waitFor(() => { expect(onDecide).toHaveBeenCalledWith('apr_1', 'approved', undefined, { showsProposal: true }) })
    const move = { noteId: 'mem_1', scope: { kind: 'agent', id: 'agt_1' } }
    const moved = await light({ ...cardOf(undefined), kind: 'propose_memory_scope', memoryScopeProposal: move } as unknown as ThreadCard)
    expect(screen.getByTestId('memory-scope-proposal').textContent).toContain('Vers : @analyste')
    fireEvent.click(screen.getByRole('button', { name: 'Valider' }))
    await waitFor(() => { expect(moved).toHaveBeenCalledWith('apr_1', 'approved', undefined, { showsProposal: true }) })
  })

  it('unreadable: no « Valider »; refused by the core: greyed, with why, the names hidden', async () => {
    await light(cardOf({ kind: 'rumour', text: 'x', scope: { kind: 'person', id: you } }))
    expect(screen.getByTestId('memory-unreadable')).toBeTruthy()
    expect(validate()).toBeNull()
    await light(cardOf(company, { canApprove: false, refusedBecause: 'domain-missing' }))
    expect(validate()?.disabled).toBe(true)
    expect(screen.getByTestId('memory-refused').textContent).toBe('Cette note demande un domaine que vous ne détenez pas.')
    expect(screen.getByTestId('chat-card').textContent).not.toContain('finance')
  })
})

describe('a note to move shows its text, read as the reader may read it (beta, ticket 2)', () => {
  const move = {
    id: 'apr_9', kind: 'propose_memory_scope', title: 'Déplacer une note', requestedBy: you, requestedAt: at, state: 'pending',
    memoryScopeProposal: { noteId: 'mem_7', scope: { kind: 'company', id: 'space' }, audience: { minRole: 'viewer', domains: [] } },
  } as unknown as ThreadCard
  const note = {
    id: 'mem_7', scope: { kind: 'person', id: you }, kind: 'fact', text: 'Sodiac paie à 60 jours.', createdBy: you, createdAt: at,
  }
  const show = (readNotes: () => Promise<unknown>): void => {
    cleanup()
    render((
      <WebCard
        you={undefined} card={move} canDecide onDecide={vi.fn(async () => undefined)} channel={channel}
        agents={new Map([[agent.id, agent]])} readNotes={readNotes} t={chatFrench}
      />
    ))
  }

  it('the note readable: its text, asked once, every scope at once', async () => {
    const readNotes = vi.fn(async () => ({ notes: [note] }))
    show(readNotes)
    expect((await screen.findByTestId('memory-scope-text')).textContent).toBe('Sodiac paie à 60 jours.')
    expect(readNotes).toHaveBeenCalledTimes(1)
  })

  it('not among the notes the reader may read: neither text nor error', async () => {
    const readNotes = vi.fn(async () => ({ notes: [{ ...note, id: 'mem_8' }] }))
    show(readNotes)
    await waitFor(() => { expect(readNotes).toHaveBeenCalledTimes(1) })
    // A stable state before asserting an absence: the read resolved, and its update flushed.
    await act(async () => { await readNotes.mock.results[0]?.value })
    expect(screen.getByTestId('chat-card')).toBeTruthy()
    expect(screen.queryByTestId('memory-scope-text')).toBeNull()
    expect(screen.queryByTestId('memory-scope-unread')).toBeNull()
  })

  it.each([
    ['an answer that is no list', async () => ({ notes: 'illisible' })],
    ['a refusal', async () => { throw new Error('SQLITE_BUSY /srv/memory.db') }],
  ])('%s: a fixed line, never a raw reason', async (_, readNotes) => {
    show(readNotes)
    expect((await screen.findByTestId('memory-scope-unread')).textContent).toBe('Le texte de la note n\'a pas pu être lu.')
    expect(document.body.textContent).not.toContain('SQLITE')
  })

  it('in a channel, under the message that asked it: read through the face too (the WebMessage path)', async () => {
    const asked: ChatMessage = {
      id: 'msg_1', channelId: channel.id, author: { kind: 'human', email: you }, text: 'Déplace-la', mentions: [], createdAt: at, updatedAt: at,
    }
    const chat = createMockChat({ you, agents: [agent], channels: [channel], memory: [note], messages: [asked] }, () => Date.parse(at))
    const memory = vi.spyOn(chat, 'memory' as never)
    cleanup()
    const cards = [{ ...move, channelId: channel.id, messageId: 'msg_1' }]
    render(
      <ChannelThread
        chat={chat} channel={channel} agents={[agent]} cards={cards} canDecide onDecide={vi.fn()} t={chatFrench} pollMs={10_000}
      />,
    )
    expect((await screen.findByTestId('memory-scope-text')).textContent).toBe('Sodiac paie à 60 jours.')
    expect(screen.queryByTestId('loose-card')).toBeNull()
    expect(memory).toHaveBeenCalledWith({})
  })

  it('in a channel, a free card (the looseCard path): read through the face without a scope', async () => {
    const chat = createMockChat({ you, agents: [agent], channels: [channel], memory: [note] }, () => Date.parse(at))
    const memory = vi.spyOn(chat, 'memory' as never)
    cleanup()
    const cards = [{ ...move, channelId: channel.id }]
    render(
      <ChannelThread
        chat={chat} channel={channel} agents={[agent]} cards={cards} canDecide onDecide={vi.fn()} t={chatFrench} pollMs={10_000}
      />,
    )
    expect((await screen.findByTestId('memory-scope-text')).textContent).toBe('Sodiac paie à 60 jours.')
    expect(memory).toHaveBeenCalledWith({})
  })
})
