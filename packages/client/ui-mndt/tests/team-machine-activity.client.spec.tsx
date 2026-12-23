// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'
import { WebMessage } from '../src/client/TeamFeed.tsx'
import type { ChatMessage, ChatTurn } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { actionsOf } from '../src/client/machineActivity.tsx'

afterEach(cleanup)

const actor = 'sophie@datanalysis.re'
const at = '2026-11-30T08:00:00.000Z'
const image = '/channels/chn_1/messages/msg_1/turns/trn_1/capture'
const whole = [
  { at, kind: 'page', url: 'https://impots.gouv.fr/espace?jeton=sk-live-1#x', title: 'Mon espace' },
  { at, kind: 'page', url: 'https://impots.gouv.fr/avis' },
  { at, kind: 'command', command: 'curl -H "Authorization: sk-live-2"' },
  { at, kind: 'click', imageUrl: image },
]
const turnOf = (over: Partial<ChatTurn>): ChatTurn => ({ id: 'trn_1', agentId: 'agt_1', status: 'done', actor, machineActivity: whole, ...over })
const draw = (turn: ChatTurn, you?: string): HTMLElement | null => {
  cleanup()
  const m: ChatMessage = {
    id: 'msg_1', channelId: 'chn_1', author: { kind: 'human', email: actor }, text: '?', mentions: [], createdAt: at, updatedAt: at, turns: [turn],
  }
  render((
    <WebMessage
      message={m} header agents={new Map()} cards={[]} canDecide onDecide={vi.fn()} you={you} names={{ [actor]: 'Sophie' }} t={chatFrench}
    />
  ))
  return screen.queryByTestId('machine-activity')
}

