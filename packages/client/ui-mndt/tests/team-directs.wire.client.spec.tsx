// @vitest-environment jsdom
/**
 * B5 over the wire (C, 09/12): a real HTTP server on 127.0.0.1, and the faces the page receives from
 * the real plugin (index.ts), never a face built by the test.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import { openWire, pluginFaces } from './wire.ts'
import type { Wire, WireRequest } from './wire.ts'

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const at = '2026-12-09T09:00:00.000Z'
const names = { [sophie]: 'Sophie' }
const channel = (over: Record<string, unknown>): Record<string, unknown> => ({
  id: 'chn_x',
  name: 'x',
  title: '',
  kind: 'team',
  members: [you],
  agents: [],
  connectors: [],
  createdBy: you,
  createdAt: at,
  ...over,
})
const lane = channel({ id: 'lane_1', name: 'lane', kind: 'solo' })
const direct = channel({
  id: 'chn_d',
  name: 'd1',
  kind: 'direct',
  members: [you, sophie],
})

let wire: Wire
let directsServed = true

/** The core on the wire: the channels (a direct among them), and the directs' routes when served. */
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
    // The core's final shape (integ, api.ts writesOn): a direct is served with every gesture false.
    return { status: 200, body: { channels: [lane, { ...direct, can: { context: false, coordination: false } }] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/agents')
    return { status: 200, body: { agents: [] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/approvals?state=all')
    return { status: 200, body: { approvals: [] } }
  if (
    seen.method === 'GET' &&
    seen.path.startsWith('/mndt-api/channels/lane_1/messages')
  )
    return { status: 200, body: { messages: [], cursor: at } }
  if (seen.method === 'GET' && seen.path.startsWith('/mndt-api/channels/chn_d/messages'))
    return { status: 200, body: { messages: [], cursor: at } }
  if (!directsServed) return undefined
  if (seen.method === 'GET' && seen.path === '/mndt-api/directs/limits')
    return { status: 200, body: { maxMembers: 4 } }
  if (seen.method === 'POST' && seen.path === '/mndt-api/directs')
    return { status: 200, body: { channel: direct } }
  if (seen.method === 'POST' && seen.path === '/mndt-api/channels/chn_d/leave')
    return { status: 200, body: {} }
  return undefined
}

beforeEach(async () => {
  directsServed = true
  wire = await openWire(core)
  vi.stubGlobal('fetch', wire.fetch)
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await wire.close()
})

describe('the plugin forwards the directs (index.ts)', () => {
  it('open, limits, leave: one request each, method, path and body', async () => {
    const { chat } = pluginFaces()
    expect((await chat.openDirect?.([sophie]))?.id).toBe('chn_d')
    expect(wire.sent('POST', '/mndt-api/directs').map(r => r.body)).toEqual([
      { members: [sophie] },
    ])
    expect(await chat.directLimits?.()).toEqual({ maxMembers: 4 })
    expect(wire.sent('GET', '/mndt-api/directs/limits')).toHaveLength(1)
    await chat.leaveChannel?.('chn_d')
    expect(
      wire.sent('POST', '/mndt-api/channels/chn_d/leave').map(r => r.body),
    ).toEqual([{}])
  })

  it('a 404 is a refusal with its code, never a limit', async () => {
    directsServed = false
    const { chat } = pluginFaces()
    await expect(chat.directLimits?.()).rejects.toBeInstanceOf(ChatRefusal)
    await expect(chat.directLimits?.()).rejects.toMatchObject({
      status: 404,
      code: 'not-found',
    })
  })
})

describe('the page with the faces index.ts gives it', { timeout: 20_000 }, () => {
  it('served: the section, « Nouveau message », and the direct listed by its people', async () => {
    const { api, chat } = pluginFaces()
    render(
      <CollabPage api={api} chat={chat} tc={chatFrench} team={{ names }} />,
    )
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    expect(
      await within(rail).findByRole(
        'button',
        { name: 'Nouveau message' },
        { timeout: 5000 },
      ),
    ).toBeTruthy()
    expect(
      within(await within(rail).findByTestId('rail-directs', {}, { timeout: 5000 })).getByRole('button')
        .textContent,
    ).toContain('Sophie')
  })

  it('a direct served with `can` false (the core\'s shape): no context, no coordination, no gesture to write them', async () => {
    const { api, chat } = pluginFaces()
    render(<CollabPage api={api} chat={chat} tc={chatFrench} team={{ names }} />)
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    const directs = await within(rail).findByTestId('rail-directs', {}, { timeout: 5000 })
    fireEvent.click(within(directs).getByRole('button'))
    expect(await screen.findByTestId('chat-empty', {}, { timeout: 5000 })).toBeTruthy()
    expect(screen.queryByRole('complementary', { name: 'Contexte du canal' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Modifier/u })).toBeNull()
    expect(screen.queryByRole('button', { name: 'L\'écrire' })).toBeNull()
  })

  it('a 404 on GET /directs/limits: no section, and the direct served anyway appears nowhere', async () => {
    directsServed = false
    const { api, chat } = pluginFaces()
    render(
      <CollabPage api={api} chat={chat} tc={chatFrench} team={{ names }} />,
    )
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    await vi.waitFor(
      () => {
        expect(
          wire.sent('GET', '/mndt-api/directs/limits').length,
        ).toBeGreaterThan(0)
      },
      { timeout: 5000 },
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })
    expect(within(rail).queryByTestId('rail-directs-head')).toBeNull()
    expect(screen.queryByText('Sophie')).toBeNull()
  })
})
