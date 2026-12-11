/**
 * The memory's cards in the prompt (recette 11/12): asked to remember, the model
 * said it had proposed a card without calling the tool, since nothing told it the
 * memory's cards existed. Where the space has a memory, the turn's rules say so,
 * with the default scope of its channel; without a memory, not a word of them.
 */
import { describe, expect, it } from 'vitest'
import { MEMORY_CARD_RULES, turnPrompt } from '../src/core/index.ts'
import type { Agent, Channel, Message, TurnMemory } from '../src/core/index.ts'

const owner = 'duke@datanalysis.re'
const team = { id: 'chn_a', name: 'compta', title: 'Compta', kind: 'team', members: [owner], agents: [], connectors: [], createdBy: owner, createdAt: '' } as Channel
const lane = { ...team, id: 'chn_l', name: 'duke', kind: 'solo' } as Channel
const agent = { id: 'agt_a', handle: 'assistant', name: 'Assistant', provider: 'route-a', model: 'm' } as Agent
const asked = (channel: Channel) => ({ id: 'msg_1', channelId: channel.id, author: { kind: 'human', email: owner }, text: '@assistant retiens que je préfère les points du lundi à 9 h', mentions: [], createdAt: '2026-12-11T08:00:00.000Z' }) as Message
const prompt = (channel: Channel, memory?: TurnMemory) => turnPrompt(agent, channel, [], asked(channel), [agent], 'mark1234', [], [], memory)

describe('the memory\'s cards in the prompt', () => {
  it('with a memory: the rules name both cards, forbid saying a card waits that was not created, and ask to say a refusal', () => {
    const text = prompt(lane, { notes: [] })
    for (const line of MEMORY_CARD_RULES) expect(text).toContain(line)
    expect(text).toContain('propose_memory)')
    expect(text).toContain('propose_memory_scope')
    expect(text).toContain('Tu ne dis jamais qu’une carte attend une décision si tu ne l’as pas créée dans ce tour.')
    expect(text).toContain('Si l’outil refuse la carte, tu le dis')
  })

  it('the default scope follows the channel: personal in a lane, the channel\'s in a team channel', () => {
    expect(prompt(lane, { notes: [] })).toContain('Ce canal est la lane d’une personne : une note s’y propose par défaut en portée personnelle (person).')
    expect(prompt(team, { notes: [] })).toContain('Ce canal est un canal d’équipe : une note s’y propose par défaut en portée du canal (group).')
  })

  it('a memory unavailable for this turn: the cards are still offered, so still said', () => {
    for (const line of MEMORY_CARD_RULES) expect(prompt(team, { unavailable: true })).toContain(line)
  })

  it('without a memory: neither the rules nor the scope line', () => {
    for (const channel of [team, lane]) {
      const text = prompt(channel)
      expect(text).not.toContain('propose_memory')
      expect(text).not.toContain('carte de mémoire')
      expect(text).not.toContain('par défaut en portée')
    }
  })

  it('the rules sit in the stable block, before the agent: two agents of one memory space share them in their prefix', () => {
    const text = prompt(team, { notes: [] })
    expect(text.indexOf(MEMORY_CARD_RULES[0]!)).toBeLessThan(text.indexOf('Tu es @assistant'))
  })
})