describe('what a turn did on its actor\'s computer (#180)', () => {
  it('the actor unfolds each action, without query, argument nor link, and the last capture', () => {
    const box = draw(turnOf({}), 'Sophie@Datanalysis.re')
    expect(box?.querySelector('summary')?.textContent).toBe('A utilisé l\'ordinateur des agents · 2 pages · 1 commande · 1 geste')
    expect(screen.getAllByTestId('machine-action')).toHaveLength(4)
    expect(box?.textContent).toContain('Mon espace · impots.gouv.fr/espace')
    expect(box?.textContent).toContain('commande · curl')
    expect(box?.innerHTML).not.toContain('sk-live')
    expect(box?.querySelector('a')).toBeNull()
    expect(box?.querySelector('img')?.getAttribute('src')).toBe(`/mndt-api${image}`)
    expect(box?.querySelector('img')?.getAttribute('referrerpolicy')).toBe('no-referrer')
  })

  it('anyone else reads whose computer and how much, nothing to unfold, even if more was served', () => {
    for (const reader of ['owner@datanalysis.re', undefined]) {
      const line = draw(turnOf({}), reader)
      expect(line?.tagName).toBe('P')
      expect(line?.textContent).toBe('A utilisé l\'ordinateur des agents de Sophie · 2 pages · 1 commande · 1 geste')
      expect(line?.innerHTML).not.toMatch(/impots|curl|Mon espace|img/u)
    }
  })

  it('as the core serves others (at and kind only), the same line', () => {
    const served = whole.map(a => ({ at: a.at, kind: a.kind }))
    expect(draw(turnOf({ machineActivity: served }), 'owner@datanalysis.re')?.textContent).toContain('2 pages · 1 commande')
  })

  it('without an actor there is no detail for anyone', () => {
    const { actor: _none, ...turn } = turnOf({})
    expect(draw(turn, actor)?.tagName).toBe('P')
  })

  it('the capture enlarges in one click, and is said gone once no longer kept', () => {
    draw(turnOf({}), actor)
    fireEvent.click(screen.getByRole('button', { name: 'Agrandir la capture', hidden: true }))
    expect(screen.getByRole('button', { name: 'Réduire la capture', hidden: true })).toBeTruthy()
    fireEvent.error(screen.getByAltText('Dernière capture de l\'ordinateur des agents pendant ce tour'))
    expect(screen.getByTestId('capture-gone').textContent).toBe('La capture n\'est plus gardée.')
  })

  it('nothing used, or another shape: no line; an odd action or image address is dropped', () => {
    for (const odd of [undefined, [], 'x', {}, [null, { at: 'x', kind: 'page' }, { at, kind: 'constructor' }]]) {
      expect(draw(turnOf({ machineActivity: odd }), actor)).toBeNull()
    }
    for (const bad of ['https://evil.example/x.png', 'data:image/png;base64,x', '/../channels/a/messages/b/turns/c/capture', `${image}?x=1`]) {
      expect(actionsOf(turnOf({ machineActivity: [{ at, kind: 'click', imageUrl: bad }] }))[0]?.imageUrl).toBeUndefined()
    }
    expect(actionsOf(turnOf({ machineActivity: [{ at, kind: 'page', url: 'javascript:alert(1)' }] }))[0]?.url).toBeUndefined()
    expect(actionsOf(turnOf({ machineActivity: Array.from({ length: 40 }, () => ({ at, kind: 'click' })) }))).toHaveLength(20)
  })

  it('every computer taken is said under the turn', () => {
    draw(turnOf({ machineActivity: undefined, toolRefusals: [{ server: 'machine', reasonKind: 'busy' }] }))
    expect(screen.getByTestId('machines-busy').textContent).toContain('tous occupés')
    draw(turnOf({ toolRefusals: [{ server: 'machine', reasonKind: 'other' }] }))
    expect(screen.queryByTestId('machines-busy')).toBeNull()
  })

  it('the thread knows its reader: the actor unfolds, another member does not', async () => {
    const channel = {
      id: 'chn_1', name: 'x', title: 'x', kind: 'team' as const, members: [actor], agents: [], connectors: [], createdBy: actor, createdAt: at,
    }
    const asking: ChatMessage = {
      id: 'msg_1', channelId: 'chn_1', author: { kind: 'human', email: actor }, text: '?', mentions: [], createdAt: at, updatedAt: at,
      turns: [turnOf({})],
    }
    for (const you of [actor, 'owner@datanalysis.re']) {
      cleanup()
      const chat = createMockChat({ you: actor, agents: [], channels: [channel], messages: [asking] }, () => Date.parse(at))
      render((
        <ChannelThread
          chat={chat} channel={channel} agents={[]} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} you={you}
        />
      ))
      expect((await screen.findByTestId('machine-activity')).tagName).toBe(you === actor ? 'DETAILS' : 'P')
    }
  })

  it('a scheduled run in its destination follows the same rule; a mission run by hand shows none', () => {
    const published = (mission: Record<string, unknown>, you: string): HTMLElement | null => {
      cleanup()
      const m = {
        id: 'msg_1', channelId: 'chn_1', author: { kind: 'system' }, text: 'Fait.', mentions: [], createdAt: at, updatedAt: at,
        mission: { id: 'trn_1', title: 'x', status: 'done', machineActivity: whole, ...mission },
      } as unknown as ChatMessage
      render((
        <WebMessage
          message={m} header agents={new Map()} cards={[]} canDecide onDecide={vi.fn()} you={you} names={{ [actor]: 'Sophie' }} t={chatFrench}
        />
      ))
      return screen.queryByTestId('machine-activity')
    }
    expect(published({ kind: 'scheduled', actor }, actor)?.tagName).toBe('DETAILS')
    expect(published({ kind: 'scheduled', actor }, 'owner@datanalysis.re')?.textContent).toContain('l\'ordinateur des agents de Sophie')
    const unnamed = published({ kind: 'scheduled' }, actor)
    expect(unnamed?.tagName).toBe('P')
    expect(unnamed?.textContent).toContain('l\'ordinateur des agents d\'un membre')
    expect(published({ kind: 'custom', actor }, actor)).toBeNull()
  })

  it('an empty reader or actor never matches', () => {
    expect(draw(turnOf({ actor: ' ' }), '')?.tagName).toBe('P')
  })
})
