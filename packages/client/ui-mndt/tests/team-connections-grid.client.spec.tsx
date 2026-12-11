// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import type { ChatChannel } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import {
  TeamConnectionsScreen,
  connectionsOf,
  teamConnectionsOf,
} from '../src/client/connections.tsx'
import type { TeamConnectionsFace } from '../src/client/connections.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const at = '2026-12-04T09:00:00.000Z'

const CATALOGUE = connectionsOf({
  connections: [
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
      can: { connect: false, disconnect: true },
    },
  ],
})
const CELLS: readonly Record<string, unknown>[] = [
  { member: you, connector: 'qonto', connected: false },
  { member: you, connector: 'lemlist', connected: true, at },
  {
    member: sophie,
    connector: 'qonto',
    connected: true,
    at,
    account: 'sophie@qonto',
    key: 'sk_live_SHOULD_NEVER_SHOW',
  },
]

const draw = async (
  face: TeamConnectionsFace,
  // 'none': the reader's catalogue could not be read.
  catalogue: typeof CATALOGUE | 'none' = CATALOGUE,
): Promise<void> => {
  cleanup()
  render(
    <TeamConnectionsScreen
      face={face}
      catalogue={catalogue === 'none' ? undefined : catalogue}
      names={{ [sophie]: 'Sophie' }}
      t={chatFrench}
    />,
  )
  await waitFor(() => {
    expect(screen.queryByText('Chargement…')).toBeNull()
  })
}
const faceOf = (
  cells: unknown = { connections: CELLS },
): TeamConnectionsFace => ({ teamConnections: async () => cells })
const cell = (name: string, connector: string): HTMLElement => {
  // Found by the name the row shows: the member's address is in no attribute.
  const row = screen.getAllByTestId('team-connection-member').find(r => r.querySelector('th')?.textContent === name)
  if (row === undefined) throw new Error(`no row ${name}`)
  const found = row.querySelector<HTMLElement>(`td[data-connector="${connector}"]`)
  if (found === null) throw new Error(`no cell ${name} × ${connector}`)
  return found
}

describe("reading the team's grid, defensively", () => {
  it('who and what only: any other field (an account, a value) is left out', () => {
    const read = teamConnectionsOf({ connections: CELLS })
    expect(read).toHaveLength(3)
    expect(JSON.stringify(read)).not.toContain('sophie@qonto')
    expect(JSON.stringify(read)).not.toContain('sk_live')
  })

  it('an unreadable row is dropped; connected absent is no; anything but a list is unreadable', () => {
    expect(
      teamConnectionsOf({
        connections: [
          { member: you },
          { connector: 'qonto' },
          3,
          { member: you, connector: 'qonto' },
        ],
      }),
    ).toEqual([
      { member: you, connector: 'qonto', connected: false, damaged: false, at: undefined },
    ])
    expect(
      teamConnectionsOf({
        connections: [{ member: you, connector: 'qonto', connected: 'yes' }],
      })?.[0]?.connected,
    ).toBe(false)
    expect(teamConnectionsOf({})).toBeUndefined()
    expect(teamConnectionsOf(undefined)).toBeUndefined()
  })
})

