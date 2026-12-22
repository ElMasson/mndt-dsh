// @vitest-environment jsdom
/**
 * A1's answers to the security review of #207 (contract of 11/12), on the screen:
 * - §1 `damaged`: a fixed sentence, « Reconnecter » and « Déconnecter » as the core offers them;
 * - §7 `damaged: true` on the grid: a cell of its own, never « Non connecté »;
 * - §6 `vault-unavailable` on a post: the composer keeps the text, fixed words, no echo;
 * - `decided` on a card's decision: fixed words, never the core's sentence;
 * - 413 `message-too-long` on a post (#207 at 8396ba1530): the composer keeps the text, « Message trop long. ».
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

  it('is read, not left out: its fixed sentence, « Reconnecter » and « Déconnecter » as the core offers them', async () => {
    await draw()
    expect(row('qonto').dataset.state).toBe('damaged')
    expect(row('qonto').querySelector('p')?.textContent).toBe('Qonto · Connexion endommagée.')
    expect(gestures(row('qonto'))).toEqual(['Reconnecter', 'Déconnecter'])
  })

  it('« Reconnecter » opens the key field; the new key replaces the file: one call, for this connector', async () => {
    const face = await draw()
    fireEvent.click(within(row('qonto')).getByRole('button', { name: 'Reconnecter' }))
    const form = screen.getByTestId('connection-key')
    fireEvent.input(within(form).getByLabelText(/Clé d'API/u), { target: { value: 'sk_live_replacement-key' } })
    fireEvent.submit(form)
    await waitFor(() => { expect(face.connectKey).toHaveBeenCalledTimes(1) })
    expect(face.connectKey).toHaveBeenCalledWith('qonto', 'sk_live_replacement-key')
    expect(face.disconnect).not.toHaveBeenCalled()
  })

  it('« Déconnecter » confirmed cleans it: one call, for this connector', async () => {
    const face = await draw()
    fireEvent.click(within(row('qonto')).getByRole('button', { name: 'Déconnecter' }))
    fireEvent.click(within(screen.getByTestId('connection-leave')).getByRole('button', { name: 'Déconnecter' }))
    await waitFor(() => { expect(face.disconnect).toHaveBeenCalledTimes(1) })
    expect(face.disconnect).toHaveBeenCalledWith('qonto')
    expect(face.connectKey).not.toHaveBeenCalled()
  })

  it('each gesture only where the core offers it; a closed vault: none at all', async () => {
    await draw([{ ...DAMAGED, can: { connect: true, disconnect: false } }])
    expect(gestures(row('qonto'))).toEqual(['Reconnecter'])
    cleanup()
    await draw([{ ...DAMAGED, can: { connect: false, disconnect: true } }])
    expect(gestures(row('qonto'))).toEqual(['Déconnecter'])
    cleanup()
    await draw([{ ...DAMAGED, usable: false }])
    expect(gestures(row('qonto'))).toEqual([])
    expect(row('qonto').querySelector('p')?.textContent).toBe('Qonto · Momentanément indisponible.')
  })

  it('a card or a turn may lead to the key field where the core offers it; disconnecting stays possible', () => {
    const reach = { rows: connectionsOf({ connections: ROWS }), open: vi.fn(), disconnect: vi.fn(async () => undefined) }
    expect(connectableHere(reach, 'qonto')?.connector).toBe('qonto')
    expect(disconnectableHere(reach, 'qonto')?.connector).toBe('qonto')
    const closed = { ...reach, rows: connectionsOf({ connections: [{ ...DAMAGED, usable: false }] }) }
    expect(connectableHere(closed, 'qonto')).toBeUndefined()
    expect(disconnectableHere(closed, 'qonto')).toBeUndefined()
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
    expect(said.textContent).toBe('Tes connexions personnelles sont momentanément indisponibles. Réessaie dans un instant.')
    expect((box as HTMLTextAreaElement).value).toBe(TEXT)
    expect(said.textContent).not.toContain(TEXT)
  })
})

describe('the composer: a message over the core\'s bound (413 message-too-long)', () => {
  it('keeps the text, says « Message trop long. », and never echoes the text or the core\'s sentence', async () => {
    const TEXT = `le rapport collé ${'x'.repeat(200)}`
    const channel: ChatChannel = {
      id: 'chn_c', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at,
    }
    const chat = createMockChat({ you, agents: [], channels: [channel] }, () => Date.parse(at))
    const post = vi.spyOn(chat, 'post').mockRejectedValue(new ChatRefusal(`message over 64 KiB: ${TEXT}`, 413, 'message-too-long'))
    render(
      <ChannelThread
        chat={chat} channel={channel} agents={[]} cards={[]} canDecide={false} onDecide={vi.fn()} t={chatFrench} pollMs={10_000}
      />,
    )
    const box = await screen.findByRole('textbox')
    fireEvent.change(box, { target: { value: TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Publier' }))
    const said = await screen.findByRole('alert')
    expect(post).toHaveBeenCalledTimes(1)
    expect(said.textContent).toBe('Message trop long.')
    expect((box as HTMLTextAreaElement).value).toBe(TEXT)
    expect(said.textContent).not.toContain('64 KiB')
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

describe('« Mes connecteurs »: after a vault key rotation, and a refused DELETE (#207 at 3e65374062)', () => {
  const CONNECTED = {
    connector: 'lemlist', label: 'Lemlist', kind: 'key', state: 'connected', usable: true,
    can: { connect: true, disconnect: true },
  }

  it('a `locked` row is read: « Momentanément indisponible. », no gesture, even with every `can` served', async () => {
    const rows = [{ ...DAMAGED, state: 'locked', usable: false }, { ...DAMAGED, connector: 'pennylane', label: 'Pennylane', state: 'locked' }]
    const face: ConnectionsFace = { connections: async () => ({ connections: rows }), connectKey: vi.fn(), disconnect: vi.fn() }
    render(<ConnectionsScreen face={face} t={chatFrench} />)
    await screen.findAllByTestId('connection-row')
    for (const name of ['qonto', 'pennylane']) {
      expect(row(name).dataset.state).toBe('locked')
      expect(gestures(row(name))).toEqual([])
    }
    expect(row('qonto').querySelector('p')?.textContent).toBe('Qonto · Momentanément indisponible.')
    expect(row('pennylane').querySelector('p')?.textContent).toBe('Pennylane · Momentanément indisponible.')
    const reach = { rows: connectionsOf({ connections: rows }), open: vi.fn(), disconnect: vi.fn(async () => undefined) }
    expect(connectableHere(reach, 'pennylane')).toBeUndefined()
    expect(disconnectableHere(reach, 'pennylane')).toBeUndefined()
  })

  it('a DELETE refused with a 500 without a code: the generic refusal, and the row kept as it was', async () => {
    let reads = 0
    const face: ConnectionsFace = {
      connections: async () => {
        reads += 1
        if (reads > 1) throw new ChatRefusal('down', 500)
        return { connections: [CONNECTED] }
      },
      connectKey: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => { throw new ChatRefusal('internal', 500) }),
    }
    render(<ConnectionsScreen face={face} t={chatFrench} />)
    await screen.findAllByTestId('connection-row')
    fireEvent.click(within(row('lemlist')).getByRole('button', { name: 'Déconnecter' }))
    fireEvent.click(within(screen.getByTestId('connection-leave')).getByRole('button', { name: 'Déconnecter' }))
    const said = await within(row('lemlist')).findByRole('alert')
    expect(said.textContent).toBe('Déconnexion refusée.')
    expect(face.disconnect).toHaveBeenCalledTimes(1)
    expect(row('lemlist').dataset.state).toBe('connected')
    expect(gestures(row('lemlist'))).toContain('Déconnecter')
    expect(screen.queryByText('internal')).toBeNull()
    expect(reads).toBe(1)
  })
})

describe('a role changed since its proposal (409 role-changed, contrat-roles-coeur §3)', () => {
  for (const [code, said] of [
    ['role-changed', 'Le rôle a changé depuis cette proposition : redemande-la.'],
    // C on #211: the skills' conflicts keep their own words, not the generic refusal.
    ['too-many-skills', 'Un agent lit trois compétences au plus.'],
    ['skill-changed', 'Cette compétence a été modifiée entre-temps : relisez-la avant de la changer.'],
  ] as const) {
    it(`the core's 409 ${code}: fixed words, never the core's sentence`, async () => {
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
        code,
        error: 'role rol_cso is at version 3, not 2',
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
      const alert = await within(shown).findByRole('alert', {}, { timeout: 5000 })
      expect(decide).toHaveBeenCalledTimes(1)
      expect(alert.textContent).toBe(said)
    }, 20_000)
  }
})

describe('a direct: an agent outside what every participant may use (agent-not-callable, contrat-directs-coeur §1)', () => {
  it('keeps the text, says it in fixed words, and never echoes the core\'s sentence', async () => {
    const TEXT = '@agt_x relis ce devis'
    const channel: ChatChannel = {
      id: 'chn_c', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at,
    }
    const chat = createMockChat({ you, agents: [], channels: [channel] }, () => Date.parse(at))
    const post = vi.spyOn(chat, 'post').mockRejectedValue(new ChatRefusal('agt_x is not callable by sophie@datanalysis.re', 400, 'agent-not-callable'))
    render(
      <ChannelThread
        chat={chat} channel={channel} agents={[]} cards={[]} canDecide={false} onDecide={vi.fn()} t={chatFrench} pollMs={10_000}
      />,
    )
    const box = await screen.findByRole('textbox')
    fireEvent.change(box, { target: { value: TEXT } })
    fireEvent.click(screen.getByRole('button', { name: 'Publier' }))
    const said = await screen.findByRole('alert')
    expect(post).toHaveBeenCalledTimes(1)
    expect(said.textContent).toBe('Cet agent ne peut pas être appelé dans cette conversation.')
    expect((box as HTMLTextAreaElement).value).toBe(TEXT)
    expect(said.textContent).not.toContain('agt_x')
  })
})
