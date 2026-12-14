// @vitest-environment jsdom
/**
 * B3 over the wire (C, 09/12): a real HTTP server on 127.0.0.1, and the faces the page receives from
 * the real plugin (index.ts), never a face built by the test.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import { openWire, pluginFaces } from './wire.ts'
import type { Wire, WireRequest } from './wire.ts'

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const at = '2026-12-09T09:00:00.000Z'
const lane = {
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
const ROWS = [
  {
    connector: 'qonto',
    label: 'Qonto',
    kind: 'key',
    state: 'missing',
    usable: true,
    can: { connect: true, disconnect: false },
  },
]
const CELLS = [
  { member: you, connector: 'qonto', connected: false },
  { member: sophie, connector: 'qonto', connected: true, at },
]

let wire: Wire
let served = true

/** The core on the wire: the reader's catalogue, and the team grid when served. */
const core = (
  seen: WireRequest,
): { status: number; body: unknown } | undefined => {
  if (seen.method === 'GET' && seen.path === '/mndt-api/state') {
    return {
      status: 200,
      body: {
        page: {
          you,
          canWrite: true,
          canAdmin: true,
          role: 'owner',
          missions: [],
          briefs: [],
          approvals: [],
          memories: [],
        },
      },
    }
  }
  if (seen.method === 'GET' && seen.path === '/mndt-api/channels')
    return { status: 200, body: { channels: [lane] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/agents')
    return { status: 200, body: { agents: [] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/approvals?state=all')
    return { status: 200, body: { approvals: [] } }
  if (
    seen.method === 'GET' &&
    seen.path.startsWith('/mndt-api/channels/lane_1/messages')
  )
    return { status: 200, body: { messages: [], cursor: at } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/me/connections')
    return { status: 200, body: { connections: ROWS } }
  if (served && seen.method === 'GET' && seen.path === '/mndt-api/connections')
    return { status: 200, body: { connections: CELLS } }
  return undefined
}

beforeEach(async () => {
  served = true
  wire = await openWire(core)
  vi.stubGlobal('fetch', wire.fetch)
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await wire.close()
})

describe('the plugin forwards the team connections (index.ts)', () => {
  it('the grid: one request, GET /connections, read as served', async () => {
    const { chat } = pluginFaces()
    expect(await chat.teamConnections?.()).toEqual({ connections: CELLS })
    expect(wire.sent('GET', '/mndt-api/connections')).toHaveLength(1)
  })

  it('a 404 is a refusal with its code, never a grid', async () => {
    served = false
    const { chat } = pluginFaces()
    await expect(chat.teamConnections?.()).rejects.toBeInstanceOf(ChatRefusal)
    await expect(chat.teamConnections?.()).rejects.toMatchObject({
      status: 404,
      code: 'not-found',
    })
  })
})

describe('the page with the faces index.ts gives it', { timeout: 20_000 }, () => {
  const settings = async (): Promise<void> => {
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    fireEvent.click(await within(rail).findByRole('button', { name: 'Réglages' }, { timeout: 5000 }))
    await screen.findByTestId('team-settings')
  }

  it("served: the tile opens the grid, with Sophie's row", async () => {
    const { api, chat } = pluginFaces()
    render(
      <CollabPage
        api={api}
        chat={chat}
        tc={chatFrench}
        team={{ names: { [sophie]: 'Sophie' } }}
      />,
    )
    await settings()
    fireEvent.click(
      await screen.findByTestId(
        'settings-team-connections',
        {},
        { timeout: 5000 },
      ),
    )
    const grid = await screen.findByTestId(
      'team-connections-grid',
      {},
      { timeout: 5000 },
    )
    await waitFor(
      () => {
        expect(
          within(grid)
            .getAllByTestId('team-connection-member')
            .map(r => r.textContent)
            .join(' '),
        ).toContain('Sophie')
      },
      { timeout: 5000 },
    )
  })

  it('a 404 on GET /connections: no tile', async () => {
    served = false
    const { api, chat } = pluginFaces()
    render(
      <CollabPage api={api} chat={chat} tc={chatFrench} team={{ names: {} }} />,
    )
    await settings()
    await vi.waitFor(
      () => {
        expect(
          wire.sent('GET', '/mndt-api/connections').length,
        ).toBeGreaterThan(0)
      },
      { timeout: 5000 },
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })
    expect(screen.queryByTestId('settings-team-connections')).toBeNull()
  })
})
