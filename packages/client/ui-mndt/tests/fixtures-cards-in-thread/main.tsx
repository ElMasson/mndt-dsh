// The lane of the recette of 22/12, and the views Stéphane is shown before installing, rendered by the
// screen's own components over the mock face, in the page's own styles. `?view=` picks one:
// - (none): 3 decided cards, then 2 messages (the order the e2e reads);
// - `mixed`: a long channel thread holding a pending card, decided ones, folded and opened;
// - `memory`: Mémoire, a personal note of the reader, shared with a channel or a direct.
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { ChatChannel, ChatMessage } from '../../src/client/chat.ts'
import { chatFrench } from '../../src/client/chatLocales.ts'
import { ChannelThread } from '../../src/client/ChannelView.tsx'
import type { ThreadCard } from '../../src/client/ChannelView.tsx'
import { MemoryScreen } from '../../src/client/memory.tsx'
import { createMockChat } from '../../src/client/mockChat.ts'
import { CSS } from '../../src/client/styles.ts'
import { TEAM_CSS } from '../../src/client/teamStyles.ts'

const you = 'stephane@datanalysis.re'
const duke = 'duke@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const t0 = Date.parse('2026-12-22T09:00:00.000Z')
const at = (minutes: number): string => new Date(t0 + minutes * 60_000).toISOString()
const lane: ChatChannel = {
  id: 'lane_1', name: 'lane', title: '', kind: 'solo', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at(0),
}
const compta: ChatChannel = {
  id: 'chn_c', name: 'compta', title: 'Compta', kind: 'team', members: [you, duke, sophie], agents: [], connectors: [], createdBy: you, createdAt: at(0),
}
const direct: ChatChannel = {
  id: 'chn_d', name: 'd1', title: '', kind: 'direct', members: [you, sophie], agents: [], connectors: [], createdBy: you, createdAt: at(0),
}
const message = (channel: ChatChannel, id: string, minute: number, text: string, author = you): ChatMessage => ({
  id, channelId: channel.id, author: { kind: 'human', email: author }, text, mentions: [], createdAt: at(minute), updatedAt: at(minute),
})
const card = (
  channel: ChatChannel, id: string, minute: number, text: string, state: 'approved' | 'rejected' | 'pending',
): ThreadCard => ({
  id, kind: 'propose_memory', title: 'TITRE', requestedBy: you, requestedAt: at(minute), channelId: channel.id, state,
  ...state === 'pending' ? { canDecide: true } : { decidedBy: duke, decidedAt: at(minute + 1) },
  memoryProposal: { kind: 'fact', text, scope: { kind: 'group', id: channel.id } },
})
const names = { [duke]: 'duke', [sophie]: 'Sophie', [you]: 'Stéphane' }

const style = document.createElement('style')
style.textContent = `${CSS}${TEAM_CSS}
html, body, #root { height: 100%; margin: 0; }
#root > .mw-app { height: 100%; display: flex; flex-direction: column; }`
document.head.append(style)

function view(): ReactNode {
  const which = new URLSearchParams(location.search).get('view')
  if (which === 'memory') {
    const chat = createMockChat({
      you, agents: [], channels: [lane, compta, direct],
      memory: [{ id: 'mem_1', scope: { kind: 'person', id: you }, kind: 'fact', text: 'Je relis les factures le vendredi.', createdBy: you, createdAt: at(5) }],
    }, () => t0 + 3_600_000)
    return (
      <MemoryScreen
        face={chat} channels={[lane, compta, direct]} you={you} agents={[]} names={names} title="Mémoire" fallback={<p />} t={chatFrench}
      />
    )
  }
  if (which === 'mixed') {
    const said = [
      'Bonjour à tous.', 'La clôture est vendredi.', 'Qui relit les factures ?', 'Je m\'en occupe.', 'Merci.',
      'Orange paie à 60 jours.', 'On le note ?', 'Oui.', 'Le comité se tient mardi.', 'Parfait.',
      'Et la relance Orange ?', 'Envoyée hier.', 'Bien.', 'Autre chose ?', 'Non, merci.',
      'Une dernière question.', 'Vas-y.', 'Le budget de janvier ?', 'Validé lundi.', 'Merci à toi.',
    ]
    const messages = said.map((text, index) => message(compta, `msg_${String(index + 1)}`, 5 + index * 5, text, index % 2 === 0 ? you : sophie))
    const cards = [
      card(compta, 'apr_1', 22, 'Stéphane relit les factures le vendredi.', 'approved'),
      card(compta, 'apr_2', 37, 'Orange paie à 60 jours.', 'approved'),
      card(compta, 'apr_3', 47, 'Le comité se tient le mardi.', 'rejected'),
      card(compta, 'apr_4', 97, 'Le budget de janvier est validé.', 'pending'),
    ]
    const chat = createMockChat({ you, agents: [], channels: [compta], messages }, () => t0 + 3_600_000)
    return (
      <ChannelThread
        chat={chat} channel={compta} agents={[]} cards={cards} canDecide onDecide={async () => undefined}
        names={names} you={you} t={chatFrench} pollMs={60_000}
      />
    )
  }
  const messages = [message(lane, 'msg_1', 40, 'Et la relance Orange ?'), message(lane, 'msg_2', 50, 'Merci')]
  const cards = [
    card(lane, 'apr_1', 10, 'Stéphane relit les factures le vendredi.', 'approved'),
    card(lane, 'apr_2', 20, 'Orange paie à 60 jours.', 'approved'),
    card(lane, 'apr_3', 30, 'Le comité se tient le mardi.', 'rejected'),
  ]
  const chat = createMockChat({ you, agents: [], channels: [lane], messages }, () => t0 + 3_600_000)
  return (
    <ChannelThread
      chat={chat} channel={lane} agents={[]} cards={cards} canDecide onDecide={async () => undefined}
      names={{ [duke]: 'duke' }} t={chatFrench} pollMs={60_000}
    />
  )
}

const root = document.getElementById('root')
if (root !== null) createRoot(root).render(<div className="mw-app">{view()}</div>)
