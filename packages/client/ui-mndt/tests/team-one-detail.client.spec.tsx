// @vitest-environment jsdom
/**
 * One detail per turn (coordination, 23/12): the turn's line (who wrote, who checked, its outcome, its
 * cost) moves under the answer, just above the trace line, and « Détail (N étapes) » goes when a trace
 * exists. Without a trace, or without an answer, the detail stays where it was. While the turn runs, its
 * state shows in one place; an answer not verified keeps its warning visible, never folded.
 */
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatAgent, ChatChannel, ChatMessage, ChatTurn } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const t0 = Date.parse('2026-12-23T08:00:00.000Z')
const at = (s: number): string => new Date(t0 + s * 1000).toISOString()
const agent = (id: string, handle: string, model: string): ChatAgent =>
  ({ id, handle, name: handle, provider: 'scaleway-genapi', model, connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at(0) })
const AGENTS = [agent('agt_1', 'redacteur', 'qwen-3.5'), agent('agt_2', 'relecteur', 'deepseek-v4.1-flash')]
const channel: ChatChannel = { id: 'chn_1', name: 'test', title: 'test', kind: 'team', members: [you], agents: ['agt_1', 'agt_2'], connectors: [], createdBy: you, createdAt: at(0) }

const checked = [
  { role: 'author', agentId: 'agt_1', eur: 0.004 },
  { role: 'verifier', agentId: 'agt_2', eur: 0.002, verdict: 'issues', notes: ['Le montant de mars est faux.'] },
  { role: 'revision', agentId: 'agt_1', eur: 0.006, replaced: true },
]
const unchecked = [{ role: 'author', agentId: 'agt_1' }, { role: 'verifier', agentId: 'agt_2', verdict: 'unreadable' }]
const turnOf = (over: Partial<ChatTurn> & Record<string, unknown>): ChatTurn =>
  ({ id: 'trn_1', agentId: 'agt_1', status: 'done', startedAt: at(0), finishedAt: at(7), eur: 0.0123, ...over }) as ChatTurn
const asking = (turn: ChatTurn): ChatMessage => ({
  id: 'msg_1', channelId: channel.id, author: { kind: 'human', email: you }, text: '@redacteur le point de mars ?',
  mentions: ['agt_1'], turns: [turn], createdAt: at(0), updatedAt: at(7),
})
const answer: ChatMessage = {
  id: 'msg_2', channelId: channel.id, author: { kind: 'agent', agentId: 'agt_1' }, replyTo: 'msg_1',
  text: 'Mars est à 12 400 €.', mentions: [], createdAt: at(7), updatedAt: at(7),
}
const trace = { turnId: 'trn_1', status: 'done', kept: true, steps: [] }

const draw = async (messages: readonly ChatMessage[]): Promise<void> => {
  const chat = createMockChat({ you, agents: AGENTS, channels: [channel], messages, traces: { trn_1: trace } }, () => t0 + 60_000)
  render(
    <ChannelThread
      chat={chat} channel={channel} agents={AGENTS} cards={[]} canDecide
      onDecide={vi.fn(async () => undefined)} t={chatFrench} pollMs={10_000}
    />,
  )
  await screen.findByText(messages[0]?.text ?? '', {}, { timeout: 5000 })
}
const article = (id: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(`[data-testid="chat-message"][data-id="${id}"]`)
  if (found === null) throw new Error(`no message ${id}`)
  return found
}

describe('one detail per turn, under its answer', () => {
  it('a checked turn with a trace: its line under the answer, above the trace line; no « Détail » anywhere', async () => {
    await draw([asking(turnOf({ steps: checked, traceSteps: 4, traceReasoning: true })), answer])
    expect(within(article('msg_1')).queryByTestId('chat-turn')).toBeNull()
    const below = article('msg_2')
    expect(within(below).getByTestId('chat-turn-cost').textContent).toMatch(/^Rédigé par @redacteur · vérifié par @relecteur · corrigé · /u)
    const turn = within(below).getByTestId('chat-turn')
    const line = within(below).getByTestId('turn-trace-line')
    expect(turn.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByTestId('turn-steps')).toBeNull()
    expect(screen.getAllByTestId('chat-turn')).toHaveLength(1)
    // The checker's remarks stay readable: they were in the folded detail.
    expect(within(below).getByText('Le montant de mars est faux.')).toBeTruthy()
  })

  it('a plain turn with a trace: its line (who answered, the cost) under the answer too', async () => {
    await draw([asking(turnOf({ traceSteps: 2 })), answer])
    expect(within(article('msg_1')).queryByTestId('chat-turn')).toBeNull()
    expect(within(article('msg_2')).getByTestId('chat-turn-cost').textContent).toMatch(/^@redacteur · /u)
  })

  it('an answer not verified keeps its warning visible under it, never inside a fold', async () => {
    await draw([asking(turnOf({ steps: unchecked, traceSteps: 3 })), answer])
    const warning = within(article('msg_2')).getByTestId('turn-unchecked')
    expect(warning.closest('details')).toBeNull()
    expect(warning.textContent).toContain('@relecteur')
  })

  it('without a trace: the detail stays where it was, on the asking message', async () => {
    await draw([asking(turnOf({ steps: checked })), answer])
    expect(within(article('msg_1')).getByTestId('turn-steps')).toBeTruthy()
    expect(within(article('msg_2')).queryByTestId('chat-turn')).toBeNull()
  })

  it('without an answer (failed): the turn stays on the asking message, with its steps', async () => {
    await draw([asking(turnOf({ status: 'failed', steps: checked, traceSteps: 4 }))])
    expect(within(article('msg_1')).getByTestId('chat-turn').getAttribute('data-status')).toBe('failed')
    expect(within(article('msg_1')).getByTestId('turn-steps')).toBeTruthy()
  })

  it('while it runs: its state in one place, the asking message', async () => {
    const { finishedAt: _f, ...rest } = turnOf({ traceSteps: 1 })
    await draw([asking({ ...rest, status: 'running' })])
    expect(screen.getAllByTestId('chat-turn')).toHaveLength(1)
    expect(within(article('msg_1')).getByTestId('chat-turn').getAttribute('data-status')).toBe('running')
  })
})
