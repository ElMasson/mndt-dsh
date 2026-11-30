// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatAgent, ChatChannel } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { memoryProposalOf } from '../src/client/memory.tsx'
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
const draw = (card: ThreadCard): ReturnType<typeof vi.fn> => {
  cleanup()
  const onDecide = vi.fn(async () => undefined)
  render((
    <WebCard
      card={card} canDecide onDecide={onDecide} names={{ [you]: 'Stéphane' }} channel={channel}
      agents={new Map([[agent.id, agent]])} t={chatFrench}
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
    draw(cardOf(company, { canApprove: false, refusedBecause: 'domain-missing' }))
    expect(validate()?.disabled).toBe(true)
    expect(screen.getByTestId('memory-refused').textContent).toBe('Vous n\'avez pas tous les domaines de son audience (finance).')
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
