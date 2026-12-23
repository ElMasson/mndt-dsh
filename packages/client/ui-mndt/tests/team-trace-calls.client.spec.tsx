// @vitest-environment jsdom
/**
 * Trace steps by engine call (A3, 23/12): a `call` step names the call by its part (« Rédaction »,
 * « Vérification », « Correction »…), and its steps sit under it; a `subagent` is a real delegated
 * sub-agent, always under a parent, at any depth. No step says its part again (« Vérification · Sous-agent »
 * is gone: the call's name says it). A masked step keeps its place, without content.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatChannel, ChatMessage } from '../src/client/chat.ts'
import { chatEnglish, chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'
import { stepName } from '../src/client/turnTrace.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const t0 = Date.parse('2026-12-23T08:00:00.000Z')
const at = (s: number): string => new Date(t0 + s * 1000).toISOString()
const channel: ChatChannel = {
  id: 'chn_solo', name: 'solo', title: '', kind: 'solo', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at(0),
}
const asking: ChatMessage = {
  id: 'msg_1', channelId: channel.id, author: { kind: 'human', email: you }, text: '@assistant le point de mars ?', mentions: ['agt_1'],
  turns: [{ id: 'trn_1', agentId: 'agt_1', status: 'done', startedAt: at(0), finishedAt: at(40), traceSteps: 10, traceReasoning: true }],
  createdAt: at(0), updatedAt: at(40),
}
const answer: ChatMessage = {
  id: 'msg_2', channelId: channel.id, author: { kind: 'agent', agentId: 'agt_1' }, replyTo: 'msg_1', text: 'Mars est à 12 400 €.',
  mentions: [], createdAt: at(40), updatedAt: at(40),
}
const step = (id: string, over: Record<string, unknown>): Record<string, unknown> => ({ id, at: at(1), ...over })
const trace = {
  turnId: 'trn_1', status: 'done', startedAt: at(0), finishedAt: at(40), kept: true,
  steps: [
    step('c1', { type: 'call', code: 'call-answer', part: 'answer', label: 'Rédaction', durationMs: 9000 }),
    step('s1', { type: 'reasoning', code: 'reasoning', part: 'answer', parent: 'c1', text: 'Je cherche.' }),
    step('s2', { type: 'tool-call', code: 'tool', part: 'answer', parent: 'c1', tool: { connector: 'qonto', name: 'list_transactions' } }),
    step('c2', { type: 'call', code: 'call-verifier', part: 'verifier', label: 'Vérification', durationMs: 4000 }),
    step('s3', { type: 'subagent', code: 'subagent', part: 'verifier', parent: 'c2', label: 'Sous-agent' }),
    step('s4', { type: 'tool-call', code: 'tool', part: 'verifier', parent: 's3', tool: { connector: 'qonto', name: 'get_transaction' } }),
    step('s5', { type: 'subagent', code: 'subagent', part: 'verifier', parent: 's3', label: 'Sous-agent' }),
    step('s6', { type: 'reasoning', masked: true, code: 'step-restricted', parent: 'c2' }),
    step('c3', { type: 'call', code: 'call-revision', part: 'revision', label: 'Correction' }),
    step('c4', { type: 'call', code: 'call-something-new', part: 'something-new', label: 'Nouvelle étape' }),
  ],
}

const draw = async (): Promise<void> => {
  const seed = { you, agents: [], channels: [channel], messages: [asking, answer], traces: { trn_1: trace } }
  const chat = createMockChat(seed, () => t0 + 60_000)
  render(
    <ChannelThread
      chat={chat} channel={channel} agents={[]} cards={[]} canDecide
      onDecide={vi.fn(async () => undefined)} t={chatFrench} pollMs={10_000} tracePollMs={10_000}
    />,
  )
  await screen.findByText('Mars est à 12 400 €.', {}, { timeout: 5000 })
  fireEvent.click(screen.getByRole('button', { name: /Réflexion · 40 s/u }))
}

describe('trace steps by engine call', () => {
  it('each call named by its part, its steps under it at their depth, no part said twice', async () => {
    await draw()
    const steps = await screen.findAllByTestId('trace-step')
    const heads = steps.map(s => (s.querySelector('button, span')?.textContent ?? s.textContent ?? '').replace(/^[▸▾]\s*/u, ''))
    expect(heads[0]).toMatch(/^Rédaction · 9 s$/u)
    expect(heads[3]).toMatch(/^Vérification · 4 s$/u)
    expect(heads[8]).toBe('Correction')
    // A call the screen does not know: its served label.
    expect(heads[9]).toBe('Nouvelle étape')
    // Under a call, no « Vérification · » nor « Rédaction · » in front of a step.
    for (const head of heads.filter((_, n) => ![0, 3, 8, 9].includes(n)))
      expect(head).not.toMatch(/^(Rédaction|Vérification|Correction) · /u)
    expect(heads[4]).toBe('Sous-agent')
    expect(steps.map(s => s.getAttribute('data-depth'))).toEqual(['0', '1', '1', '0', '1', '2', '2', '1', '0', '0'])
    // A masked step keeps its place, without content.
    expect(steps[7]?.getAttribute('data-masked')).toBe('true')
    expect(within(steps[7] as HTMLElement).queryByRole('button')).toBeNull()
  })

  it('the call names, by part, in both languages; an unknown call keeps its label', () => {
    const fr = (code: string): string => stepName({ code }, chatFrench)
    expect(['answer', 'verifier', 'revision', 'worker', 'synthesis', 'peer', 'reading', 'council'].map(p => fr(`call-${p}`)))
      .toEqual(['Rédaction', 'Vérification', 'Correction', 'Recherche', 'Synthèse', 'Avis d\'un pair', 'Lecture de l\'aide', 'Conseil'])
    expect(stepName({ code: 'call-verifier' }, chatEnglish)).toBe('Check')
    expect(stepName({ code: 'call-x', label: 'X' }, chatFrench)).toBe('X')
  })
})
