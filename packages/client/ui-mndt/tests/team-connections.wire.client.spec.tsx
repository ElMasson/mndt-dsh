// @vitest-environment jsdom
/**
 * B1 over the wire (C, 09/12): a real HTTP server on 127.0.0.1, and the faces the page receives from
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
const at = '2026-12-09T09:00:00.000Z'
const KEY = 'sk_live_wire-not-to-be-seen'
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
  {
    connector: 'lemlist',
    label: 'Lemlist',
    kind: 'key',
    state: 'connected',
    usable: true,
    account: 'stephane@lemlist',
    at,
    can: { connect: false, disconnect: true },
  },
]

let wire: Wire
let served = true

/** The core on the wire: the reader's connections when served, a key, a disconnection. */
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
  if (!served) return undefined
  if (seen.method === 'GET' && seen.path === '/mndt-api/me/connections')
    return { status: 200, body: { connections: ROWS } }
  if (
    seen.method === 'POST' &&
    seen.path === '/mndt-api/me/connections/qonto/key'
  )
    return { status: 200, body: {} }
  if (
    seen.method === 'DELETE' &&
    seen.path === '/mndt-api/me/connections/lemlist'
  )
    return { status: 200, body: {} }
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

describe('the plugin forwards the connections (index.ts)', () => {
  it('read, connect with a key, disconnect: one request each, method, path and body', async () => {
    const { chat } = pluginFaces()
    expect(await chat.connections?.()).toEqual({ connections: ROWS })
    expect(wire.sent('GET', '/mndt-api/me/connections')).toHaveLength(1)
    await chat.connectKey?.('qonto', KEY)
    expect(
      wire
        .sent('POST', '/mndt-api/me/connections/qonto/key')
        .map(r => r.body),
    ).toEqual([{ key: KEY }])
    await chat.disconnect?.('lemlist')
    expect(
      wire.sent('DELETE', '/mndt-api/me/connections/lemlist'),
    ).toHaveLength(1)
  })

  it('a 404 is a refusal with its code, never a list', async () => {
    served = false
    const { chat } = pluginFaces()
    await expect(chat.connections?.()).rejects.toBeInstanceOf(ChatRefusal)
    await expect(chat.connections?.()).rejects.toMatchObject({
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
  const row = (connector: string): HTMLElement => {
    const found = screen
      .getAllByTestId('connection-row')
      .find(r => r.dataset.connector === connector)
    if (found === undefined) throw new Error(`no row ${connector}`)
    return found
  }

  it('served: the tile, the screen, and a key sent over the wire once', async () => {
    const { api, chat } = pluginFaces()
    render(
      <CollabPage api={api} chat={chat} tc={chatFrench} team={{ names: {} }} />,
    )
    await settings()
    fireEvent.click(
      await screen.findByTestId('settings-connections', {}, { timeout: 5000 }),
    )
    await screen.findAllByTestId('connection-row', {}, { timeout: 5000 })
    fireEvent.click(
      within(row('qonto')).getByRole('button', { name: 'Connecter' }),
    )
    const field = within(screen.getByTestId('connection-key')).getByLabelText(
      /Clé d'API/u,
    )
    fireEvent.input(field, { target: { value: KEY } })
    fireEvent.submit(screen.getByTestId('connection-key'))
    await waitFor(
      () => {
        expect(
          wire.sent('POST', '/mndt-api/me/connections/qonto/key'),
        ).toHaveLength(1)
      },
      { timeout: 5000 },
    )
    expect(
      wire.sent('POST', '/mndt-api/me/connections/qonto/key')[0]?.body,
    ).toEqual({ key: KEY })
  })

  it('a 404 on GET /me/connections: no tile', async () => {
    served = false
    const { api, chat } = pluginFaces()
    render(
      <CollabPage api={api} chat={chat} tc={chatFrench} team={{ names: {} }} />,
    )
    await settings()
    await vi.waitFor(
      () => {
        expect(
          wire.sent('GET', '/mndt-api/me/connections').length,
        ).toBeGreaterThan(0)
      },
      { timeout: 5000 },
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })
    expect(screen.queryByTestId('settings-connections')).toBeNull()
  })
})
