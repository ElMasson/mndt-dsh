// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import { TeamAgentSheet } from '../src/client/TeamAgentSheet.tsx'
import { TeamContext } from '../src/client/TeamContext.tsx'
import { WebMessage } from '../src/client/TeamFeed.tsx'
import { routeDown } from '../src/client/agentRoute.ts'
import type { ChatAgent, ChatChannel, ChatMessage } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-11-30T08:00:00.000Z'
const mark = { since: at, until: '2026-11-30T08:10:00.000Z' }
const agent: ChatAgent = {
  id: 'agt_1', handle: 'qwen', name: 'Qwen', provider: 'p', model: 'm', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at,
}
const channel: ChatChannel = {
  id: 'chn_1', name: 'x', title: 'x', kind: 'team', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at,
}
const message = (over: Partial<ChatMessage>): ChatMessage => ({
  id: 'msg_1', channelId: 'chn_1', author: { kind: 'human', email: you }, text: '@qwen ?', mentions: [], createdAt: at, updatedAt: at, ...over,
})
const notes = (over: Partial<ChatMessage>): readonly (string | null)[] => {
  cleanup()
  render(<WebMessage message={message(over)} header agents={new Map()} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} />)
  return screen.queryAllByTestId('mention-ignored').map(n => n.textContent)
}

describe('a mention that got no turn (#171)', () => {
  it('each is said with its reason', () => {
    expect(notes({ mentionsIgnored: [{ handle: 'qwen', reason: 'not-in-channel' }, { handle: 'veille', reason: 'retired' }] })).toEqual([
      '@qwen n\'est pas dans ce canal : aucun tour n\'est parti.', '@veille est retiré : aucun tour n\'est parti.',
    ])
  })
  it('none, an unknown reason, an odd handle or another shape: nothing', () => {
    expect(notes({})).toEqual([])
    const odd = [{ handle: 'qwen', reason: 'constructor' }, { handle: '<b>x</b>', reason: 'retired' }, { reason: 'retired' }, null, 'x']
    expect(notes({ mentionsIgnored: odd })).toEqual([])
    expect(notes({ mentionsIgnored: 'qwen' })).toEqual([])
  })
  it('a removed message says nothing', () => {
    expect(notes({ deletedAt: at, text: '', mentionsIgnored: [{ handle: 'qwen', reason: 'retired' }] })).toEqual([])
  })
})

describe('an agent whose model route is unreachable', () => {
  it('the mark is shown as served; another shape claims nothing', () => {
    expect(routeDown({ routeUnreachable: mark })).toBe(true)
    for (const odd of [undefined, null, true, 'x', {}, { until: 5 }, { until: 'soon' }]) expect(routeDown({ routeUnreachable: odd })).toBe(false)
  })

  it('in the channel panel, the agent sheet and the @ choices; not when it answers', async () => {
    for (const down of [true, false]) {
      cleanup()
      const a: ChatAgent = down ? { ...agent, routeUnreachable: mark } : agent
      render(<TeamContext channel={channel} agents={[a]} t={chatFrench} onMemory={vi.fn()} />)
      expect(screen.queryAllByTestId('agent-route-down')).toHaveLength(down ? 1 : 0)
      cleanup()
      render(<TeamAgentSheet agent={a} channels={[channel]} onClose={vi.fn()} t={chatFrench} />)
      expect(screen.queryAllByTestId('agent-route-down')).toHaveLength(down ? 1 : 0)
      cleanup()
      const chat = createMockChat({ you, agents: [a], channels: [channel] }, () => Date.parse(at))
      render(<ChannelThread chat={chat} channel={channel} agents={[a]} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} look="mndt-web" />)
      fireEvent.change(await screen.findByRole('textbox'), { target: { value: '@q', selectionStart: 2 } })
      const option = within(await screen.findByTestId('chat-mentions')).getByRole('option')
      expect(option.textContent?.includes('route du modèle injoignable')).toBe(down)
    }
  })
})
