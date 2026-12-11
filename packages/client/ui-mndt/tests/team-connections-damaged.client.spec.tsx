// @vitest-environment jsdom
/**
 * A1's answers to the security review of #207 (contract of 11/12), on the screen:
 * - §1 `damaged`: a fixed sentence, « Déconnecter » alone (never « Connecter »);
 * - §7 `damaged: true` on the grid: a cell of its own, never « Non connecté »;
 * - §6 `vault-unavailable` on a post: the composer keeps the text, fixed words, no echo;
 * - `decided` on a card's decision: fixed words, never the core's sentence.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import type { ChatChannel } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { CollabPage } from '../src/client/CollabPage.tsx'
import {
  ConnectionsScreen,
  TeamConnectionsScreen,
  connectableHere,
  connectionsOf,
  disconnectableHere,
} from '../src/client/connections.tsx'
import type { ConnectionsFace } from '../src/client/connections.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const at = '2026-12-11T09:00:00.000Z'

/** A damaged row as A1 serves it: both gestures offered by the core, no `at`. */
const DAMAGED = {
  connector: 'qonto',
  label: 'Qonto',
  kind: 'key',
  state: 'damaged',
  usable: true,
  can: { connect: true, disconnect: true },
}
const ROWS = [
  DAMAGED,
  {
    connector: 'lemlist',
    label: 'Lemlist',
    kind: 'key',
    state: 'missing',
    usable: true,
    can: { connect: true, disconnect: false },
  },
]

const row = (connector: string): HTMLElement => {
  const found = screen
    .getAllByTestId('connection-row')
    .find(r => r.dataset.connector === connector)
  if (found === undefined) throw new Error(`no row ${connector}`)
  return found
}
const gestures = (element: HTMLElement): string[] =>
  within(element)
    .queryAllByRole('button')
    .map(b => b.textContent ?? '')

describe('« Mes connecteurs »: a damaged connection (§1)', () => {
  const draw = async (
    rows: readonly Record<string, unknown>[] = ROWS,
  ): Promise<ConnectionsFace> => {
    const face: ConnectionsFace = {
      connections: async () => ({ connections: rows }),
      connectKey: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    }
    render(<ConnectionsScreen face={face} t={chatFrench} />)
    await screen.findAllByTestId('connection-row')
    return face
  }

  it('is read, not left out: its fixed sentence, « Déconnecter » alone, never « Connecter »', async () => {
    await draw()
    expect(row('qonto').dataset.state).toBe('damaged')
    expect(row('qonto').querySelector('p')?.textContent).toBe(
      'Qonto · Connexion endommagée : déconnecte-la pour la nettoyer.',
    )
    expect(gestures(row('qonto'))).toEqual(['Déconnecter'])
  })

  it('« Déconnecter » confirmed cleans it: one call, for this connector', async () => {
    const face = await draw()
    fireEvent.click(
      within(row('qonto')).getByRole('button', { name: 'Déconnecter' }),
    )
    fireEvent.click(
      within(screen.getByTestId('connection-leave')).getByRole('button', {
        name: 'Déconnecter',
      }),
    )
    await waitFor(() => {
      expect(face.disconnect).toHaveBeenCalledTimes(1)
    })
    expect(face.disconnect).toHaveBeenCalledWith('qonto')
    expect(face.connectKey).not.toHaveBeenCalled()
  })

  it('without `can.disconnect`, or with a closed vault: no gesture at all', async () => {
    await draw([{ ...DAMAGED, can: { connect: true, disconnect: false } }])
    expect(gestures(row('qonto'))).toEqual([])
    cleanup()
    await draw([{ ...DAMAGED, usable: false }])
    expect(gestures(row('qonto'))).toEqual([])
    expect(row('qonto').querySelector('p')?.textContent).toBe(
      'Qonto · Momentanément indisponible.',
    )
  })

  it('a card or a turn never offers to connect over it; disconnecting it stays possible', () => {
    const reach = {
      rows: connectionsOf({ connections: ROWS }),
      open: vi.fn(),
      disconnect: vi.fn(async () => undefined),
    }
    expect(connectableHere(reach, 'qonto')).toBeUndefined()
    expect(connectableHere(reach, 'lemlist')?.connector).toBe('lemlist')
    expect(disconnectableHere(reach, 'qonto')?.connector).toBe('qonto')
  })
})

