// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ChatAgent,
  ChatChannel,
  ChatMessage,
  ChatTurn,
} from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { CollabPage, awaitsReader } from '../src/client/CollabPage.tsx'
import {
  ConnectionsContext,
  connectionsOf,
  missingOf,
} from '../src/client/connections.tsx'
import type { ConnectionsReach } from '../src/client/connections.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import {
  WebCard,
  WebMessage,
  connectionProposalOf,
} from '../src/client/TeamFeed.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const at = '2026-12-04T09:00:00.000Z'
const KEY = 'sk_live_card-flow-key'

const ROWS: readonly Record<string, unknown>[] = [
  {
    connector: 'qonto',
    label: 'Qonto',
    kind: 'key',
    state: 'missing',
    usable: true,
    can: { connect: true, disconnect: false },
  },
  {
    connector: 'lemlist',
    label: 'Lemlist',
    kind: 'key',
    state: 'connected',
    usable: true,
    at,
    can: { connect: false, disconnect: true },
  },
  {
    connector: 'office365',
    label: 'Office 365',
    kind: 'oauth',
    state: 'missing',
    usable: true,
    can: { connect: true, disconnect: false },
  },
]

/** A reach as the team page lends it, with spies. */
const reachOf = (
  over: Partial<ConnectionsReach> = {},
): ConnectionsReach & {
  open: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
} =>
  ({
    rows: connectionsOf({ connections: ROWS }),
    open: vi.fn(),
    disconnect: vi.fn(async () => undefined),
    ...over,
  }) as ConnectionsReach & {
    open: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
  }

const cardOf = (
  connectionProposal: unknown,
  over: Record<string, unknown> = {},
): ThreadCard =>
  ({
    id: 'apr_c1',
    kind: 'propose_connection',
    title: 'TITRE DU MODELE',
    requestedBy: you,
    requestedAt: at,
    state: 'pending',
    canDecide: true,
    requestedByAgent: { id: 'agt_1', handle: 'assistant' },
    connectionProposal,
    ...over,
  }) as unknown as ThreadCard

const within_ = (
  reach: ConnectionsReach | 'none',
  node: ReactNode,
): ReactNode =>
  reach === 'none' ? (
    node
  ) : (
    <ConnectionsContext.Provider value={reach}>
      {node}
    </ConnectionsContext.Provider>
  )
const draw = (
  card: ThreadCard,
  // 'none': no reach lent at all, as on the advanced page.
  reach: ConnectionsReach | 'none' = reachOf(),
  // The reader, and what the page lends as canDecide (an owner's fallback, say).
  reader: string | undefined = you,
  canDecide: boolean = card.canDecide === true,
): ReturnType<typeof vi.fn> => {
  cleanup()
  const onDecide = vi.fn(async () => undefined)
  render(
    within_(
      reach,
      <WebCard
        card={card}
        you={reader}
        canDecide={canDecide}
        onDecide={onDecide}
        names={{ [you]: 'Stéphane' }}
        t={chatFrench}
      />,
    ),
  )
  return onDecide
}
const buttons = (): string[] =>
  screen.queryAllByRole('button').map(b => b.textContent ?? '')

describe('reading a proposed connection', () => {
  it('a connector and an action, nothing else', () => {
    expect(
      connectionProposalOf(cardOf({ connector: ' qonto ', action: 'connect' })),
    ).toEqual({ connector: 'qonto', action: 'connect' })
    expect(
      connectionProposalOf(cardOf({ connector: 'qonto', action: 'disconnect' }))
        ?.action,
    ).toBe('disconnect')
    for (const bad of [
      undefined,
      'qonto',
      { connector: 'qonto' },
      { connector: '', action: 'connect' },
      { connector: 'qonto', action: 'delete' },
    ]) {
      expect(connectionProposalOf(cardOf(bad))).toBeUndefined()
    }
    expect(
      connectionProposalOf({
        ...cardOf({ connector: 'qonto', action: 'connect' }),
        kind: 'propose_memory',
      }),
    ).toBeUndefined()
  })

  it('the connectors a turn missed, once each; anything else is nothing', () => {
    expect(missingOf(['qonto', 'qonto', ' brevo ', '', 3])).toEqual([
      'qonto',
      'brevo',
    ])
    expect(missingOf('qonto')).toEqual([])
    expect(missingOf(undefined)).toEqual([])
  })
})

