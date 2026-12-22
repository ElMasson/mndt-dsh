// The lane of the recette of 22/12: 3 decided cards, then 2 messages. Rendered by the screen's own
// thread over the mock face; the e2e reads the order the browser lays out.
import { createRoot } from 'react-dom/client'
import type { ChatChannel, ChatMessage } from '../../../../../packages/client/ui-mndt/src/client/chat.ts'
import { chatFrench } from '../../../../../packages/client/ui-mndt/src/client/chatLocales.ts'
import { ChannelThread } from '../../../../../packages/client/ui-mndt/src/client/ChannelView.tsx'
import type { ThreadCard } from '../../../../../packages/client/ui-mndt/src/client/ChannelView.tsx'
import { createMockChat } from '../../../../../packages/client/ui-mndt/src/client/mockChat.ts'

const you = 'stephane@datanalysis.re'
const duke = 'duke@datanalysis.re'
const t0 = Date.parse('2026-12-22T09:00:00.000Z')
const at = (minutes: number): string => new Date(t0 + minutes * 60_000).toISOString()
const lane: ChatChannel = {
  id: 'lane_1', name: 'lane', title: '', kind: 'solo', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at(0),
}
const message = (id: string, minute: number, text: string): ChatMessage => ({
  id, channelId: lane.id, author: { kind: 'human', email: you }, text, mentions: [], createdAt: at(minute), updatedAt: at(minute),
})
const card = (id: string, minute: number, text: string, state: 'approved' | 'rejected'): ThreadCard => ({
  id, kind: 'propose_memory', title: 'TITRE', requestedBy: you, requestedAt: at(minute), channelId: lane.id, state,
  decidedBy: duke, decidedAt: at(minute + 1), memoryProposal: { kind: 'fact', text, scope: { kind: 'person', id: you } },
})

const messages = [message('msg_1', 40, 'Et la relance Orange ?'), message('msg_2', 50, 'Merci')]
const cards = [
  card('apr_1', 10, 'Stéphane relit les factures le vendredi.', 'approved'),
  card('apr_2', 20, 'Orange paie à 60 jours.', 'approved'),
  card('apr_3', 30, 'Le comité se tient le mardi.', 'rejected'),
]
const chat = createMockChat({ you, agents: [], channels: [lane], messages }, () => t0 + 3_600_000)
const root = document.getElementById('root')
if (root !== null) {
  createRoot(root).render(
    <ChannelThread
      chat={chat} channel={lane} agents={[]} cards={cards} canDecide onDecide={async () => undefined}
      names={{ [duke]: 'duke' }} t={chatFrench} pollMs={60_000}
    />,
  )
}