describe('the team grid: a damaged cell (§7)', () => {
  it('a cell of its own, « Endommagée », never « Non connecté »; connected wins over a stray flag', async () => {
    const cells = [
      { member: you, connector: 'qonto', connected: false, damaged: true },
      { member: sophie, connector: 'qonto', connected: false },
      {
        member: sophie,
        connector: 'lemlist',
        connected: true,
        damaged: true,
        at,
      },
    ]
    render(
      <TeamConnectionsScreen
        face={{ teamConnections: async () => ({ connections: cells }) }}
        catalogue={connectionsOf({ connections: ROWS })}
        names={{ [you]: 'Stéphane', [sophie]: 'Sophie' }}
        t={chatFrench}
      />,
    )
    const members = await screen.findAllByTestId('team-connection-member')
    const cell = (who: string, connector: string): HTMLElement => {
      const line = members.find(m => m.textContent?.startsWith(who))
      const found = line?.querySelector<HTMLElement>(
        `td[data-connector="${connector}"]`,
      )
      if (found === null || found === undefined)
        throw new Error(`no cell ${who} ${connector}`)
      return found
    }
    expect(cell('Stéphane', 'qonto').dataset.damaged).toBe('true')
    expect(cell('Stéphane', 'qonto').textContent).toBe('!Endommagée')
    expect(cell('Sophie', 'qonto').textContent).toBe('—Non connecté')
    expect(cell('Sophie', 'qonto').dataset.damaged).toBeUndefined()
    expect(cell('Sophie', 'lemlist').dataset.connected).toBe('true')
    expect(cell('Sophie', 'lemlist').dataset.damaged).toBeUndefined()
  })
})

describe("the composer: the author's keys cannot be opened (503 vault-unavailable)", () => {
  it("keeps the text, says fixed words, and never echoes the text or the core's sentence", async () => {
    const TEXT = 'le chiffre confidentiel du trimestre'
    const channel: ChatChannel = {
      id: 'chn_c',
      name: 'compta',
      title: 'Compta',
      kind: 'team',
      members: [you],
      agents: [],
      connectors: [],
      createdBy: you,
      createdAt: at,
    }
    const chat = createMockChat({ you, agents: [], channels: [channel] }, () =>
      Date.parse(at),
    )
    const post = vi
      .spyOn(chat, 'post')
      .mockRejectedValue(
        new ChatRefusal(
          `keys closed for ${you}: ${TEXT}`,
          503,
          'vault-unavailable',
        ),
      )
    render(
      <ChannelThread
        chat={chat}
        channel={channel}
        agents={[]}
        cards={[]}
        canDecide={false}
        onDecide={vi.fn()}
        t={chatFrench}
        pollMs={10_000}
      />,
    )
    const box = await screen.findByRole('textbox')
    fireEvent.change(box, { target: { value: TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Publier' }))
    const said = await screen.findByRole('alert')
    expect(post).toHaveBeenCalledTimes(1)
    expect(said.textContent).toBe('Momentanément indisponible.')
    expect((box as HTMLTextAreaElement).value).toBe(TEXT)
    expect(said.textContent).not.toContain(TEXT)
  })
})

describe('a card decided meanwhile (409 decided)', () => {
  it("« Pas maintenant » on a card the core has settled: fixed words, never the core's sentence", async () => {
    const lane: ChatChannel = {
      id: 'lane_1',
      name: 'lane',
      title: '',
      kind: 'solo',
      members: [you],
      agents: [],
      connectors: [],
      createdBy: you,
      createdAt: at,
    }
    const card = {
      id: 'apr_c1',
      kind: 'propose_connection',
      title: 'TITRE',
      requestedBy: you,
      requestedAt: at,
      state: 'pending',
      canDecide: true,
      channelId: 'lane_1',
      connectionProposal: { connector: 'lemlist', action: 'connect' },
    } as unknown as ThreadCard
    const chat = createMockChat(
      {
        you,
        agents: [],
        channels: [lane],
        connections: ROWS,
        cards: [card as never],
      },
      () => Date.parse(at),
    )
    const page: PageStateRow = {
      you,
      canWrite: true,
      canAdmin: false,
      missions: [],
      briefs: [],
      approvals: [],
      memories: [],
    }
    const decide = vi.fn(async () => ({
      ok: false,
      status: 409,
      code: 'decided',
      error: 'cette carte est déjà décidée',
    }))
    const api = new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === 'state') return async () => page
          if (key === 'members') return async () => []
          if (key === 'decide') return decide
          if (key === 'search')
            return async () => ({ hits: [], memoryUnavailable: false })
          return async () => {
            throw new Error('non utilise')
          }
        },
      },
    ) as MndtFace
    render(<CollabPage api={api} chat={chat} tc={chatFrench} team={{}} />)
    const shown = await screen.findByTestId('chat-card', {}, { timeout: 5000 })
    fireEvent.click(
      await within(shown).findByRole('button', { name: 'Pas maintenant' }),
    )
    const said = await within(shown).findByRole('alert', {}, { timeout: 5000 })
    expect(decide).toHaveBeenCalledTimes(1)
    expect(said.textContent).toBe('Cette carte a déjà été décidée.')
  }, 20_000)
})
