// @vitest-environment jsdom
/**
 * C on 25ef0c9004 (11/12): every method is now forwarded by index.ts, so a screen may no longer hide on
 * a method's absence; each asks the core. Over a real HTTP server on 127.0.0.1, with the faces index.ts
 * gives: the tasks and the skills are read, the channel's context and coordination are probed by an
 * empty body (400 from a core that serves them, nothing written); a 404 leaves the screen out.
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
  connectors: ['qonto'],
  createdBy: you,
  createdAt: at,
}
const TASK = {
  id: 'sch_1',
  title: 'Relance des impayés',
  state: 'active',
  agentId: 'agt_a',
  can: { run: true },
}

let wire: Wire
let served = true
let role: 'owner' | 'operator' = 'owner'
/** What GET /channels says the reader may write (A3, contrat-contexte-get); undefined: an older core. */
let can: unknown = undefined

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
          canAdmin: role === 'owner',
          role,
          missions: [],
          briefs: [],
          approvals: [],
          memories: [],
        },
      },
    }
  }
  if (seen.method === 'GET' && seen.path === '/mndt-api/channels')
    return { status: 200, body: { channels: [{ ...general, ...(can === undefined ? {} : { can }) }] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/agents')
    return { status: 200, body: { agents: [] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/approvals?state=all')
    return { status: 200, body: { approvals: [] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/connectors') {
    return {
      status: 200,
      body: {
        connectors: [{ server: 'qonto', module: 'qonto', enabled: true }],
      },
    }
  }
  if (
    seen.method === 'GET' &&
    seen.path.startsWith('/mndt-api/channels/chn_g/messages')
  ) {
    return { status: 200, body: { messages: [], cursor: at } }
  }
  if (!served) return undefined
  if (seen.method === 'GET' && seen.path.startsWith('/mndt-api/schedules'))
    return { status: 200, body: { schedules: [TASK] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/skills')
    return { status: 200, body: { skills: [] } }
  // As the core (api.ts:811-861): the rights, then the body, before any write.
  if (
    seen.method === 'POST' &&
    seen.path === '/mndt-api/channels/chn_g/context'
  ) {
    return {
      status: 400,
      body: {
        error: 'a context needs text and version',
        code: 'missing-fields',
      },
    }
  }
  if (
    seen.method === 'POST' &&
    seen.path === '/mndt-api/channels/chn_g/coordination'
  ) {
    return {
      status: 400,
      body: {
        error: 'mode is solo, author-verifier or parallel-synthesis',
        code: 'unknown-mode',
      },
    }
  }
  return undefined
}

beforeEach(async () => {
  served = true
  role = 'owner'
  can = undefined
  wire = await openWire(core)
  vi.stubGlobal('fetch', wire.fetch)
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await wire.close()
})

const draw = async (): Promise<HTMLElement> => {
  const { api, chat } = pluginFaces()
  render(
    <CollabPage
      api={api}
      chat={chat}
      tc={chatFrench}
      team={{ names: {}, owner: role === 'owner' }}
    />,
  )
  return screen.findByTestId('side-nav', {}, { timeout: 5000 })
}
const openContext = async (): Promise<HTMLElement> => {
  fireEvent.click(
    await screen.findByRole('button', { name: /Contexte/u }, { timeout: 5000 }),
  )
  return screen.findByTestId('context-section', {}, { timeout: 5000 })
}
const scheduled = async (rail: HTMLElement): Promise<void> => {
  fireEvent.click(
    await within(rail).findByRole(
      'button',
      { name: 'Tâches planifiées' },
      { timeout: 5000 },
    ),
  )
  await screen.findByTestId('team-scheduled', {}, { timeout: 5000 })
}

describe(
  'the screens the core serves, asked (owner)',
  { timeout: 20_000 },
  () => {
    it('served: the tasks listed, the context written, the coordination changed; the probes wrote nothing', async () => {
      const rail = await draw()
      const context = await openContext()
      await waitFor(
        () => {
          expect(
            within(context).queryAllByRole('button').length,
          ).toBeGreaterThan(0)
        },
        { timeout: 5000 },
      )
      const coordination = await screen.findByTestId(
        'coordination-read',
        {},
        { timeout: 5000 },
      )
      expect(
        within(coordination.parentElement!).getByRole('button', {
          name: 'Modifier',
        }),
      ).toBeTruthy()
      // One empty body each, answered 400: the route is there, nothing was written.
      expect(
        wire
          .sent('POST', '/mndt-api/channels/chn_g/context')
          .map(r => r.body),
      ).toEqual([{}])
      expect(
        wire
          .sent('POST', '/mndt-api/channels/chn_g/coordination')
          .map(r => r.body),
      ).toEqual([{}])
      await scheduled(rail)
      expect(
        (await screen.findByTestId('schedule-list', {}, { timeout: 5000 }))
          .textContent,
      ).toContain('Relance des impayés')
    })

    it('a 404 on each: no task listed, no context to write, no coordination to change', async () => {
      served = false
      const rail = await draw()
      const context = await openContext()
      await waitFor(
        () => {
          expect(
            wire.sent('POST', '/mndt-api/channels/chn_g/coordination'),
          ).toHaveLength(1)
        },
        { timeout: 5000 },
      )
      await waitFor(
        () => {
          expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1)
        },
        { timeout: 5000 },
      )
      expect(within(context).queryAllByRole('button')).toHaveLength(0)
      expect(screen.queryByTestId('coordination-read')).toBeNull()
      // The owner's screen stays (missions and automations are the page's api); its tasks are not shown.
      await scheduled(rail)
      expect(screen.queryByTestId('schedule-list')).toBeNull()
    })

    it('the Agents view: the skills only where GET /skills answered', async () => {
      const rail = await draw()
      fireEvent.click(
        await within(rail).findByRole(
          'button',
          { name: 'Agents' },
          { timeout: 5000 },
        ),
      )
      expect(
        await screen.findByTestId('skills', {}, { timeout: 5000 }),
      ).toBeTruthy()
      cleanup()
      served = false
      const again = await draw()
      fireEvent.click(
        await within(again).findByRole(
          'button',
          { name: 'Agents' },
          { timeout: 5000 },
        ),
      )
      await waitFor(
        () => {
          expect(
            wire.sent('GET', '/mndt-api/skills').length,
          ).toBeGreaterThanOrEqual(2)
        },
        { timeout: 5000 },
      )
      // The Agents view is drawn, and the skills read refused: no section, never a « loading » left.
      expect(await screen.findByTestId('team-agents', {}, { timeout: 5000 })).toBeTruthy()
      expect(screen.queryByTestId('skills')).toBeNull()
    })
  },
)

describe(
  'a writer who is not an admin (rights.write)',
  { timeout: 20_000 },
  () => {
    it('nothing probed, no context to write, the connectors read only', async () => {
      role = 'operator'
      await draw()
      const context = await openContext()
      const pills = await screen.findByTestId(
        'connector-pills',
        {},
        { timeout: 5000 },
      )
      expect(
        within(pills)
          .getByRole('button', { name: /qonto/u })
          .getAttribute('aria-disabled'),
      ).toBe('true')
      expect(within(context).queryAllByRole('button')).toHaveLength(0)
      expect(
        wire.sent('POST', '/mndt-api/channels/chn_g/context'),
      ).toHaveLength(0)
      expect(
        wire.sent('POST', '/mndt-api/channels/chn_g/coordination'),
      ).toHaveLength(0)
    })
  },
)

describe('asked once (C on 47db04ad39)', { timeout: 20_000 }, () => {
  it('a new `team` object at each render of the host asks the core nothing again', async () => {
    const { api, chat } = pluginFaces()
    const page = (): React.JSX.Element => <CollabPage api={api} chat={chat} tc={chatFrench} team={{ names: {}, owner: true }} />
    const { rerender } = render(page())
    await openContext()
    await waitFor(() => { expect(wire.sent('POST', '/mndt-api/channels/chn_g/coordination')).toHaveLength(1) }, { timeout: 5000 })
    await waitFor(() => { expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1) }, { timeout: 5000 })
    for (let i = 0; i < 3; i += 1) rerender(page())
    await new Promise((settle) => { setTimeout(settle, 300) })
    expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1)
    expect(wire.sent('POST', '/mndt-api/channels/chn_g/context')).toHaveLength(1)
    expect(wire.sent('POST', '/mndt-api/channels/chn_g/coordination')).toHaveLength(1)
  })
})

describe('the writes said by GET /channels (A3, contrat-contexte-get)', { timeout: 20_000 }, () => {
  const probes = (): number =>
    wire.sent('POST', '/mndt-api/channels/chn_g/context').length
    + wire.sent('POST', '/mndt-api/channels/chn_g/coordination').length
  it('`can` both true: the context and the coordination are offered, nothing is asked', async () => {
    can = { context: true, coordination: true }
    await draw()
    const context = await openContext()
    await waitFor(() => { expect(within(context).queryAllByRole('button').length).toBeGreaterThan(0) }, { timeout: 5000 })
    const coordination = await screen.findByTestId('coordination-read', {}, { timeout: 5000 })
    expect(within(coordination.parentElement!).getByRole('button', { name: 'Modifier' })).toBeTruthy()
    expect(probes()).toBe(0)
  })
  it('`can` both false, for an owner: no gesture, nothing asked, nothing deduced from the role', async () => {
    can = { context: false, coordination: false }
    await draw()
    const context = await openContext()
    await waitFor(() => { expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1) }, { timeout: 5000 })
    await new Promise((settle) => { setTimeout(settle, 300) })
    expect(within(context).queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryByTestId('coordination-read')).toBeNull()
    expect(probes()).toBe(0)
  })
  it('`can` malformed: the older way, asked without writing', async () => {
    can = { context: 'yes', coordination: true }
    await draw()
    await openContext()
    await waitFor(() => { expect(probes()).toBe(2) }, { timeout: 5000 })
    expect(wire.sent('POST', '/mndt-api/channels/chn_g/context').map(r => r.body)).toEqual([{}])
  })
})
