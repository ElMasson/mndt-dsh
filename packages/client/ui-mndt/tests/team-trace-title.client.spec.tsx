// @vitest-environment jsdom
/**
 * The trace line's title (coordination, 23/12): « Réflexion » only when the core says the turn kept a
 * reasoning step (`traceReasoning: true`); else « Étapes », older turns included. Unfolding never
 * changes it, whatever the steps read.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatFace, ChatTurn } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { TurnTraceLine } from '../src/client/turnTrace.tsx'

afterEach(cleanup)
const at = (s: number): string => new Date(Date.parse('2026-12-23T08:00:00.000Z') + s * 1000).toISOString()
const reasoning = { id: 'aa11bb22', part: 'answer', type: 'reasoning', at: at(0), durationMs: 3000, code: 'reasoning', label: 'Réflexion', text: 'Je cherche.' }
const tool = { id: 'cc33dd44', part: 'answer', type: 'tool-call', at: at(3), durationMs: 800, code: 'tool', label: 'Qonto : list', tool: { connector: 'qonto', name: 'list' }, arguments: '{}', result: 'ok', isError: false }
const face = (steps: readonly unknown[]): ChatFace => ({
  ...createMockChat({ you: 'stephane@datanalysis.re', agents: [], channels: [], messages: [] }),
  turnTrace: async () => ({ turnId: 'trn_1', status: 'done', kept: true, steps }),
})
const turnOf = (over: Partial<ChatTurn> & Record<string, unknown> = {}): ChatTurn =>
  ({ id: 'trn_1', agentId: 'agt_1', status: 'done', startedAt: at(0), finishedAt: at(7), traceSteps: 2, ...over }) as ChatTurn
const head = (): HTMLElement => screen.getByTestId('turn-trace-line').querySelector('button') as HTMLElement

describe('the trace line\'s title', () => {
  it('« Réflexion » when the core says a reasoning step was kept', () => {
    render(<TurnTraceLine chat={face([reasoning, tool])} channelId="c" messageId="m" turn={turnOf({ traceReasoning: true })} t={chatFrench} />)
    expect(head().textContent).toContain('Réflexion · 7 s · 2 étapes')
  })

  it('« Étapes » without the field, and unfolding never turns it into « Réflexion »', async () => {
    render(<TurnTraceLine chat={face([reasoning, tool])} channelId="c" messageId="m" turn={turnOf()} t={chatFrench} />)
    expect(head().textContent).toContain('Étapes · 7 s · 2 étapes')
    fireEvent.click(head())
    await screen.findAllByTestId('trace-step')
    expect(head().textContent).toContain('Étapes · 7 s · 2 étapes')
    expect(head().textContent).not.toContain('Réflexion')
  })

  it('« Étapes » for a field that is not exactly true, running and gone alike', async () => {
    for (const value of [false, 'true', 1, null]) {
      render(<TurnTraceLine chat={face([tool])} channelId="c" messageId="m" turn={turnOf({ traceReasoning: value })} t={chatFrench} />)
      expect(head().textContent).toContain('Étapes · 7 s')
      cleanup()
    }
    const { status: _s, finishedAt: _f, ...rest } = turnOf()
    render(<TurnTraceLine chat={face([tool])} channelId="c" messageId="m" turn={{ ...rest, status: 'running' }} t={chatFrench} pollMs={60_000} />)
    expect(head().textContent).toContain('Étapes en cours · 2 étapes')
    cleanup()
    render(<TurnTraceLine chat={{ ...face([]), turnTrace: async () => ({ kept: false, code: 'trace-expired', steps: [] }) }} channelId="c" messageId="m" turn={turnOf()} t={chatFrench} />)
    fireEvent.click(head())
    await screen.findByTestId('trace-gone')
    expect(head().textContent).toContain('Étapes · 7 s')
    expect(head().textContent).not.toContain('2 étapes')
  })
})
