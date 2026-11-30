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
      'remarks-not-corrected': 'Vérifiée, remarques non corrigées (plafond atteint) : voir les étapes du tour.',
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
    const single: ChatTurn = { id: 't', agentId: 'agt_1', status: 'done', model: 'vllm-qwen/qwen3.6-35b' }
    draw(answer({ id: 'msg_h', author: { kind: 'human', email: you }, turns: [single] }))
    expect(screen.getByTestId('chat-turn-cost').getAttribute('title')).toContain('qwen3.6-35b')
    expect(screen.getByTestId('chat-turn-cost').getAttribute('title')).not.toContain('agent-model')
  })
  it('what does not read as a model is not shown', () => {
    expect(playedModel('a/b/c:1')).toEqual({ provider: 'a', model: 'b/c:1' })
    for (const odd of ['x', '/x', '<b>/x', 'a b/c', 3, null, `a/${'x'.repeat(200)}`]) expect(playedModel(odd)).toBeUndefined()
  })
})

const channel: ChatChannel = {
  id: 'chn_1', name: 'x', title: 'x', kind: 'team', members: [you], agents: ['agt_1', 'agt_2'], connectors: [], createdBy: you, createdAt: at,
}
/** @param turns - the turns of the question. @param notice - its answer's. @param look - the look. */
async function thread(turns: readonly ChatTurn[], notice: unknown, look?: 'mndt-web'): Promise<void> {
  cleanup()
  const { replyTo: _none, ...asking } = answer({ id: 'msg_h', author: { kind: 'human', email: you }, text: '@assistant ?', turns })
  const all = [...agents.values()]
  const seed = { you, agents: all, channels: [channel], messages: [asking, answer({ notice })] }
  const chat = createMockChat(seed, () => Date.parse(at))
  render((
    <ChannelThread chat={chat} channel={channel} agents={all} cards={[]} canDecide onDecide={vi.fn()} t={chatFrench} look={look} />
  ))
  await screen.findByText('Réponse.')
}

describe('each thing is said once', () => {
  it('not verified: under the answer with a notice; on the turn\'s line without one (an older answer)', async () => {
    await thread([turn], 'unverified-same-model', 'mndt-web')
    expect(screen.queryByTestId('turn-unchecked')).toBeNull()
    expect(screen.getByTestId('answer-notice')).toBeTruthy()
    await thread([turn], undefined, 'mndt-web')
    expect(screen.getByTestId('turn-unchecked')).toBeTruthy()
    expect(screen.queryByTestId('answer-notice')).toBeNull()
  })
  it('remarks left: under the answer; a notice of the other kind hides nothing of the turn', async () => {
    const left: ChatTurn = { ...turn, steps: [steps[0], { role: 'verifier', agentId: 'agt_2', verdict: 'issues', notes: ['Le total est faux.'] },
      { role: 'revision', agentId: 'agt_1', verdict: 'skipped' }] }
    await thread([left], 'remarks-not-corrected', 'mndt-web')
    expect(screen.queryByTestId('turn-uncorrected')).toBeNull()
    expect(screen.getByTestId('turn-steps').textContent).toContain('Le total est faux.')
    await thread([left], 'unverified-ceiling', 'mndt-web')
    expect(screen.getByTestId('turn-uncorrected')).toBeTruthy()
  })
  it('the older look of a channel says it too', async () => {
    await thread([turn], 'unverified-unreadable')
    expect(screen.getByTestId('answer-notice').textContent).toBe('Non vérifiée : verdict illisible.')
  })
})
