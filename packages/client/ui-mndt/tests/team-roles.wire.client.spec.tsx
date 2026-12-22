// @vitest-environment jsdom
/**
 * B6 over the wire (C, 09/12): a real HTTP server on 127.0.0.1, and the faces the page receives from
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
const at = '2026-12-09T09:00:00.000Z'
const lane = { id: 'lane_1', name: 'lane', title: '', kind: 'solo', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at }
const role = {
  id: 'rol_cso',
  name: 'CSO',
  reads: { scopes: ['company'], entities: ['deal'] },
  tone: 'Direct, chiffré.',
  detail: 'Une page au plus.',
  cards: ['propose_memory'],
  proactive: null,
  agents: [],
  version: 2,
}

let wire: Wire
let rolesServed = true

/** The core on the wire: the roles when served, a template, its proposal; the rest 404. */
const core = (seen: WireRequest): { status: number; body: unknown } | undefined => {
  if (seen.method === 'GET' && seen.path === '/mndt-api/state') {
    return { status: 200, body: { page: { you, canWrite: true, canAdmin: true, role: 'owner', missions: [], briefs: [], approvals: [], memories: [] } } }
  }
  if (seen.method === 'GET' && seen.path === '/mndt-api/channels') return { status: 200, body: { channels: [lane] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/agents') return { status: 200, body: { agents: [] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/approvals?state=all') return { status: 200, body: { approvals: [] } }
  if (seen.method === 'GET' && seen.path.startsWith('/mndt-api/channels/lane_1/messages')) return { status: 200, body: { messages: [], cursor: at } }
  if (!rolesServed) return undefined
  if (seen.method === 'GET' && seen.path === '/mndt-api/roles') return { status: 200, body: { roles: [role] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/roles/templates') return { status: 200, body: { templates: [{ id: 'tpl_cmo', name: 'CMO' }] } }
  if (seen.method === 'POST' && seen.path === '/mndt-api/roles/templates/tpl_cmo/propose') return { status: 201, body: {} }
  return undefined
}

beforeEach(async () => {
  rolesServed = true
  wire = await openWire(core)
  vi.stubGlobal('fetch', wire.fetch)
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await wire.close()
})

describe('the plugin forwards the roles (index.ts)', () => {
  it('roles, templates, a template proposed: one request each, method, path and body', async () => {
    const { chat } = pluginFaces()
    expect(await chat.roles?.()).toEqual({ roles: [role] })
    expect(wire.sent('GET', '/mndt-api/roles')).toHaveLength(1)
    expect(await chat.roleTemplates?.()).toEqual({ templates: [{ id: 'tpl_cmo', name: 'CMO' }] })
    expect(wire.sent('GET', '/mndt-api/roles/templates')).toHaveLength(1)
    await chat.proposeRoleTemplate?.('tpl_cmo')
    expect(wire.sent('POST', '/mndt-api/roles/templates/tpl_cmo/propose').map(r => r.body)).toEqual([{}])
  })

  it('a 404 is a refusal with its code, never a catalogue', async () => {
    rolesServed = false
    const { chat } = pluginFaces()
    await expect(chat.roles?.()).rejects.toBeInstanceOf(ChatRefusal)
    await expect(chat.roles?.()).rejects.toMatchObject({ status: 404, code: 'not-found' })
  })
})

describe('the page with the faces index.ts gives it', { timeout: 20_000 }, () => {
  const settings = async (): Promise<void> => {
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    fireEvent.click(await within(rail).findByRole('button', { name: 'Réglages' }, { timeout: 5000 }))
    await screen.findByTestId('team-settings', {}, { timeout: 5000 })
  }

  it('served: the tile, the role, and a template proposed over the wire once', async () => {
    const { api, chat } = pluginFaces()
    render(<CollabPage api={api} chat={chat} tc={chatFrench} team={{ names: {} }} />)
    await settings()
    fireEvent.click(await screen.findByTestId('settings-roles', {}, { timeout: 5000 }))
    expect((await screen.findByTestId('role-tile')).textContent).toContain('CSO')
    fireEvent.click(await screen.findByRole('button', { name: /CMO/u }))
    await screen.findByTestId('role-template-said', {}, { timeout: 5000 })
    expect(wire.sent('POST', '/mndt-api/roles/templates/tpl_cmo/propose')).toHaveLength(1)
  })

  it('a 404 on GET /roles: no tile', async () => {
    rolesServed = false
    const { api, chat } = pluginFaces()
    render(<CollabPage api={api} chat={chat} tc={chatFrench} team={{ names: {} }} />)
    await settings()
    await vi.waitFor(() => { expect(wire.sent('GET', '/mndt-api/roles').length).toBeGreaterThan(0) }, { timeout: 5000 })
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    expect(screen.queryByTestId('settings-roles')).toBeNull()
  })
})
