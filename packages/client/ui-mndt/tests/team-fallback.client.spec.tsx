// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import type { ChatMessage, ChatTurn } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { routesLeft } from '../src/client/notice.ts'
import { WebMessage } from '../src/client/TeamFeed.tsx'

afterEach(cleanup)

const at = '2026-11-30T08:00:00.000Z'
const draw = (over: Record<string, unknown>): void => {
  cleanup()
  const m = {
    id: 'msg_1', channelId: 'chn_1', author: { kind: 'human', email: 'a@x.re' }, text: '?', mentions: [], createdAt: at, updatedAt: at, ...over,
  } as unknown as ChatMessage
  render(<WebMessage message={m} header agents={new Map()} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} />)
}
const turn = (over: Record<string, unknown>): ChatTurn => ({ id: 'trn_1', agentId: 'agt_1', status: 'done', ...over }) as unknown as ChatTurn

describe('a route that did not answer (#182)', () => {
  it('a turn names each route left once, and nothing else it cannot read', () => {
    draw({ turns: [turn({ fallbackFrom: ['qwen', 'qwen', 'https://10.0.0.4/v1', 7] })] })
    expect(screen.getByTestId('turn-fallback').textContent).toBe('La route qwen ne répondait pas : joué sur son repli.')
    draw({ turns: [turn({ fallbackFrom: ['qwen', 'glm'] })] })
    expect(screen.getByTestId('turn-fallback').textContent).toBe('Les routes qwen, glm ne répondaient pas : joué sur leur repli.')
    for (const odd of [undefined, [], {}, null, 'Not A Route', ['<b>']]) {
      draw({ turns: [turn({ fallbackFrom: odd })] })
      expect(screen.queryByTestId('turn-fallback')).toBeNull()
    }
    expect(routesLeft(Array.from({ length: 20 }, (_, i) => `r${i}`))).toHaveLength(8)
  })

  it('a step says which route it is the fallback of; another shape says nothing', () => {
    const steps = [
      { role: 'author', agentId: 'agt_1' }, { role: 'verifier', agentId: 'agt_2', verdict: 'ok', model: 'p/m', fallbackFrom: 'qwen' },
    ]
    draw({ turns: [turn({ steps })] })
    expect(screen.getByTestId('step-fallback').textContent).toBe(' · repli de qwen')
    draw({ turns: [turn({ steps: [steps[0], { ...steps[1], fallbackFrom: ['qwen'] }] })] })
    expect(screen.queryByTestId('step-fallback')).toBeNull()
  })

  it('a scheduled run says it, its model on hover, and its refusal in words', () => {
    const run = (mission: Record<string, unknown>): void => {
      draw({ author: { kind: 'system' }, text: 'Fait.', mission: { id: 'm', kind: 'scheduled', title: 'x', status: 'done', ...mission } })
    }
    run({ eur: 0.1, fallbackFrom: 'qwen', model: 'scw/glm-5' })
    expect(screen.getByTestId('mission-fallback').textContent).toContain('La route qwen')
    expect(screen.getByTestId('mission-eur').getAttribute('title')).toBe('glm-5')
    run({ fallbackFrom: ['qwen'], model: 'http://10.0.0.4' })
    expect(screen.queryByTestId('mission-fallback')).toBeNull()
    run({ status: 'failed', reasonKind: 'route-unreachable' })
    expect(document.body.textContent).toContain('la route du modèle ne répond pas')
  })

  it('a turn and an answer not verified for that reason read the fixed words', () => {
    draw({ turns: [turn({ status: 'failed', reasonKind: 'route-unreachable', reason: '' })] })
    expect(document.body.textContent).toContain('la route du modèle ne répond pas')
    draw({ author: { kind: 'agent', agentId: 'agt_1' }, text: 'x', notice: 'unverified-route-unreachable' })
    expect(screen.getByTestId('answer-notice').textContent).toBe('Non vérifiée : la route du modèle ne répond pas.')
  })

  it('the older look says it too, on a turn and on a scheduled run', async () => {
    const channel = {
      id: 'chn_1', name: 'x', title: 'x', kind: 'team' as const, members: ['a@x.re'], agents: [], connectors: [], createdBy: 'a@x.re', createdAt: at,
    }
    const rows = [
      { author: { kind: 'human', email: 'a@x.re' }, turns: [turn({ fallbackFrom: ['qwen'] })] },
      { author: { kind: 'system' }, mission: { id: 'm', kind: 'scheduled', title: 'x', status: 'done', fallbackFrom: 'glm' } },
      { author: { kind: 'human', email: 'a@x.re' }, turns: [turn({ id: 'trn_2', fallbackFrom: ['http://10.0.0.4'] })] },
    ].map((over, i) => ({
      id: `msg_${i}`, channelId: 'chn_1', text: 'x', mentions: [], createdAt: at, updatedAt: at, ...over,
    }) as unknown as ChatMessage)
    for (const look of [undefined, 'mndt-web'] as const) {
      cleanup()
      const chat = createMockChat({ you: 'a@x.re', agents: [], channels: [channel], messages: rows }, () => Date.parse(at))
      render((
        <ChannelThread chat={chat} channel={channel} agents={[]} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} look={look} />
      ))
      expect((await screen.findByTestId('turn-fallback')).textContent).toBe('La route qwen ne répondait pas : joué sur son repli.')
      expect(screen.getByTestId('mission-fallback').textContent).toBe('La route glm ne répondait pas : joué sur son repli.')
    }
  })
})
