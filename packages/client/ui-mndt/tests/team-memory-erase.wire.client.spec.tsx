// @vitest-environment jsdom
/**
 * Tenth acceptance (11/12): the Memory page offered no « Effacer », even to the owner, because the
 * plugin's channel face (index.ts chatFace) forwarded neither `memory` nor `eraseMemory`, nor 30 other
 * methods of the HTTP face. Over a real HTTP server on 127.0.0.1, with the faces index.ts gives.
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
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import { createHttpChat } from '../src/client/httpChat.ts'
import { chatFace } from '../src/client/index.ts'
import { openWire, pluginFaces } from './wire.ts'
import type { Wire, WireRequest } from './wire.ts'

const you = 'stephane@datanalysis.re'
const at = '2026-12-11T09:00:00.000Z'
const general = {
  id: 'chn_g',
  name: 'general',
  title: 'Général',
  kind: 'team',
  members: [you],
  agents: [],
  connectors: [],
  createdBy: you,
  createdAt: at,
}
const NOTE = {
  id: 'mem_1',
  scope: { kind: 'person', id: you },
  kind: 'fact',
  text: 'Le CODIR se tient le lundi.',
  createdBy: you,
  createdAt: at,
  canErase: true,
}

let wire: Wire
let erased = false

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
    return { status: 200, body: { channels: [general] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/agents')
    return { status: 200, body: { agents: [] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/approvals?state=all')
    return { status: 200, body: { approvals: [] } }
  if (
    seen.method === 'GET' &&
    seen.path.startsWith('/mndt-api/channels/chn_g/messages')
  ) {
    return { status: 200, body: { messages: [], cursor: at } }
  }
  if (seen.method === 'GET' && seen.path.startsWith('/mndt-api/memory?')) {
    return {
      status: 200,
      body: { notes: erased ? [] : [NOTE], eraseRetentionDays: 35 },
    }
  }
  if (seen.method === 'DELETE' && seen.path === '/mndt-api/memory/mem_1') {
    erased = true
    return { status: 200, body: {} }
  }
  return undefined
}

beforeEach(async () => {
  erased = false
  wire = await openWire(core)
  vi.stubGlobal('fetch', wire.fetch)
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await wire.close()
})

describe("the plugin's channel face carries every method of the HTTP face", () => {
  it('the same keys as createHttpChat(), none forgotten (memory, eraseMemory and the rest)', () => {
    const http = Object.keys(createHttpChat()).toSorted()
    expect(Object.keys(chatFace(Promise.resolve('served'))).toSorted()).toEqual(
      http,
    )
    expect(Object.keys(pluginFaces().chat).toSorted()).toEqual(http)
    expect(http).toEqual(expect.arrayContaining(['memory', 'eraseMemory']))
  })

  it('memory and eraseMemory over the wire: one request each, method and path', async () => {
    const { chat } = pluginFaces()
    expect(await chat.memory?.({ scope: 'person' })).toEqual({
      notes: [NOTE],
      eraseRetentionDays: 35,
    })
    expect(wire.sent('GET', '/mndt-api/memory?scope=person')).toHaveLength(1)
    await chat.eraseMemory?.('mem_1')
    expect(wire.sent('DELETE', '/mndt-api/memory/mem_1')).toHaveLength(1)
  })
})

describe(
  "the owner's Memory page with the faces index.ts gives it",
  { timeout: 20_000 },
  () => {
    it('« Effacer définitivement » on a note `canErase`, and the erasure is a real DELETE /memory/:id', async () => {
      const { api, chat } = pluginFaces()
      render(
        <CollabPage
          api={api}
          chat={chat}
          tc={chatFrench}
          team={{ names: {} }}
        />,
      )
      fireEvent.click(
        await screen.findByRole(
          'button',
          { name: /Contexte/u },
          { timeout: 5000 },
        ),
      )
      fireEvent.click(
        await screen.findByRole(
          'button',
          { name: 'Toutes les mémoires' },
          { timeout: 5000 },
        ),
      )
      const note = await screen.findByTestId(
        'memory-note',
        {},
        { timeout: 5000 },
      )
      expect(note.textContent).toContain('Le CODIR se tient le lundi.')
      fireEvent.click(
        within(note).getByRole('button', { name: 'Plus sur cette note' }),
      )
      fireEvent.click(
        within(note).getByRole('button', { name: 'Effacer définitivement' }),
      )
      expect(wire.sent('DELETE', '/mndt-api/memory/mem_1')).toHaveLength(0)
      fireEvent.click(
        within(note).getByRole('button', { name: 'Effacer définitivement' }),
      )
      expect(
        (await screen.findByTestId('memory-erased', {}, { timeout: 5000 }))
          .textContent,
      ).toBe('Note effacée.')
      await waitFor(() => {
        expect(wire.sent('DELETE', '/mndt-api/memory/mem_1')).toHaveLength(1)
      })
      expect(screen.queryByText('Le CODIR se tient le lundi.')).toBeNull()
    })
  },
)
