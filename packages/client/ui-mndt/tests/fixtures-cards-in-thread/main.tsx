// The lane of the recette of 22/12, and the views Stéphane is shown before installing, rendered by the
// screen's own components over the mock face, in the page's own styles. `?view=` picks one:
// - (none): 3 decided cards, then 2 messages (the order the e2e reads);
// - `mixed`: a long channel thread holding a pending card, decided ones, folded and opened;
// - `memory`: Mémoire, a personal note of the reader, shared with a channel or a direct;
// - `trace&kind=solo|team|direct`: an answer with its folded trace, and a turn still running (23/12);
// - `older`: a thread whose first page is full, with older messages above and a decided card among them.
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { ChatAgent, ChatChannel, ChatMessage, ChatTurn } from '../../src/client/chat.ts'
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

const assistant: ChatAgent = {
  id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'p', model: 'm', connectors: [], eurPerMonth: 50, createdBy: you, createdAt: at(0),
}
const said20 = [
  'Bonjour à tous.', 'La clôture est vendredi.', 'Qui relit les factures ?', 'Je m\'en occupe.', 'Merci.',
  'Orange paie à 60 jours.', 'On le note ?', 'Oui.', 'Le comité se tient mardi.', 'Parfait.',
  'Et la relance Orange ?', 'Envoyée hier.', 'Bien.', 'Autre chose ?', 'Non, merci.',
  'Une dernière question.', 'Vas-y.', 'Le budget de janvier ?', 'Validé lundi.', 'Merci à toi.',
]
const long = Array.from({ length: 40 }, (_unused, i) => `Ligne ${String(i + 1)} : je compare les virements de décembre aux factures émises.`).join('\n')
const traceDone = {
  turnId: 'trn_1', status: 'done', startedAt: at(200), finishedAt: new Date(t0 + 200 * 60_000 + 41_000).toISOString(), kept: true,
  steps: [
    { id: 's1', part: 'answer', type: 'memory', at: at(200), durationMs: 600, code: 'memory-note', note: { kind: 'fact', scope: 'group', text: 'Orange paie à 60 jours.' } },
    { id: 's2', part: 'answer', type: 'reasoning', at: new Date(t0 + 200 * 60_000 + 1000).toISOString(), durationMs: 12_000, code: 'reasoning', text: long, textTruncated: true },
    {
      id: 's3', part: 'answer', type: 'tool-call', at: new Date(t0 + 200 * 60_000 + 13_000).toISOString(), durationMs: 812, code: 'tool',
      tool: { connector: 'qonto', name: 'list_transactions' }, arguments: '{ "month": "2026-12" }', result: '3 virements : 1 200 €, 640 €, 2 310 €', isError: false,
    },
    { id: 's4', part: 'answer', type: 'compaction', at: new Date(t0 + 200 * 60_000 + 20_000).toISOString(), durationMs: 10_000, code: 'compaction' },
    { id: 's5', masked: true, code: 'step-restricted' },
  ],
}
const started = Date.now()
const traceRunning = {
  get turnId() { return 'trn_2' },
  status: 'running', startedAt: at(220), kept: true,
  steps: [{ id: 'r1', part: 'answer', type: 'reasoning', at: at(220), code: 'reasoning', text: 'Je cherche les relances envoyées.' }],
  get current() { return { type: 'tool-call', sinceMs: 3000 + Date.now() - started, code: 'tool', label: 'Qonto : list_transactions' } },
}

function view(): ReactNode {
  const which = new URLSearchParams(location.search).get('view')
  if (which === 'trace') {
    const kind = new URLSearchParams(location.search).get('kind') ?? 'team'
    const where = kind === 'solo' ? lane : kind === 'direct' ? direct : compta
    const channel = { ...where, agents: [assistant.id] }
    const turn = (id: string, minute: number, over: Partial<ChatTurn>): ChatTurn => ({
      id, agentId: assistant.id, status: 'done', startedAt: at(minute), finishedAt: new Date(t0 + minute * 60_000 + 41_000).toISOString(), ...over,
    })
    const messages: ChatMessage[] = [
      ...said20.map((text, index) => message(channel, `msg_${String(index + 1)}`, 5 + index * 5, text, index % 2 === 0 ? you : sophie)),
      { ...message(channel, 'ask_1', 200, '@assistant quels virements en décembre ?'), mentions: [assistant.id], turns: [turn('trn_1', 200, { traceReasoning: true, traceSteps: 5 })] },
      {
        id: 'ans_1', channelId: channel.id, author: { kind: 'agent', agentId: assistant.id }, replyTo: 'ask_1',
        text: 'Trois virements en décembre : 1 200 €, 640 € et 2 310 €.', mentions: [], createdAt: at(201), updatedAt: at(201),
      },
      message(channel, 'msg_after', 210, 'Merci, je relance Orange.'),
      {
        ...message(channel, 'ask_2', 220, '@assistant et les relances ?'), mentions: [assistant.id],
        turns: [{ id: 'trn_2', agentId: assistant.id, status: 'running', startedAt: at(220), traceReasoning: true, traceSteps: 2 }],
      },
    ]
    const chat = createMockChat(
      { you, agents: [assistant], channels: [channel], messages, traces: { trn_1: traceDone, trn_2: traceRunning } },
      () => t0 + 230 * 60_000,
    )
    return (
      <ChannelThread
        chat={chat} channel={channel} agents={[assistant]} cards={[]} canDecide onDecide={async () => undefined}
        names={names} you={you} t={chatFrench} pollMs={60_000}
      />
    )
  }
  if (which === 'older') {
    const messages = [...said20, ...said20.slice(0, 10)].map((text, index) =>
      message(compta, `msg_${String(index + 1).padStart(2, '0')}`, 5 + index * 5, text, index % 2 === 0 ? you : sophie))
    const cards = [card(compta, 'apr_old', 11, 'Stéphane relit les factures le vendredi.', 'approved')].map(c => ({ ...c, messageId: 'msg_02' }))
    const chat = createMockChat({ you, agents: [], channels: [compta], messages, firstPage: 12 }, () => t0 + 3_600_000)
    return (
      <ChannelThread
        chat={chat} channel={compta} agents={[]} cards={cards} canDecide onDecide={async () => undefined}
        names={names} you={you} t={chatFrench} pollMs={60_000}
      />
    )
  }
  if (which === 'memory') {
    const chat = createMockChat({
      you, agents: [], channels: [lane, compta, direct],
      memory: [
        { id: 'mem_1', scope: { kind: 'person', id: you }, kind: 'fact', text: 'Je relis les factures le vendredi.', createdBy: you, createdAt: at(5) },
        // An owner's own note: « Effacer » offered, behind its « … » (23/12).
        {
          id: 'mem_2', scope: { kind: 'person', id: you }, kind: 'fact', text: 'Le comité se tient le mardi.', createdBy: you, createdAt: at(6),
          canErase: true,
        },
      ],
    }, () => t0 + 3_600_000)
    return (
      <MemoryScreen
        face={{ ...chat, eraseMemory: async () => undefined }} channels={[lane, compta, direct]} you={you} agents={[]} names={names} title="Mémoire" fallback={<p />} t={chatFrench}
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