describe("Connexions de l'équipe", () => {
  it("a grid member × connector, ✓ or —, under the catalogue's labels", async () => {
    await draw(faceOf())
    const grid = screen.getByTestId('team-connections-grid')
    expect(
      within(grid)
        .getAllByRole('columnheader')
        .map(h => h.textContent),
    ).toEqual(['Membre', 'Qonto', 'Lemlist'])
    expect(cell('stephane', 'lemlist').getAttribute('data-connected')).toBe('true')
    expect(cell('stephane', 'lemlist').textContent).toContain('Connecté depuis le')
    expect(cell('stephane', 'qonto').getAttribute('data-connected')).toBe('false')
    expect(cell('stephane', 'qonto').textContent).toContain('Non connecté')
    // A member with no row for a connector: not connected, said, never guessed.
    expect(cell('Sophie', 'lemlist').getAttribute('data-connected')).toBe(
      'false',
    )
    expect(within(grid).getByText('Sophie')).toBeTruthy()
  })

  it('no account, no value, no gesture', async () => {
    await draw(faceOf())
    const grid = screen.getByTestId('team-connections-grid')
    expect(grid.textContent).not.toContain('sophie@qonto')
    expect(grid.textContent).not.toContain('sk_live')
    // Attributes too: no account, no value, no address anywhere in the markup.
    expect(document.body.innerHTML).not.toContain('sophie@qonto')
    expect(document.body.innerHTML).not.toContain('sk_live')
    expect(document.body.innerHTML).not.toContain(sophie)
    expect(document.body.innerHTML).not.toContain(you)
    expect(within(grid).queryAllByRole('button')).toHaveLength(0)
    expect(grid.querySelector('input, textarea, select, a')).toBeNull()
  })

  it("a connector out of the reader's catalogue: no column, its id nowhere", async () => {
    await draw(
      faceOf({
        connections: [
          ...CELLS,
          { member: sophie, connector: 'Colle ta clé ici', connected: true },
        ],
      }),
    )
    const grid = screen.getByTestId('team-connections-grid')
    expect(grid.textContent).not.toContain('Colle ta clé ici')
    expect(within(grid).getAllByRole('columnheader')).toHaveLength(3)
  })

  it('unreadable (not a list, a refusal, no route, no catalogue): said, never an empty grid', async () => {
    for (const face of [
      faceOf({ rows: [] }),
      {
        teamConnections: async () => {
          throw new ChatRefusal('x', 500)
        },
      },
      {},
    ] as TeamConnectionsFace[]) {
      await draw(face)
      expect(screen.getByRole('alert').textContent).toBe(
        "Les connexions de l'équipe n'ont pas pu être lues.",
      )
      expect(screen.queryByRole('table')).toBeNull()
    }
    await draw(faceOf(), 'none')
    expect(screen.getByRole('alert').textContent).toBe(
      "Les connexions de l'équipe n'ont pas pu être lues.",
    )
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('nobody listed: said', async () => {
    await draw(faceOf({ connections: [] }))
    expect(
      screen.getByText("Aucune connexion à afficher pour l'instant."),
    ).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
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

describe('the tile in Réglages', () => {
  const lane: ChatChannel = {
    id: 'lane_1', name: 'lane', title: '', kind: 'solo', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at,
  }
  const rows = [
    { connector: 'qonto', label: 'Qonto', kind: 'key', state: 'missing', usable: true, can: { connect: true, disconnect: false } },
  ]
  const settings = async (seed: Parameters<typeof createMockChat>[0]): Promise<void> => {
    cleanup()
    render(<CollabPage api={face()} chat={createMockChat(seed, () => Date.parse(at))} tc={chatFrench} team={{}} />)
    const nav = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    fireEvent.click(within(nav).getByRole('button', { name: 'Réglages' }))
    await screen.findByTestId('team-settings')
    // « Mes connecteurs » shows once the reader's rows are read: the page has probed by then.
    await screen.findByTestId('settings-connections', {}, { timeout: 5000 })
  }

  it('served to this reader: the tile, then the grid', async () => {
    await settings({
      you, agents: [], channels: [lane], connections: rows, teamConnections: [{ member: sophie, connector: 'qonto', connected: true }],
    })
    fireEvent.click(await screen.findByTestId('settings-team-connections'))
    const grid = await screen.findByTestId('team-connections-grid')
    await waitFor(() => {
      expect(within(grid).getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Membre', 'Qonto'])
    })
  })

  it('not served (a member without rights.write: refused, or no route): no tile', async () => {
    await settings({ you, agents: [], channels: [lane], connections: rows })
    expect(screen.queryByTestId('settings-team-connections')).toBeNull()
  })
})
