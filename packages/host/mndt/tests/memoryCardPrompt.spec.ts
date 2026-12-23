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

  it('the person reads plain words: a personal note, the channel\'s, the company\'s; never the tools\' scope names, roles or names', () => {
    const text = prompt(lane, { notes: [] })
    expect(text).toContain('Ces noms ne servent que dans les appels d’outils.')
    expect(text).toContain('tu parles d’une note personnelle, d’une note du canal #nom ou d’une note d’entreprise')
    expect(text).toContain('jamais des mots person, group, company, reader, viewer ni du nom d’un outil')
    expect(text).toContain('jamais de « portée », de « rôle lecteur » ou de « mémoire d’équipe » pour une note personnelle')
  })

  it('no date nor state of a note it did not read this turn: a card is not a note', () => {
    const text = prompt(team, { notes: [] })
    expect(text).toContain('Une carte n’est pas une note.')
    expect(text).toContain('Tu n’affirmes ni la date ni l’état d’une note (retenue, en attente, validée) que tu n’as pas lus dans la mémoire servie dans ce tour ; sinon, tu n’en parles pas.')
  })

  it('it says only what it did this turn, as « je propose de retenir … ; une carte attend ta décision »', () => {
    expect(prompt(team, { notes: [] })).toContain('Tu dis seulement ce que tu as fait dans ce tour, par exemple « je propose de retenir … ; une carte attend ta décision ».')
  })

  it('the default scope follows the channel: personal in a lane, the channel\'s in a team channel', () => {
    expect(prompt(lane, { notes: [] })).toContain('Dans cette lane, une note proposée est personnelle (scope person dans l’outil).')
    expect(prompt(team, { notes: [] })).toContain('Dans ce canal d’équipe, une note proposée est une note du canal (scope group dans l’outil).')
  })

  it('a memory unavailable for this turn: the cards are still offered, so still said', () => {
    for (const line of MEMORY_CARD_RULES) expect(prompt(team, { unavailable: true })).toContain(line)
  })

  it('without a memory: neither the rules nor the scope line', () => {
    for (const channel of [team, lane]) {
      const text = prompt(channel)
      expect(text).not.toContain('propose_memory')
      expect(text).not.toContain('carte de mémoire')
      expect(text).not.toContain('Une carte n’est pas une note.')
      expect(text).not.toContain('note personnelle, d’une note du canal')
      expect(text).not.toContain('dans l’outil)')
    }
  })

  it('the rules sit in the stable block, before the agent: two agents of one memory space share them in their prefix', () => {
    const text = prompt(team, { notes: [] })
    expect(text.indexOf(MEMORY_CARD_RULES[0]!)).toBeLessThan(text.indexOf('Tu es @assistant'))
  })

  it('each note served carries its id between brackets, for the tools alone, with the rule never to write it (C on #215)', () => {
    const text = prompt(team, { notes: [{ id: 'mem_0a1b2c', kind: 'fact', scope: 'group', text: 'Relances le lundi.' }] })
    expect(text).toContain('- [mem_0a1b2c] (fait, du canal) Relances le lundi.')
    expect(text).toContain('L’identifiant entre crochets sert seulement à tes outils : tu ne l’écris jamais dans ta réponse.')
    // A note without an id (an older reader): no brackets, no rule.
    const bare = prompt(team, { notes: [{ kind: 'fact', scope: 'group', text: 'Sans id.' }] })
    expect(bare).toContain('- (fait, du canal) Sans id.')
    expect(bare).not.toContain('L’identifiant entre crochets sert seulement')
  })
})

describe('the space\'s words (14th D: « tu », short answers, a note kept in its person\'s words)', () => {
  it('every prompt of the space tutoies, and vouvoie only where the channel or the request says so', async () => {
    const { SPACE_PREAMBLE } = await import('../src/core/index.ts')
    expect(SPACE_PREAMBLE).toContain('tu tutoies les personnes de l’équipe')
    expect(SPACE_PREAMBLE).toContain('Tu ne vouvoies que si les informations du canal ou la demande le disent')
    expect(prompt(team)).toContain(SPACE_PREAMBLE)
  })

  it('a turn answers a simple question in a sentence, without saying where the answer came from unasked', () => {
    expect(prompt(team)).toContain('une question simple appelle une phrase')
    expect(prompt(team)).toContain('l’écran montre déjà ce que tu as lu')
  })

  it('a card keeps the person\'s words (a fact stays a fact), says where it waits, and a personal note is not copied where others read', () => {
    const text = prompt(team, { notes: [] })
    expect(text).toContain('Le texte de la carte garde les mots de la personne')
    expect(text).toContain('Tu ne changes pas un fait en préférence')
    expect(text).toContain('« la carte t’attend dans ta lane »')
    expect(text).toContain('tu n’y recopies pas le texte d’une note personnelle')
  })
})

describe('the space\'s words, their two exceptions (14th D, asked by the coordination)', () => {
  const rule = 'Tu ne vouvoies que si les informations du canal ou la demande le disent'
  it('a channel whose information says « vous » keeps « vous »: the rule names it, and the turn reads that information', () => {
    const client = { ...team, name: 'orange', context: { text: 'Canal client Orange : on vouvoie nos interlocuteurs.', version: 3 } } as Channel
    const text = prompt(client)
    expect(text).toContain(rule)
    expect(text).toContain('Canal client Orange : on vouvoie nos interlocuteurs.')
    // The rule comes first (the space's preamble), the channel's information after it: both read in one turn.
    expect(text.indexOf(rule)).toBeLessThan(text.indexOf('on vouvoie nos interlocuteurs'))
  })

  it('a request in « vous », or one asking for the source, is not overridden: the rules leave both to the request', () => {
    const vous = { ...asked(team), text: '@assistant merci de me répondre en me vouvoyant : où en est la facture ?' } as Message
    const text = turnPrompt(agent, team, [], vous, [agent], 'mark1234', [], [], undefined)
    expect(text).toContain(rule)
    expect(text).toContain('en me vouvoyant')
    // The source: left out only when nobody asks; cited whenever the answer depends on it.
    expect(text).toContain('Tu ne racontes ni tes recherches ni d’où vient la réponse si personne ne le demande')
    // Short, never silent: a gap in what was asked is always said (review C).
    expect(text).toContain('si une information demandée manque, est incertaine ou contredite, tu le dis toujours, en une phrase')
    expect(text).not.toContain('Tu n’ajoutes pas ce que tu n’as pas trouvé')
    expect(text).toContain('tu cites ce sur quoi tu t’appuies quand la réponse en dépend')
  })
})

describe('the computer, when it is not opened to the turn (14th C)', () => {
  it('every turn is told where it is opened, as information the model judges, the same line for all (cached prefix)', () => {
    const line = 'tu dis où l’ouvrir : un owner ou un admin ajoute le connecteur « Ordinateur des agents » à l’agent (sa fiche, « Modifier ») et à ce canal (panneau du canal, section « Connecteurs »)'
    expect(prompt(team)).toContain(line)
    expect(prompt(lane, { notes: [] })).toContain(line)
    expect(prompt(team)).toContain('l’Ordinateur des agents ne t’est pas ouvert ici')
    // The name the person sees on every screen, never the server's id.
    expect(prompt(team)).not.toContain('« machine »')
    expect(prompt(team)).toContain('sans accès au PC de la personne : tu y agis pour la personne qui te le demande, jamais pour un autre')
  })
})
