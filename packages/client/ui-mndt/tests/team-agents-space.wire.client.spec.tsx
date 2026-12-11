// @vitest-environment jsdom
/**
 * B7 over the wire (C, 09/12): a real HTTP server on 127.0.0.1, and the faces the page receives from
 * the real plugin (index.ts), never a face built by the test.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import type { ChatChannel } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import { openWire, pluginFaces } from './wire.ts'
import type { Wire, WireRequest } from './wire.ts'

const you = 'stephane@datanalysis.re'
const at = '2026-12-09T09:00:00.000Z'
const names = { 'sophie@datanalysis.re': 'Sophie' }
const channel = (over: Record<string, unknown>): ChatChannel => ({
  id: 'chn_x', name: 'x', title: '', kind: 'team', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at, ...over,
})
const lane = channel({ id: 'lane_1', name: 'lane', kind: 'solo' })
const compta = channel({ id: 'chn_c', name: 'compta', title: 'Compta' })
// A served title a model could have written: never shown anywhere.
const SERVED_TITLE = 'Le QG des IA'

let wire: Wire
let paused = false

/** The core as the contract says, on the wire: the space, its messages, its pause; the rest 404. */
const core = (seen: WireRequest): { status: number; body: unknown } | undefined => {
  const space = channel({ id: 'chn_agents', name: 'agents', title: SERVED_TITLE, kind: 'agents', paused })
  if (seen.method === 'GET' && seen.path === '/mndt-api/state') {
    return { status: 200, body: { page: { you, canWrite: true, canAdmin: true, role: 'owner', missions: [], briefs: [], approvals: [], memories: [] } } }
  }
  if (seen.method === 'GET' && seen.path === '/mndt-api/channels') return { status: 200, body: { channels: [lane, compta, space] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/agents') return { status: 200, body: { agents: [] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/approvals?state=all') return { status: 200, body: { approvals: [] } }
  if (seen.method === 'GET' && seen.path.startsWith('/mndt-api/channels/') && seen.path.includes('/messages')) {
    return { status: 200, body: { messages: [], cursor: at } }
  }
  if (seen.method === 'GET' && seen.path.startsWith('/mndt-api/search')) {
    // A core that indexed the space anyway: the page shows none of it.
    return { status: 200, body: { hits: [{ id: 'chn_agents', kind: 'channel', label: SERVED_TITLE, detail: 'x' }, { id: 'msg_1', kind: 'message', label: SERVED_TITLE, detail: 'x' }], memoryUnavailable: false } }
  }
  if (seen.method === 'POST' && seen.path === '/mndt-api/channels/chn_agents/pause') {
    paused = true
    return { status: 200, body: {} }
  }
  if (seen.method === 'POST' && seen.path === '/mndt-api/channels/chn_agents/resume') {
    paused = false
    return { status: 200, body: {} }
  }
  return undefined
}

beforeEach(async () => {
  paused = false
  wire = await openWire(core)
  vi.stubGlobal('fetch', wire.fetch)
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await wire.close()
})

describe('the plugin forwards the space gestures (index.ts)', () => {
  it('pause and resume: one request each, POST, the right path, an empty body', async () => {
    const { chat } = pluginFaces()
    expect(typeof chat.pauseChannel).toBe('function')
    expect(typeof chat.resumeChannel).toBe('function')
    await chat.pauseChannel?.('chn_agents')
    expect(wire.sent('POST', '/mndt-api/channels/chn_agents/pause').map(r => r.body)).toEqual([{}])
    await chat.resumeChannel?.('chn_agents')
    expect(wire.sent('POST', '/mndt-api/channels/chn_agents/resume').map(r => r.body)).toEqual([{}])
  })

  it('a 404 is a refusal with its code, never a success', async () => {
    const { chat } = pluginFaces()
    await expect(chat.pauseChannel?.('chn_unknown')).rejects.toBeInstanceOf(ChatRefusal)
    await expect(chat.pauseChannel?.('chn_unknown')).rejects.toMatchObject({ status: 404, code: 'not-found' })
  })
})

describe('the page with the faces index.ts gives it', { timeout: 20_000 }, () => {
  it('the space opens, and its pause goes over the wire once', async () => {
    const { api, chat } = pluginFaces()
    render(<CollabPage api={api} chat={chat} tc={chatFrench} team={{ names }} />)
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    fireEvent.click(await within(rail).findByRole('button', { name: 'Espace des agents' }, { timeout: 5000 }))
    const view = await screen.findByTestId('agents-space')
    expect(within(view).getByRole('heading', { level: 1 }).textContent).toBe('Espace des agents')
    fireEvent.click(within(view).getByTestId('space-gesture'))
    fireEvent.click(within(view).getByRole('button', { name: 'Confirmer la pause' }))
    expect(await screen.findByTestId('space-paused', {}, { timeout: 5000 })).toBeTruthy()
    expect(wire.sent('POST', '/mndt-api/channels/chn_agents/pause')).toHaveLength(1)
    expect(document.body.textContent).not.toContain(SERVED_TITLE)
  })

  it('in no list: the rail channels, the empty lane\'s channel list, the legacy select, the search', async () => {
    const { api, chat } = pluginFaces()
    const team = render(<CollabPage api={api} chat={chat} tc={chatFrench} team={{ names }} />)
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    await within(rail).findByRole('button', { name: 'Espace des agents' }, { timeout: 5000 })
    // The rail's channels and the lane's welcome (its list of team channels): Compta only.
    expect(within(rail).getByTestId('rail-channels').textContent).toBe('# Compta')
    expect(document.body.textContent).not.toContain(SERVED_TITLE)
    expect(document.body.textContent).not.toContain('# agents')
    team.unmount()

    // The page without the team frame (the DSH mount): its channel select, and its search.
    const legacy = render(<CollabPage api={api} chat={chat} tc={chatFrench} />)
    await waitFor(() => {
      expect(legacy.container.querySelectorAll('option[value^="chat:"]').length).toBeGreaterThan(0)
    }, { timeout: 5000 })
    const values = [...legacy.container.querySelectorAll('option[value^="chat:"]')].map(o => o.getAttribute('value'))
    // The page draws its select more than once (wide and narrow): every one lists the lane and Compta only.
    expect([...new Set(values)]).toEqual(['chat:lane_1', 'chat:chn_c'])
    const open = legacy.container.querySelector<HTMLButtonElement>('.mndt-search-open')
    expect(open).not.toBeNull()
    fireEvent.click(open as HTMLButtonElement)
    fireEvent.change(legacy.container.querySelector('.mndt-search-input') as HTMLInputElement, { target: { value: 'QG' } })
    await waitFor(() => { expect(wire.requests.some(r => r.path.startsWith('/mndt-api/search'))).toBe(true) }, { timeout: 5000 })
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    expect(legacy.container.textContent).not.toContain(SERVED_TITLE)
  })
})
