// @vitest-environment jsdom
/**
 * The review of d984bc33d9 (23/12): « Tu es seul » only on a list really read; the trace's steps name
 * the agents' computer; one time zone on Tâches planifiées; one way into a trace on the advanced page.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatChannel, ChatMessage } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import type { MemberRow, MissionRow, MndtFace, PageStateRow } from '../src/client/face.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { createHttpChat } from '../src/client/httpChat.ts'
import { indentOf, stepName } from '../src/client/turnTrace.tsx'
import type { ScheduleFace } from '../src/client/schedule.tsx'
import { ScheduledScreen } from '../src/client/scheduledScreen.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const at = '2026-12-23T08:00:00.000Z'
const channelOf = (over: Partial<ChatChannel>): ChatChannel => ({
  id: 'chn_x', name: 'x', title: '', kind: 'solo', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at, ...over,
})
const lane = channelOf({ id: 'lane_1', name: 'lane' })

describe('« Tu es seul dans cet espace »: only on a list read', () => {
  const page = async (members: () => Promise<readonly MemberRow[]>, state?: () => Promise<PageStateRow>): Promise<void> => {
    const row: PageStateRow = { you, canWrite: true, canAdmin: false, missions: [], briefs: [], approvals: [], memories: [] }
    const api = new Proxy({}, {
      get: (_target, key) => {
        if (key === 'state') return state ?? (async () => row)
        if (key === 'members') return members
        if (key === 'search') return async () => ({ hits: [], memoryUnavailable: false })
        return async () => { throw new Error('non utilise') }
      },
    }) as MndtFace
    const chat = createMockChat({ you, agents: [], channels: [lane], directs: { members: [sophie], maxMembers: 4 } }, () => Date.parse(at))
    render(<CollabPage api={api} chat={chat} tc={chatFrench} team={{ names: {} }} />)
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    fireEvent.click(await within(rail).findByRole('button', { name: 'Nouveau message' }))
    await screen.findByText('Nouveau message', { selector: 'h1' })
  }

  it('the members cannot be read: never « seul », the list is said unreadable', async () => {
    await page(async () => { throw new Error('down') })
    expect(screen.queryByTestId('direct-space-alone')).toBeNull()
    expect(await screen.findByTestId('direct-members-unread')).toBeTruthy()
    expect(screen.getByTestId('direct-members-unread').textContent).toBe('La liste des membres n\'est pas lisible pour l\'instant.')
  })

  it('a list read empty, or without the reader: never « seul »', async () => {
    await page(async () => [])
    expect(screen.queryByTestId('direct-space-alone')).toBeNull()
    cleanup()
    await page(async () => [{ subject: 'autre@datanalysis.re', role: 'owner' }])
    expect(screen.queryByTestId('direct-space-alone')).toBeNull()
  })

  it('the reader alone in a list read: « seul »', async () => {
    await page(async () => [{ subject: 'Stephane@DATANALYSIS.re', role: 'owner' }])
    expect(await screen.findByTestId('direct-space-alone')).toBeTruthy()
    expect(screen.queryByTestId('direct-members-unread')).toBeNull()
  })

  it('the members fail, then come back on « Réessayer »: the field, or « seul », as the list now says', async () => {
    let calls = 0
    await page(async () => {
      calls += 1
      if (calls === 1) throw new Error('down')
      return [{ subject: you, role: 'owner' }, { subject: 'Sophie@Datanalysis.re', role: 'operator' }]
    })
    const unread = await screen.findByTestId('direct-members-unread')
    fireEvent.click(within(unread.parentElement as HTMLElement).getByRole('button', { name: 'Réessayer' }))
    expect(await screen.findByPlaceholderText('Nom ou adresse d\'un collègue')).toBeTruthy()
    expect(screen.queryByTestId('direct-members-unread')).toBeNull()
    expect(screen.queryByTestId('direct-space-alone')).toBeNull()
  })

  it('the space itself cannot be read: never « seul »', async () => {
    await page(async () => [{ subject: you, role: 'owner' }], async () => { throw new Error('down') }).catch(() => undefined)
    expect(screen.queryByTestId('direct-space-alone')).toBeNull()
  })
})

describe('a trace step names the agents\' computer as the page does', () => {
  it('« machine » reads « Ordinateur des agents »; another connector keeps its name', () => {
    expect(stepName({ code: 'tool', tool: { connector: 'machine', name: 'screenshot' } }, chatFrench)).toBe('Ordinateur des agents : screenshot')
    expect(stepName({ code: 'tool', tool: { connector: 'qonto', name: 'list_transactions' } }, chatFrench)).toBe('Qonto : list_transactions')
  })
})

describe('Tâches planifiées: the zone the page says is the zone of every time', () => {
  it('the registry serves no zone, the tasks do: the last and next runs are in the tasks\' zone too', async () => {
    // 05:00 UTC: 14:00 in Tokyo, never the browser's hour.
    const ran = '2026-12-23T05:00:00.000Z'
    const api = {
      automations: async () => ({ items: [{ id: 'auto_r', name: 'Relance', at: '14:00', enabled: true, lastRunAt: ran, nextRunAt: '2026-12-24T05:00:00.000Z' }] }),
    }
    const face: ScheduleFace = {
      schedules: async () => [{
        id: 'sch_1', title: 'Point', agentId: 'agt_1', state: 'active', nextRuns: [], timeZone: 'Asia/Tokyo',
        destination: { kind: 'lane', member: you }, can: { pause: false, resume: false, delete: false, run: false },
      }],
    }
    render(
      <ScheduledScreen
        api={api as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations
        tasks={{ face, agents: [], where: () => 'ma lane' }}
      />,
    )
    await screen.findByTestId('schedule-row')
    expect(screen.getByTestId('scheduled-zone').textContent).toBe('Heures de cette page : heure de Asia/Tokyo.')
    expect(screen.getByTestId('scheduled-last').textContent).toMatch(/14:00/u)
    expect(screen.getByTestId('scheduled-next').textContent).toMatch(/14:00/u)
  })
})

describe('the advanced page: one way into a turn\'s trace', () => {
  it('by turn: the new block for a turn with steps, the older link for one without; never both, never none', async () => {
    const asking: ChatMessage = {
      id: 'msg_1', channelId: 'lane_1', author: { kind: 'human', email: you }, text: '@assistant le point ?', mentions: ['agt_1'],
      turns: [{ id: 'trn_1', agentId: 'agt_1', status: 'done', sessionId: 'ses_1', startedAt: at, finishedAt: '2026-12-23T08:00:20.000Z', traceSteps: 2, traceReasoning: true }],
      createdAt: at, updatedAt: at,
    }
    const answer: ChatMessage = {
      id: 'msg_2', channelId: 'lane_1', author: { kind: 'agent', agentId: 'agt_1' }, replyTo: 'msg_1', text: 'Voici le point.',
      mentions: [], createdAt: '2026-12-23T08:00:20.000Z', updatedAt: '2026-12-23T08:00:20.000Z',
    }
    const trace = {
      turnId: 'trn_1', status: 'done', startedAt: at, finishedAt: '2026-12-23T08:00:20.000Z', kept: true,
      steps: [{ id: 's1', at, code: 'reasoning', type: 'reasoning', text: 'Je regarde.' }, { id: 's2', at, code: 'call-answer', type: 'call', part: 'answer' }],
    }
    const row: PageStateRow = { you, canWrite: true, canAdmin: true, role: 'owner', missions: [], briefs: [], approvals: [], memories: [] }
    const api = new Proxy({}, {
      get: (_target, key) => {
        if (key === 'state') return async () => row
        if (key === 'members') return async () => [{ subject: you, role: 'owner' }]
        if (key === 'search') return async () => ({ hits: [], memoryUnavailable: false })
        return async () => { throw new Error('non utilise') }
      },
    }) as MndtFace
    // An older turn, kept before the steps were recorded: no traceSteps, its session only.
    const older: ChatMessage = {
      id: 'msg_0', channelId: 'lane_1', author: { kind: 'human', email: you }, text: '@assistant hier ?', mentions: ['agt_1'],
      turns: [{ id: 'trn_0', agentId: 'agt_1', status: 'done', sessionId: 'ses_0', startedAt: '2026-12-22T08:00:00.000Z', finishedAt: '2026-12-22T08:00:10.000Z' }],
      createdAt: '2026-12-22T08:00:00.000Z', updatedAt: '2026-12-22T08:00:00.000Z',
    }
    const olderAnswer: ChatMessage = {
      id: 'msg_00', channelId: 'lane_1', author: { kind: 'agent', agentId: 'agt_1' }, replyTo: 'msg_0', text: 'Hier, rien.',
      mentions: [], createdAt: '2026-12-22T08:00:10.000Z', updatedAt: '2026-12-22T08:00:10.000Z',
    }
    const chat = createMockChat(
      { you, agents: [], channels: [lane], messages: [older, olderAnswer, asking, answer], traces: { trn_1: trace } },
      () => Date.parse('2026-12-23T08:01:00.000Z'),
    )
    const openTrace = vi.fn()
    render(<CollabPage api={api} chat={chat} tc={chatFrench} openTrace={openTrace} />)
    const thread = await screen.findByTestId('advanced-thread', {}, { timeout: 5000 })
    await within(thread).findByText('Voici le point.', {}, { timeout: 5000 })
    // The new turn: the new block alone.
    expect(within(thread).getAllByRole('button', { name: /Réflexion/u })).toHaveLength(1)
    // The older turn: the older link alone, never nothing.
    const links = within(thread).getAllByTestId('turn-trace')
    expect(links).toHaveLength(1)
    fireEvent.click(links[0] as HTMLElement)
    expect(openTrace).toHaveBeenCalledWith('ses_0')
  })
})

describe('nested steps: their indent is capped', () => {
  it('16 px a level up to 4 levels, then no deeper (a phone never overflows)', () => {
    expect([0, 1, 2, 4, 5, 12].map(indentOf)).toEqual([0, 16, 32, 64, 64, 64])
  })
})

describe('Tâches planifiées: no hour before the space\'s zone is known', () => {
  it('the tasks not read yet: a wait in place of the hours, never the browser\'s; then the right hours', async () => {
    const ran = '2026-12-23T05:00:00.000Z'
    const api = { automations: async () => ({ items: [{ id: 'auto_r', name: 'Relance', at: '14:00', enabled: true, lastRunAt: ran }] }) }
    let release: () => void = () => undefined
    const face: ScheduleFace = {
      schedules: () => new Promise((resolve) => {
        release = () => {
          resolve([{
            id: 'sch_1', title: 'Point', agentId: 'agt_1', state: 'active', nextRuns: [], timeZone: 'Asia/Tokyo',
            destination: { kind: 'lane', member: you }, can: { pause: false, resume: false, delete: false, run: false },
          }])
        }
      }),
    }
    render(
      <ScheduledScreen
        api={api as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations
        tasks={{ face, agents: [], where: () => 'ma lane' }}
      />,
    )
    await screen.findByTestId('scheduled-row')
    expect(screen.getByTestId('scheduled-zone-wait').textContent).toBe('Lecture des heures de l\'espace…')
    expect(screen.queryByTestId('scheduled-last')).toBeNull()
    expect(screen.queryByTestId('scheduled-zone')).toBeNull()
    release()
    await screen.findByTestId('schedule-row')
    expect(screen.getByTestId('scheduled-last').textContent).toMatch(/14:00/u)
    expect(screen.queryByTestId('scheduled-zone-wait')).toBeNull()
  })

  it('the tasks cannot be read: no endless wait, the page goes on', async () => {
    const api = { automations: async () => ({ items: [{ id: 'auto_r', name: 'Relance', at: '14:00', enabled: true, lastRunAt: '2026-12-23T05:00:00.000Z' }] }) }
    const face: ScheduleFace = { schedules: async () => { throw new Error('down') } }
    render(
      <ScheduledScreen
        api={api as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations
        tasks={{ face, agents: [], where: () => 'ma lane' }}
      />,
    )
    await screen.findByTestId('scheduled-last')
    expect(screen.queryByTestId('scheduled-zone-wait')).toBeNull()
  })
})

describe('Tâches planifiées: a browser hour is never said to be the space\'s', () => {
  // 05:00 UTC: 14:00 in Tokyo; the test browser is not in Tokyo, so 14:00 can only come from the space.
  const ran = '2026-12-23T05:00:00.000Z'
  const taskRow = (zone?: string): Record<string, unknown> => ({
    id: 'sch_1', title: 'Point', agentId: 'agt_1', state: 'active', nextRuns: [], lastRunAt: ran,
    ...(zone === undefined ? {} : { timeZone: zone }),
    destination: { kind: 'lane', member: you }, can: { pause: false, resume: false, delete: false, run: false },
  })
  const listed = (rows: readonly unknown[], zone?: string): readonly unknown[] =>
    (zone === undefined ? rows : Object.assign([...rows], { timeZone: zone }))
  const open = (face: ScheduleFace, missions?: readonly MissionRow[], owner = false): void => {
    const api = { automations: async () => { throw new Error('404') } }
    render(
      <ScheduledScreen
        api={api as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations={owner}
        missions={missions} tasks={{ face, agents: [], where: () => 'ma lane' }}
      />,
    )
  }

  it('a member, not the owner: the zone served beside the list puts the hours in the space\'s zone', async () => {
    expect(new Intl.DateTimeFormat('fr', { hour: '2-digit', timeZone: undefined }).resolvedOptions().timeZone).not.toBe('Asia/Tokyo')
    open({ schedules: async () => listed([taskRow()], 'Asia/Tokyo') })
    await screen.findByTestId('schedule-row')
    expect(screen.getByTestId('scheduled-zone').textContent).toBe('Heures de cette page : heure de Asia/Tokyo.')
    expect(screen.getByTestId('schedule-row').textContent).toMatch(/14:00/u)
  })

  it('a member with no task: the list\'s zone is still read, nothing in the browser\'s is announced', async () => {
    open({ schedules: async () => listed([], 'Asia/Tokyo') })
    await screen.findByText('Aucune tâche planifiée pour l\'instant.')
    expect(screen.queryByTestId('scheduled-zone-wait')).toBeNull()
    expect(document.body.textContent).not.toMatch(/instance/u)
  })

  it('the zone absent everywhere: the hours stay, said as the computer\'s', async () => {
    open({ schedules: async () => listed([taskRow()]) })
    await screen.findByTestId('schedule-row')
    expect(screen.getByTestId('scheduled-zone').textContent).toBe('Heures affichées à l\'heure de ton ordinateur.')
    expect(document.body.textContent).not.toMatch(/instance/u)
  })

  it('the tasks cannot be read, the owner\'s recent runs shown: said as the computer\'s hours', async () => {
    const mission: MissionRow = { id: 'msn_1', kind: 'briefing', prompt: 'Le point', status: 'done', createdBy: you, createdAt: ran, title: 'Briefing' }
    open({ schedules: async () => { throw new Error('down') } }, [mission], true)
    await screen.findByText('Briefing', { exact: false })
    expect(screen.getByTestId('scheduled-zone').textContent).toBe('Heures affichées à l\'heure de ton ordinateur.')
    expect(document.body.textContent).not.toMatch(/instance/u)
  })
})

describe('GET /schedules: the zone served beside the list reaches the page', () => {
  const served = (body: unknown) => async (): Promise<Response> => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  it('carried with the list, even an empty one; absent, nothing is made up', async () => {
    const zoned = await createHttpChat(served({ schedules: [], timeZone: 'Asia/Tokyo' })).schedules?.({})
    expect(zoned).toHaveLength(0)
    expect(zoned?.timeZone).toBe('Asia/Tokyo')
    const bare = await createHttpChat(served({ schedules: [] })).schedules?.({})
    expect(bare?.timeZone).toBeUndefined()
  })
})

void vi
