// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import type { ChatAgent, ChatMessage } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { euros } from '../src/client/format.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { ScheduleList } from '../src/client/schedule.tsx'
import type { ScheduleFace } from '../src/client/schedule.tsx'
import { ScheduledScreen } from '../src/client/scheduledScreen.tsx'
import { WebMessage } from '../src/client/TeamFeed.tsx'

afterEach(() => { cleanup(); vi.useRealTimers() })

const you = 'stephane@datanalysis.re'
const at = '2026-11-30T08:00:00.000Z'
const task = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'sch_1', title: 'Briefing du matin', agentId: 'agt_1', state: 'active', nextRuns: [], destination: { kind: 'lane', member: you },
  can: { pause: false, resume: false, delete: false, run: true }, ...over,
})
const faceOf = (...rows: readonly Record<string, unknown>[]): ScheduleFace => ({
  schedules: async () => rows, runSchedule: vi.fn(async () => undefined),
})
const draw = async (face: ScheduleFace): Promise<void> => {
  cleanup()
  render(<ScheduleList face={face} query={{ channelId: 'chn_1' }} agents={[]} t={chatFrench} />)
  await screen.findByTestId('schedule-row')
}
const button = (): HTMLElement | null => screen.queryByRole('button', { name: 'Lancer maintenant' })
const click = (): void => { const b = button(); if (b !== null) fireEvent.click(b) }

describe('run a task now', () => {
  it('one click, then « en cours » and no second run offered', async () => {
    const chat = createMockChat({ you, agents: [], channels: [], schedules: [task()] }, () => Date.parse(at))
    const face: ScheduleFace = { schedules: async () => [...await chat.schedules({ agentId: 'agt_1' })], runSchedule: id => chat.runSchedule(id) }
    await draw(face)
    click()
    expect(await screen.findByTestId('schedule-running')).toBeTruthy()
    expect(screen.getByTestId('schedule-started').textContent).toBe('Lancée : son résultat arrivera dans sa destination.')
    expect(button()).toBeNull()
  })

  it('offered only when the host says so in so many words, on a paused task too', async () => {
    for (const can of [undefined, {}, { run: 'yes' }, { run: false }, { pause: true, resume: true }]) {
      await draw(faceOf(task({ can })))
      expect(button()).toBeNull()
    }
    await draw(faceOf(task({ state: 'paused' })))
    expect(button()).toBeTruthy()
    await draw({ schedules: async () => [task()] })
    expect(button()).toBeNull()
  })

  it('two quick clicks start one run', async () => {
    const face = faceOf(task())
    await draw(face)
    click()
    click()
    await waitFor(() => { expect(screen.getByTestId('schedule-started')).toBeTruthy() })
    expect(face.runSchedule).toHaveBeenCalledTimes(1)
  })

  it('a refusal is said by its code, kept after the list is read again, never the served text', async () => {
    for (const [code, status, said] of [
      ['schedule-running', 409, 'Cette tâche est déjà en cours.'],
      ['ceiling-reached', 409, 'Le plafond de son agent ne le permet pas, ou son modèle n\'a pas de tarif.'],
      ['agent-retired', 409, 'Son agent n\'est plus là.'], ['agent-left', 409, 'Son agent n\'est plus là.'],
      ['requester-left', 409, 'Son demandeur n\'y a plus accès.'], ['not-allowed', 403, 'Vous ne pouvez pas faire cela sur cette tâche.'],
      ['constructor', 409, 'Les tâches ne répondent pas pour l\'instant : réessayez dans un moment.'],
      [undefined, 404, 'Cette tâche n\'existe plus.'],
      ['agent-busy', 409, 'Son agent est occupé par une autre tâche : réessayez dans un instant.'],
      ['route-unreachable', 409, 'la route du modèle ne répond pas'],
    ] as const) {
      await draw({ schedules: async () => [task()], runSchedule: async () => { throw new ChatRefusal('sk-live 10.0.0.4', status, code) } })
      click()
      expect((await screen.findByRole('alert')).textContent).toBe(said)
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(screen.getByRole('alert').textContent).toBe(said)
      expect(screen.queryByTestId('schedule-started')).toBeNull()
    }
  })

  it('read again only while it runs', async () => {
    let running = true
    const schedules = vi.fn(async () => [task({ running })])
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await draw({ schedules })
    running = false
    await vi.advanceTimersByTimeAsync(5100)
    await waitFor(() => { expect(screen.queryByTestId('schedule-running')).toBeNull() })
    const reads = schedules.mock.calls.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(schedules.mock.calls.length).toBe(reads)
  })
})

