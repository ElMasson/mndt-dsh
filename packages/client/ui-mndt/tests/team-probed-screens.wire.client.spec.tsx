// @vitest-environment jsdom
/**
 * C on 25ef0c9004 (11/12): every method is now forwarded by index.ts, so a screen may no longer hide on
 * a method's absence; each asks the core. Over a real HTTP server on 127.0.0.1, with the faces index.ts
 * gives: the tasks and the skills are read; a 404 leaves the screen out. The channel's context and
 * coordination writes are said by GET /channels (`can`, A3): never probed by a POST (C on #211).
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
/** GET /schedules answers 200 with a body that is no list. */
let unreadableTasks = false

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
  // As the core of #212 (f903bc2250, api.ts:877) answers a context write: the channel, without `can`.
  if (seen.method === 'POST' && seen.path === '/mndt-api/channels/chn_g/context') {
    const { text } = seen.body as { text: string }
    return { status: 200, body: { channel: { ...general, context: { text, version: 1, updatedBy: you, updatedAt: at } } } }
  }
  if (!served) return undefined
  if (seen.method === 'GET' && seen.path.startsWith('/mndt-api/schedules'))
    return { status: 200, body: unreadableTasks ? { schedules: 'illisible' } : { schedules: [TASK] } }
  if (seen.method === 'GET' && seen.path === '/mndt-api/skills')
    return { status: 200, body: { skills: [] } }
  return undefined
}

beforeEach(async () => {
  served = true
  role = 'owner'
  can = undefined
  unreadableTasks = false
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
    it('served: the tasks listed, the context written, the coordination changed; nothing POSTed to know it', async () => {
      can = { context: true, coordination: true }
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
      expect(wire.sent('POST', '/mndt-api/channels/chn_g/context')).toHaveLength(0)
      expect(wire.sent('POST', '/mndt-api/channels/chn_g/coordination')).toHaveLength(0)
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
    await waitFor(() => { expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1) }, { timeout: 5000 })
    for (let i = 0; i < 3; i += 1) rerender(page())
    await new Promise((settle) => { setTimeout(settle, 300) })
    expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1)
  })

  it('a new face is a new reader of the core: asked once more, and once only', async () => {
    const first = pluginFaces()
    const second = pluginFaces()
    const page = (faces: ReturnType<typeof pluginFaces>): React.JSX.Element => (
      <CollabPage api={faces.api} chat={faces.chat} tc={chatFrench} team={{ names: {}, owner: true }} />
    )
    const { rerender } = render(page(first))
    await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    await waitFor(() => { expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1) }, { timeout: 5000 })
    rerender(page(second))
    await waitFor(() => { expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(2) }, { timeout: 5000 })
    for (let i = 0; i < 3; i += 1) rerender(page(second))
    await new Promise((settle) => { setTimeout(settle, 300) })
    expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(2)
  })
})

describe('a task list the core serves unreadable (C on #211: unreadable is not served)', { timeout: 20_000 }, () => {
  it('200 with a body that is no list: the tasks are not shown, and not asked again by their screen', async () => {
    unreadableTasks = true
    const rail = await draw()
    await waitFor(() => { expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1) }, { timeout: 5000 })
    await scheduled(rail)
    await new Promise((settle) => { setTimeout(settle, 300) })
    expect(screen.queryByTestId('schedule-list')).toBeNull()
    expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1)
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
  for (const [label, said] of [['absent (an older core)', undefined], ['malformed', { context: 'yes', coordination: true }]] as const) {
    it(`\`can\` ${label}: no gesture, nothing POSTed to find out`, async () => {
      can = said
      await draw()
      const context = await openContext()
      await waitFor(() => { expect(wire.sent('GET', '/mndt-api/schedules')).toHaveLength(1) }, { timeout: 5000 })
      await new Promise((settle) => { setTimeout(settle, 300) })
      expect(within(context).queryAllByRole('button')).toHaveLength(0)
      expect(screen.queryByTestId('coordination-read')).toBeNull()
      expect(probes()).toBe(0)
    })
  }
})

describe('the contract of the core of #212 (fix/core-safety-tickets, f903bc2250)', { timeout: 20_000 }, () => {
  // api.ts:773-774 and :799 serve `can: { context, coordination }` beside the Channel of core/types.ts;
  // its writes (api.ts:877, 885, 898…) answer the channel alone: the reader's rights are kept from the read.
  it('a context written: the answer has no `can`, the gestures stay', async () => {
    can = { context: true, coordination: true }
    await draw()
    const context = await openContext()
    fireEvent.click(await within(context).findByRole('button', { name: 'L\'écrire' }, { timeout: 5000 }))
    fireEvent.change(within(context).getByRole('textbox'), { target: { value: 'Clients prioritaires : Sodiac.' } })
    fireEvent.click(within(context).getByRole('button', { name: 'Enregistrer' }))
    await waitFor(() => { expect(wire.sent('POST', '/mndt-api/channels/chn_g/context')).toHaveLength(1) }, { timeout: 5000 })
    await waitFor(() => { expect(context.textContent).toContain('Clients prioritaires : Sodiac.') }, { timeout: 5000 })
    expect(within(context).getByRole('button', { name: 'Modifier' })).toBeTruthy()
    const coordination = await screen.findByTestId('coordination-read', {}, { timeout: 5000 })
    expect(within(coordination.parentElement!).getByRole('button', { name: 'Modifier' })).toBeTruthy()
  })
})
