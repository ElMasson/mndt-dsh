// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import { WebMessage } from '../src/client/TeamFeed.tsx'
import type { ChatAgent, ChatChannel, ChatMessage, ChatTurn } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { playedModel } from '../src/client/notice.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-11-30T08:00:00.000Z'
const agent = (id: string, handle: string): ChatAgent => ({
  id, handle, name: handle, provider: 'scaleway-genapi', model: 'agent-model', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at,
})
const agents = new Map([['agt_1', agent('agt_1', 'assistant')], ['agt_2', agent('agt_2', 'analyste')]])
const answer = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'msg_a', channelId: 'chn_1', author: { kind: 'agent', agentId: 'agt_1' }, text: 'Réponse.', mentions: [], replyTo: 'msg_h',
  createdAt: at, updatedAt: at, ...over,
})
const draw = (m: ChatMessage): string | null => {
  cleanup()
  render(<WebMessage message={m} header agents={agents} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} />)
  return screen.queryByTestId('answer-notice')?.textContent ?? null
}

describe('a notice on an answer (#178)', () => {
  it('each code in words, under an answer that is not greyed', () => {
    const words = {
      'unverified-same-model': 'Non vérifiée : même modèle.',
      'unverified-no-verifier': 'Non vérifiée : le vérificateur n\'est plus un agent actif de ce canal.',
      'unverified-ceiling': 'Non vérifiée : plafond atteint.',
      'unverified-no-price': 'Non vérifiée : modèle sans tarif.',
      'unverified-unreadable': 'Non vérifiée : verdict illisible.',
    }
    for (const [notice, said] of Object.entries(words)) {
      expect(draw(answer({ notice }))).toBe(said)
      expect(screen.getByTestId('chat-markdown').className).not.toContain('mw-ctx-muted')
    }
  })
  it('an unknown « unverified- » reads the generic sentence; any other code, or shape, nothing', () => {
    expect(draw(answer({ notice: 'unverified-later' }))).toBe('Réponse non vérifiée.')
    for (const notice of ['constructor', 'checked', '', 4, {}, undefined]) expect(draw(answer({ notice }))).toBeNull()
  })
  it('only on an agent\'s answer that still stands', () => {
    expect(draw(answer({ author: { kind: 'human', email: you }, notice: 'unverified-ceiling' }))).toBeNull()
    expect(draw(answer({ deletedAt: at, text: '', notice: 'unverified-ceiling' }))).toBeNull()
  })
})

const steps = [
  { role: 'author', agentId: 'agt_1', model: 'vllm-qwen/qwen3.6-35b' },
  { role: 'verifier', agentId: 'agt_2', model: 'scaleway-genapi/glm-5.2', verdict: 'skipped', reasonKind: 'same-model' },
]
const turn: ChatTurn = { id: 'trn_1', agentId: 'agt_1', status: 'done', steps }

describe('which model did what', () => {
  it('each step says its model, in words, its technical name on hover; a same-model check says so', () => {
    draw(answer({ id: 'msg_h', author: { kind: 'human', email: you }, turns: [turn] }))
    const models = screen.getAllByTestId('step-model')
    expect(models.map(n => n.getAttribute('title'))).toEqual(['vllm-qwen · qwen3.6-35b', 'scaleway-genapi · glm-5.2'])
    expect(screen.getByTestId('turn-steps').textContent).toContain('non vérifiée : même modèle')
  })
  it('a turn of one call names the model that answered on hover, not its agent\'s', () => {
    draw(answer({ id: 'msg_h', author: { kind: 'human', email: you }, turns: [{ id: 't', agentId: 'agt_1', status: 'done', model: 'vllm-qwen/qwen3.6-35b' }] }))
    expect(screen.getByTestId('chat-turn-cost').getAttribute('title')).toContain('qwen3.6-35b')
    expect(screen.getByTestId('chat-turn-cost').getAttribute('title')).not.toContain('agent-model')
  })
  it('what does not read as a model is not shown', () => {
    expect(playedModel('a/b/c:1')).toEqual({ provider: 'a', model: 'b/c:1' })
    for (const odd of ['x', '/x', '<b>/x', 'a b/c', 3, null, `a/${'x'.repeat(200)}`]) expect(playedModel(odd)).toBeUndefined()
  })
})

describe('« not verified » is said once', () => {
  it('under the answer when it carries a notice; on the turn\'s line when it does not (an older answer)', async () => {
    const channel: ChatChannel = { id: 'chn_1', name: 'x', title: 'x', kind: 'team', members: [you], agents: ['agt_1', 'agt_2'], connectors: [], createdBy: you, createdAt: at }
    const asking = answer({ id: 'msg_h', author: { kind: 'human', email: you }, text: '@assistant ?', replyTo: undefined as never, turns: [turn] })
    for (const notice of ['unverified-same-model', undefined]) {
      cleanup()
      const seed = { you, agents: [...agents.values()], channels: [channel], messages: [asking, answer({ notice })] }
      const chat = createMockChat(seed, () => Date.parse(at))
      render(<ChannelThread chat={chat} channel={channel} agents={[...agents.values()]} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} look="mndt-web" />)
      await screen.findByTestId('turn-steps')
      expect(screen.queryAllByTestId('turn-unchecked')).toHaveLength(notice === undefined ? 1 : 0)
      expect(screen.queryAllByTestId('answer-notice')).toHaveLength(notice === undefined ? 0 : 1)
    }
  })
})