describe('Tâches planifiées, the briefing migrated', () => {
  const row = (id: string, name: string): Record<string, unknown> => ({ id, name, at: '07:30', enabled: true })
  const screenOf = async (tasks: readonly Record<string, unknown>[]): Promise<void> => {
    cleanup()
    const api = { automations: async () => ({ items: [row('auto_briefing', 'Briefing'), row('auto_x', 'Autre')] }) }
    const face = faceOf(...tasks)
    render((
      <ScheduledScreen
        api={api as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations
        tasks={{ face, agents: [], where: () => 'ma lane' }}
      />
    ))
    await screen.findAllByTestId('scheduled-row')
  }
  it('one line only: the task replaces the former automation, the others stay', async () => {
    await screenOf([task({ kind: 'briefing' })])
    await waitFor(() => { expect(screen.getAllByTestId('scheduled-row')).toHaveLength(1) })
    expect(screen.getByTestId('scheduled-row').textContent).toContain('Autre')
    expect(screen.getByTestId('schedule-row').textContent).toContain('Briefing du matin')
  })
  it('a task that is not the briefing hides nothing', async () => {
    await screenOf([task({ kind: 'custom' })])
    await screen.findByTestId('schedule-row')
    expect(screen.getAllByTestId('scheduled-row')).toHaveLength(2)
  })
})

describe('who ran it', () => {
  it('said on the published result, by name; nothing for a run of its cadence or another shape', () => {
    const said = (mission: Record<string, unknown>): string | null | undefined => {
      cleanup()
      const m = {
        id: 'm', channelId: 'c', author: { kind: 'system' }, text: 'x', mentions: [], createdAt: at, updatedAt: at,
        mission: { id: 'r', kind: 'scheduled', title: 'x', status: 'done', ...mission },
      } as unknown as ChatMessage
      render(<WebMessage message={m} header agents={new Map()} cards={[]} canDecide onDecide={vi.fn()} names={{ [you]: 'Stéphane' }} t={chatFrench} />)
      return screen.queryByTestId('mission-launched-by')?.textContent
    }
    expect(said({ launchedBy: you })).toBe('lancée par Stéphane')
    for (const odd of [undefined, 7, '', 'the model says so', {}]) expect(said({ launchedBy: odd })).toBeUndefined()
  })
})

describe('Tâches planifiées, every task the reader may read', () => {
  it('read without a filter, each with where it publishes; a member reads no automation', async () => {
    const schedules = vi.fn(async () => [task(), task({ id: 'sch_2', title: 'Relance', destination: { kind: 'channel', channelId: 'chn_x' } })])
    const automations = vi.fn(async () => ({ items: [] }))
    render((
      <ScheduledScreen
        api={{ automations } as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations={false}
        missions={[{ id: 'm' } as never]}
        tasks={{ face: { schedules }, agents: [], where: d => (d.kind === 'lane' ? 'ma lane' : 'un canal que vous ne lisez pas') }}
      />
    ))
    const lines = await screen.findAllByTestId('schedule-row')
    expect(schedules).toHaveBeenCalledWith({})
    expect(lines.map(l => l.textContent)).toEqual([
      expect.stringContaining('Résultat dans ma lane'), expect.stringContaining('Résultat dans un canal que vous ne lisez pas'),
    ])
    expect(automations).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText('Derniers passages')).toBeNull()
  })
  it('the double serves them all without a filter', async () => {
    const chat = createMockChat({ you, agents: [], channels: [], schedules: [task(), task({ id: 'sch_2', agentId: 'agt_2' })] }, () => Date.parse(at))
    expect(await chat.schedules({})).toHaveLength(2)
  })
})

describe('the morning briefing\'s task', () => {
  it('paused, never deleted: the screen follows can.delete; a refusal is said in fixed words', async () => {
    const briefing = task({ kind: 'briefing', can: { pause: true, resume: false, delete: false, run: true } })
    await draw(faceOf(briefing))
    expect(screen.getByRole('button', { name: 'Mettre en pause' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Supprimer' })).toBeNull()
    const deleteSchedule = async (): Promise<void> => { throw new ChatRefusal('raw', 409, 'briefing-is-kept') }
    await draw({ schedules: async () => [task({ kind: 'briefing', can: { delete: true } })], deleteSchedule })
    fireEvent.click(screen.getByRole('button', { name: 'Supprimer' }))
    const confirm = screen.getAllByRole('button').find(b => b.textContent !== 'Annuler' && b.getAttribute('data-tone') === 'danger')
    if (confirm !== undefined) fireEvent.click(confirm)
    expect((await screen.findByRole('alert')).textContent).toBe('Le briefing du matin se suspend, il ne se supprime pas.')
  })
})

describe('C on #187', () => {
  it('a member who is not the owner sees neither automations nor « Derniers passages »', async () => {
    const automations = vi.fn(async () => ({ items: [{ id: 'auto_x', name: 'Autre', at: '07:30', enabled: true }] }))
    render((
      <ScheduledScreen
        api={{ automations } as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations={false}
        missions={[{ id: 'm', kind: 'briefing', prompt: 'x', status: 'done', createdBy: you, createdAt: at }]}
        tasks={{ face: faceOf(task()), agents: [], where: () => 'ma lane' }}
      />
    ))
    await screen.findByTestId('schedule-row')
    expect(automations).not.toHaveBeenCalled()
    expect(screen.queryByTestId('scheduled-row')).toBeNull()
    expect(screen.queryByText('Derniers passages')).toBeNull()
    expect(screen.queryByText('Chargement…')).toBeNull()
  })

  it('a refusal of a code the page does not know reads the generic sentence, never the served text', async () => {
    await draw({ schedules: async () => [task()], runSchedule: async () => { throw new ChatRefusal('sk-live 10.0.0.4 boom', 409, 'quota-exploded') } })
    click()
    const said = (await screen.findByRole('alert')).textContent ?? ''
    expect(said).toBe('Les tâches ne répondent pas pour l\'instant : réessayez dans un moment.')
    expect(document.body.textContent).not.toMatch(/sk-live|10\.0\.0\.4|quota/u)
  })
})

describe('« Lancer maintenant » says its bound beside it (coordination, 11/12)', () => {
  const agent = (over: Record<string, unknown> = {}): ChatAgent => ({
    id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'openai', model: 'gpt-4.1', eurPerMonth: 5, eurThisMonth: 1.5, ...over,
  }) as unknown as ChatAgent
  const drawWith = async (agents: readonly ChatAgent[], rows: readonly Record<string, unknown>[] = [task()]): Promise<void> => {
    cleanup()
    render(<ScheduleList face={faceOf(...rows)} query={{ channelId: 'chn_1' }} agents={agents} t={chatFrench} />)
    await screen.findByTestId('schedule-row')
  }

  it('one click, and what the agent may still spend this month next to it', async () => {
    await drawWith([agent()])
    expect(button()).toBeTruthy()
    expect(screen.getByTestId('schedule-run-left').textContent).toBe(`Reste ${euros(3.5)} ce mois-ci`)
  })

  it('a ceiling reached: « Reste 0 », never a negative sum', async () => {
    await drawWith([agent({ eurThisMonth: 7 })])
    expect(screen.getByTestId('schedule-run-left').textContent).toBe(`Reste ${euros(0)} ce mois-ci`)
  })

  it('no run offered, or the agent unknown: nothing said', async () => {
    await drawWith([agent()], [task({ can: { run: false } })])
    expect(screen.queryByTestId('schedule-run-left')).toBeNull()
    await drawWith([])
    expect(screen.queryByTestId('schedule-run-left')).toBeNull()
  })
})