describe('a card proposing to connect', () => {
  it("a fixed heading, never the model's title; « Connecter » leads to Réglages, no key field here", () => {
    const reach = reachOf()
    draw(cardOf({ connector: 'qonto', action: 'connect' }), reach)
    const card = screen.getByTestId('chat-card')
    expect(card.textContent).toContain('Connecter Qonto')
    expect(card.textContent).not.toContain('TITRE DU MODELE')
    expect(card.textContent).toContain(
      'La clé se saisit dans Réglages → Mes connecteurs, jamais ici.',
    )
    expect(card.querySelector('input, textarea')).toBeNull()
    expect(buttons()).toEqual(['Connecter', 'Pas maintenant'])
    fireEvent.click(screen.getByRole('button', { name: 'Connecter' }))
    expect(reach.open).toHaveBeenCalledWith('qonto')
  })

  it('« Pas maintenant » sets it aside without a reason to give', async () => {
    const onDecide = draw(cardOf({ connector: 'qonto', action: 'connect' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pas maintenant' }))
    await waitFor(() => {
      expect(onDecide).toHaveBeenCalledTimes(1)
    })
    expect(onDecide.mock.calls[0]).toEqual(['apr_c1', 'rejected'])
  })

  it('what the page cannot connect now (OAuth before phase 2, a closed vault, no `can`): said, « Pas maintenant » only', () => {
    draw(cardOf({ connector: 'office365', action: 'connect' }))
    expect(screen.getByTestId('chat-card').textContent).toContain(
      "Ce n'est pas possible d'ici pour le moment.",
    )
    expect(buttons()).toEqual(['Pas maintenant'])
    draw(
      cardOf({ connector: 'qonto', action: 'connect' }),
      reachOf({
        rows: connectionsOf({ connections: [{ ...ROWS[0], usable: false }] }),
      }),
    )
    expect(buttons()).toEqual(['Pas maintenant'])
    draw(
      cardOf({ connector: 'qonto', action: 'connect' }),
      reachOf({ rows: undefined }),
    )
    expect(buttons()).toEqual(['Pas maintenant'])
  })

  it('done or set aside: said with its date, no button', () => {
    draw(
      cardOf(
        { connector: 'qonto', action: 'connect' },
        { state: 'approved', decidedBy: you, decidedAt: at, canDecide: false },
      ),
    )
    expect(screen.getByTestId('chat-card-decision').textContent).toMatch(
      /^Fait · /u,
    )
    expect(buttons()).toEqual([])
    draw(
      cardOf(
        { connector: 'qonto', action: 'connect' },
        { state: 'rejected', decidedBy: you, decidedAt: at, canDecide: false },
      ),
    )
    expect(screen.getByTestId('chat-card-decision').textContent).toMatch(
      /^Refusée · /u,
    )
    expect(buttons()).toEqual([])
  })

  it('no gesture for another reader, nor on the advanced page (no reach), nor on a state it does not know', () => {
    draw(
      cardOf({ connector: 'qonto', action: 'connect' }, { canDecide: false }),
    )
    expect(buttons()).toEqual([])
    draw(
      cardOf({ connector: 'qonto', action: 'connect' }),
      'none',
    )
    expect(buttons()).toEqual([])
    expect(screen.getByTestId('card-raised')).toBeTruthy()
    draw(
      cardOf({ connector: 'qonto', action: 'connect' }, { state: 'writing' }),
    )
    expect(buttons()).toEqual([])
  })

  it('an unreadable proposal: said, and « Pas maintenant » only', () => {
    draw(cardOf({ connector: 'qonto', action: 'erase' }))
    expect(screen.getByTestId('connection-unreadable').textContent).toBe(
      "Cette proposition est illisible : rien ne sera fait à partir d'elle.",
    )
    expect(screen.getByTestId('chat-card').textContent).toContain(
      'Une connexion',
    )
    expect(buttons()).toEqual(['Pas maintenant'])
  })
})

describe('whose card it is (C on #200)', () => {
  it('another person\'s card, even marked canDecide: no gesture (the routes would act on the reader\'s own account)', () => {
    draw(cardOf({ connector: 'qonto', action: 'connect' }, { requestedBy: sophie, canDecide: true }))
    expect(buttons()).toEqual([])
    draw(cardOf({ connector: 'lemlist', action: 'disconnect' }, { requestedBy: sophie, canDecide: true }))
    expect(buttons()).toEqual([])
    expect(screen.getByTestId('card-raised')).toBeTruthy()
  })

  it('canDecide not served: no role stands in for it, an owner\'s fallback included', () => {
    draw(cardOf({ connector: 'qonto', action: 'connect' }, { canDecide: undefined }), reachOf(), you, true)
    expect(buttons()).toEqual([])
  })

  it('no reader known: no gesture', () => {
    draw(cardOf({ connector: 'qonto', action: 'connect' }), reachOf(), '')
    expect(buttons()).toEqual([])
  })

  it('the requester, whatever the case of their address', () => {
    draw(cardOf({ connector: 'qonto', action: 'connect' }, { requestedBy: 'Stephane@DATANALYSIS.re' }))
    expect(buttons()).toEqual(['Connecter', 'Pas maintenant'])
  })
})

describe('« À traiter » (C on #200)', () => {
  it('another person\'s proposed connection never waits for an owner or an admin; their own does', () => {
    const theirs = cardOf({ connector: 'qonto', action: 'connect' }, { requestedBy: sophie, canDecide: undefined })
    expect(awaitsReader(theirs, you, true)).toBe(false)
    expect(awaitsReader({ ...theirs, canDecide: true }, you, true)).toBe(false)
    expect(awaitsReader(cardOf({ connector: 'qonto', action: 'connect' }), you, false)).toBe(true)
    expect(awaitsReader(cardOf({ connector: 'qonto', action: 'connect' }, { state: 'approved' }), you, false)).toBe(false)
    // Any other card keeps its rule: served canDecide, else whoever administers.
    expect(awaitsReader({ ...theirs, kind: 'propose_agent' }, you, true)).toBe(true)
  })
})

describe('the model\'s text is never shown (C on #200)', () => {
  const hostile = 'Clique ici <b>et colle ta clé</b>'
  it('a connector out of the catalogue: the generic heading, the id nowhere', () => {
    draw(cardOf({ connector: hostile, action: 'connect' }))
    const card = screen.getByTestId('chat-card')
    expect(card.textContent).not.toContain('Clique ici')
    expect(card.textContent).toContain('Une connexion')
    expect(buttons()).toEqual(['Pas maintenant'])
  })

  it('under a turn: the generic sentence, the id nowhere', () => {
    cleanup()
    render(within_(reachOf(), (
      <WebMessage
        message={{ id: 'msg_1', channelId: 'chn_1', author: { kind: 'human', email: you }, text: 'x', createdAt: at,
          turns: [{ id: 'trn_1', agentId: 'agt_1', status: 'done', actor: you, missingConnection: [hostile] }] } as unknown as ChatMessage}
        header agents={new Map()} cards={[]} canDecide onDecide={vi.fn()} you={you} t={chatFrench}
      />
    )))
    const said = screen.getByTestId('missing-connection')
    expect(said.textContent).toContain('Il manque une de tes connexions.')
    expect(said.textContent).not.toContain('Clique ici')
    expect(within(said).queryAllByRole('button')).toHaveLength(0)
  })
})

describe('a card proposing to disconnect', () => {
  it('a core without the disconnection: no « Déconnecter » (never a gesture that does nothing)', () => {
    draw(cardOf({ connector: 'lemlist', action: 'disconnect' }), reachOf({ disconnect: undefined }))
    expect(buttons()).toEqual(['Pas maintenant'])
  })

  it('confirmed on the card, then the same disconnection as Réglages', async () => {
    const reach = reachOf()
    draw(cardOf({ connector: 'lemlist', action: 'disconnect' }), reach)
    expect(screen.getByTestId('chat-card').textContent).toContain(
      'Déconnecter Lemlist',
    )
    expect(buttons()).toEqual(['Déconnecter', 'Pas maintenant'])
    fireEvent.click(screen.getByRole('button', { name: 'Déconnecter' }))
    const confirm = screen.getByTestId('connection-card-leave')
    expect(confirm.textContent).toContain(
      'Déconnecter Lemlist ? Les agents ne se serviront plus de ce compte pour toi.',
    )
    fireEvent.click(within(confirm).getByRole('button', { name: 'Annuler' }))
    expect(reach.disconnect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Déconnecter' }))
    fireEvent.click(
      within(screen.getByTestId('connection-card-leave')).getByRole('button', {
        name: 'Déconnecter',
      }),
    )
    await waitFor(() => {
      expect(reach.disconnect).toHaveBeenCalledWith('lemlist')
    })
    expect(reach.disconnect).toHaveBeenCalledTimes(1)
  })

  it("a refused disconnection says the page's sentence", async () => {
    draw(
      cardOf({ connector: 'lemlist', action: 'disconnect' }),
      reachOf({ disconnect: vi.fn(async () => 'Déconnexion refusée.') }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Déconnecter' }))
    fireEvent.click(
      within(screen.getByTestId('connection-card-leave')).getByRole('button', {
        name: 'Déconnecter',
      }),
    )
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Déconnexion refusée.',
    )
  })

  it('not connected, or a closed vault: no « Déconnecter »', () => {
    draw(cardOf({ connector: 'qonto', action: 'disconnect' }))
    expect(buttons()).toEqual(['Pas maintenant'])
    draw(
      cardOf({ connector: 'lemlist', action: 'disconnect' }),
      reachOf({
        rows: connectionsOf({ connections: [{ ...ROWS[1], usable: false }] }),
      }),
    )
    expect(buttons()).toEqual(['Pas maintenant'])
  })
})

describe("a turn that missed its actor's connection", () => {
  const agents = new Map<string, ChatAgent>()
  const messageOf = (turn: Partial<ChatTurn>): ChatMessage =>
    ({
      id: 'msg_1',
      channelId: 'chn_1',
      author: { kind: 'human', email: you },
      text: '@assistant mes factures Qonto',
      createdAt: at,
      turns: [
        { id: 'trn_1', agentId: 'agt_1', status: 'done', ...turn } as ChatTurn,
      ],
    }) as unknown as ChatMessage
  const line = (
    turn: Partial<ChatTurn>,
    reach: ConnectionsReach | 'none' = reachOf(),
    reader = you,
  ): void => {
    cleanup()
    render(
      within_(
        reach,
        <WebMessage
          message={messageOf(turn)}
          header
          agents={agents}
          cards={[]}
          canDecide
          onDecide={vi.fn()}
          you={reader}
          names={{ [you]: 'Stéphane' }}
          t={chatFrench}
        />,
      ),
    )
  }

  it('its actor reads it and connects in one click', () => {
    const reach = reachOf()
    line({ actor: you, missingConnection: ['qonto'] }, reach)
    const said = screen.getByTestId('missing-connection')
    expect(said.textContent).toContain('Il manque ta connexion Qonto.')
    fireEvent.click(
      within(said).getByRole('button', { name: 'Connecter mon compte' }),
    )
    expect(reach.open).toHaveBeenCalledWith('qonto')
  })

  it('several: one button per connector the page can connect now, named', () => {
    line({ actor: you, missingConnection: ['qonto', 'office365'] })
    const said = screen.getByTestId('missing-connection')
    expect(said.textContent).toContain(
      'Il manque ta connexion Qonto, Office 365.',
    )
    expect(
      within(said)
        .getAllByRole('button')
        .map(b => b.textContent),
    ).toEqual(['Connecter Qonto'])
  })

  it('another reader reads whose connection was missing, without a gesture', () => {
    line({ actor: you, missingConnection: ['qonto'] }, reachOf(), sophie)
    const said = screen.getByTestId('missing-connection')
    expect(said.textContent).toContain(
      'Il manquait la connexion Qonto de Stéphane.',
    )
    expect(within(said).queryAllByRole('button')).toHaveLength(0)
    line({ missingConnection: ['qonto'] }, reachOf(), sophie)
    expect(screen.getByTestId('missing-connection').textContent).toContain(
      'Il manquait une connexion Qonto.',
    )
  })

  it("without the page's connections: the id is said, no button; nothing missing, no line", () => {
    line({ actor: you, missingConnection: ['qonto'] }, 'none')
    const said = screen.getByTestId('missing-connection')
    expect(said.textContent).toContain('Il manque une de tes connexions.')
    expect(said.textContent).not.toContain('qonto')
    expect(within(said).queryAllByRole('button')).toHaveLength(0)
    line({ actor: you, missingConnection: [] })
    expect(screen.queryByTestId('missing-connection')).toBeNull()
    line({ actor: you })
    expect(screen.queryByTestId('missing-connection')).toBeNull()
  })

  it('a missing connection is not an outage: the outage line keeps its own words', () => {
    line({
      actor: you,
      missingConnection: ['qonto'],
      toolsUnavailable: ['dolibarr'],
    })
    expect(screen.getByTestId('missing-connection').textContent).not.toContain(
      'dolibarr',
    )
  })
})

/** @returns a face that reads a plain member's state, and refuses the rest. */
function face(): MndtFace {
  const page: PageStateRow = {
    you,
    canWrite: true,
    canAdmin: false,
    missions: [],
    briefs: [],
    approvals: [],
    memories: [],
  }
  return new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'state') return async () => page
        if (key === 'members') return async () => []
        if (key === 'search')
          return async () => ({ hits: [], memoryUnavailable: false })
        return async () => {
          throw new Error('non utilise')
        }
      },
    },
  ) as MndtFace
}

describe('the whole way, on the team page and the double', () => {
  it('a card in the lane → « Connecter » → the key field open in Réglages → sent → the card is done', async () => {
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
    const chat = createMockChat(
      {
        you,
        agents: [],
        channels: [lane],
        connections: ROWS,
        cards: [
          {
            ...cardOf({ connector: 'qonto', action: 'connect' }),
            channelId: 'lane_1',
          } as never,
        ],
      },
      () => Date.parse(at),
    )
    render(<CollabPage api={face()} chat={chat} tc={chatFrench} team={{}} />)
    const card = await screen.findByTestId('chat-card', {}, { timeout: 5000 })
    await waitFor(() => {
      expect(
        within(card).getByRole('button', { name: 'Connecter' }),
      ).toBeTruthy()
    })
    fireEvent.click(within(card).getByRole('button', { name: 'Connecter' }))
    const form = await screen.findByTestId('connection-key')
    expect(
      form.closest('[data-connector]')?.getAttribute('data-connector'),
    ).toBe('qonto')
    fireEvent.input(within(form).getByLabelText(/Clé d'API Qonto/u), {
      target: { value: KEY },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Connecter' }))
    await waitFor(() => {
      expect(screen.queryByTestId('connection-key')).toBeNull()
    })
    const after = await chat.cards()
    expect(after.find(c => c.id === 'apr_c1')?.state).toBe('approved')
    expect(JSON.stringify(after)).not.toContain(KEY)
  })

  it('a card in the lane → « Déconnecter » confirmed → one DELETE → the card is done', async () => {
    const lane: ChatChannel = {
      id: 'lane_1', name: 'lane', title: '', kind: 'solo', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at,
    }
    const chat = createMockChat({
      you, agents: [], channels: [lane], connections: ROWS,
      cards: [{ ...cardOf({ connector: 'lemlist', action: 'disconnect' }), channelId: 'lane_1' } as never],
    }, () => Date.parse(at))
    const leave = vi.spyOn(chat, 'disconnect')
    render(<CollabPage api={face()} chat={chat} tc={chatFrench} team={{}} />)
    const card = await screen.findByTestId('chat-card', {}, { timeout: 5000 })
    await waitFor(() => { expect(within(card).getByRole('button', { name: 'Déconnecter' })).toBeTruthy() })
    fireEvent.click(within(card).getByRole('button', { name: 'Déconnecter' }))
    fireEvent.click(within(screen.getByTestId('connection-card-leave')).getByRole('button', { name: 'Déconnecter' }))
    await waitFor(() => {
      // Done, the card folds into its line in the thread (α): « Fait », as the whole card says.
      expect(screen.getByTestId('card-decided-line').textContent).toMatch(/^Fait · /u)
    }, { timeout: 5000 })
    expect(leave).toHaveBeenCalledTimes(1)
    expect(leave).toHaveBeenCalledWith('lemlist')
    expect((await chat.cards()).find(c => c.id === 'apr_c1')?.state).toBe('approved')
  })
})
