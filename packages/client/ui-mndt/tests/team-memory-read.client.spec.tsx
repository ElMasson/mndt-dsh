// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import type { ChatMessage, ChatTurn } from '../src/client/chat.ts'
import { chatEnglish, chatFrench } from '../src/client/chatLocales.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { memoryWords } from '../src/client/notice.ts'
import { WebMessage } from '../src/client/TeamFeed.tsx'

afterEach(cleanup)

const at = '2026-12-03T08:00:00.000Z'
const draw = (over: Record<string, unknown>): void => {
  cleanup()
  const m = {
    id: 'msg_1', channelId: 'chn_1', author: { kind: 'human', email: 'a@x.re' }, text: '?', mentions: [], createdAt: at, updatedAt: at, ...over,
  } as unknown as ChatMessage
  render(<WebMessage message={m} header agents={new Map()} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} />)
}
const turn = (over: Record<string, unknown>): ChatTurn => ({ id: 'trn_1', agentId: 'agt_1', status: 'done', ...over }) as unknown as ChatTurn
const fr = (run: Record<string, unknown>): string | undefined => memoryWords(run, chatFrench)?.text

describe('what a turn did with the memory (#191)', () => {
  it('a count read, by scope, in fixed words; never an id nor a text', () => {
    draw({ turns: [turn({ memoryRead: { count: 3, byScope: { company: 1, group: 2 } } })] })
    expect(screen.getByTestId('memory-read').textContent).toBe('A lu 3 notes de la mémoire : 2 du canal, 1 de l\'entreprise.')
    expect(fr({ memoryRead: { count: 1, byScope: { person: 1 } } })).toBe('A lu 1 note de la mémoire : 1 personnelle.')
    expect(memoryWords({ memoryRead: { count: 2, byScope: { agent: 2 } } }, chatEnglish)?.text).toBe('Read 2 memory notes: 2 of the agent.')
  })

  it('a breakdown that does not add up, or unreadable, gives the count alone', () => {
    expect(fr({ memoryRead: { count: 3, byScope: { company: 1 } } })).toBe('A lu 3 notes de la mémoire.')
    expect(fr({ memoryRead: { count: 2, byScope: { company: 'deux', toString: 2 } } })).toBe('A lu 2 notes de la mémoire.')
    expect(fr({ memoryRead: { count: 2 } })).toBe('A lu 2 notes de la mémoire.')
  })

  it('the memory unread is an outage, never « nothing read »; both served, the outage wins', () => {
    draw({ turns: [turn({ memoryUnavailable: true })] })
    expect(screen.getByTestId('memory-unavailable-turn').textContent).toBe('Mémoire indisponible pour cette réponse : l\'agent a répondu sans elle.')
    expect(screen.queryByTestId('memory-read')).toBeNull()
    expect(fr({ memoryUnavailable: true, memoryRead: { count: 2, byScope: {} } })).toContain('Mémoire indisponible')
  })

  it('nothing said with no base, no note fitting, or a shape it cannot read', () => {
    for (const odd of [{}, { memoryRead: { count: 0, byScope: {} } }, { memoryRead: { count: -1 } }, { memoryRead: { count: 1.5 } },
      { memoryRead: 'trois' }, { memoryRead: null }, { memoryUnavailable: 'true' }, { memoryRead: { count: '3' } }]) {
      draw({ turns: [turn(odd)] })
      expect(screen.queryByTestId('memory-read')).toBeNull()
      expect(screen.queryByTestId('memory-unavailable-turn')).toBeNull()
    }
  })

  it('a scheduled run says it; a mission run by hand does not', () => {
    const run = (mission: Record<string, unknown>): void => {
      draw({ author: { kind: 'system' }, text: 'Fait.', mission: { id: 'm', title: 'x', status: 'done', ...mission } })
    }
    run({ kind: 'scheduled', memoryRead: { count: 2, byScope: { company: 2 } } })
    expect(screen.getByTestId('memory-read').textContent).toBe('A lu 2 notes de la mémoire : 2 de l\'entreprise.')
    run({ kind: 'scheduled', memoryUnavailable: true })
    expect(screen.getByTestId('memory-unavailable-turn')).toBeTruthy()
    run({ kind: 'custom', memoryRead: { count: 2, byScope: { company: 2 } } })
    expect(screen.queryByTestId('memory-read')).toBeNull()
  })

  it('the older look says it too, on a turn and on a scheduled run', async () => {
    const channel = {
      id: 'chn_1', name: 'x', title: 'x', kind: 'team' as const, members: ['a@x.re'], agents: [], connectors: [], createdBy: 'a@x.re', createdAt: at,
    }
    const rows = [
      { author: { kind: 'human', email: 'a@x.re' }, turns: [turn({ memoryRead: { count: 1, byScope: { group: 1 } } })] },
      { author: { kind: 'system' }, mission: { id: 'm', kind: 'scheduled', title: 'x', status: 'done', memoryUnavailable: true } },
    ].map((over, i) => ({
      id: `msg_${i}`, channelId: 'chn_1', text: 'x', mentions: [], createdAt: at, updatedAt: at, ...over,
    }) as unknown as ChatMessage)
    const chat = createMockChat({ you: 'a@x.re', agents: [], channels: [channel], messages: rows }, () => Date.parse(at))
    render(<ChannelThread chat={chat} channel={channel} agents={[]} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} />)
    expect((await screen.findByTestId('memory-read')).textContent).toBe('A lu 1 note de la mémoire : 1 du canal.')
    expect(screen.getByTestId('memory-unavailable-turn').textContent).toContain('Mémoire indisponible')
  })
})
