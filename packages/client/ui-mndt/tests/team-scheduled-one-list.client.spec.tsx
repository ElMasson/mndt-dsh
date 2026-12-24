// @vitest-environment jsdom
/**
 * Tâches planifiées, four defects seen in prod (23/12): every time in the space's zone, said once; one list
 * and one word (« Mettre en pause »); « terminé », never « abouti »; « Derniers passages » by the task's name.
 * And « Nouveau message »: where the message is written is said, and an unmatched search says what to type.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatFrench } from '../src/client/chatLocales.ts'
import { NewDirectScreen } from '../src/client/directs.tsx'
import type { MissionRow } from '../src/client/face.ts'
import type { ScheduleFace } from '../src/client/schedule.tsx'
import { ScheduledScreen } from '../src/client/scheduledScreen.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
// 05:00 UTC is 09:00 at La Réunion (UTC+4), 06:00 in a Paris browser.
const ran = '2026-12-23T05:00:00.000Z'
const automation = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'auto_relance', name: 'Relance des approbations', at: '09:00', enabled: true, lastRunAt: ran, lastOutcome: 'done', ...over,
})
const task = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'sch_1', title: 'Point trésorerie', agentId: 'agt_1', state: 'active', nextRuns: ['2026-12-24T05:00:00.000Z'],
  timeZone: 'Indian/Reunion', lastRunAt: ran, lastStatus: 'done', destination: { kind: 'lane', member: you },
  can: { pause: true, resume: true, delete: false, run: false }, ...over,
})
const mission = (over: Partial<MissionRow> = {}): MissionRow => ({
  id: 'msn_1', kind: 'scheduled', prompt: 'Relis les approbations en attente et relance chaque demandeur par son canal.',
  status: 'done', createdBy: you, createdAt: ran, title: 'Relance des approbations', ...over,
})
const draw = async (
  items: readonly Record<string, unknown>[],
  tasks: readonly Record<string, unknown>[],
  missions: readonly MissionRow[] = [],
): Promise<void> => {
  const face: ScheduleFace = { schedules: async () => tasks, pauseSchedule: vi.fn(async () => undefined) }
  const api = {
    automations: async () => ({ items, timeZone: 'Indian/Reunion' }),
    toggleAutomation: vi.fn(async () => ({ ok: true })),
  }
  render((
    <ScheduledScreen
      api={api as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations missions={missions}
      tasks={{ face, agents: [], where: () => 'ma lane' }}
    />
  ))
  await screen.findAllByTestId('scheduled-row')
  if (tasks.length > 0) await screen.findAllByTestId('schedule-row')
}

describe('Tâches planifiées: the space\'s hour, said once', () => {
  it('a last run at 09:00 La Réunion reads 09:00 on every line, the zone written once', async () => {
    await draw([automation()], [task()], [mission()])
    expect(screen.getByTestId('scheduled-zone').textContent).toBe('Heures de cette page : heure de La Réunion.')
    expect(screen.getAllByTestId('scheduled-zone')).toHaveLength(1)
    expect(screen.getByTestId('scheduled-last').textContent).toMatch(/09:00/u)
    expect(screen.getByTestId('scheduled-last').textContent).not.toMatch(/06:00/u)
    expect(screen.getByTestId('schedule-row').textContent).toMatch(/dernier :[^·]*09:00/u)
    expect(screen.getByTestId('recent-run').textContent).toMatch(/09:00/u)
    // No zone said again on a line.
    expect(screen.getByTestId('scheduled-row').textContent).not.toMatch(/heure de La Réunion/u)
  })
})

describe('Tâches planifiées: one list, one word', () => {
  it('the automations and the agents\' tasks in one list, « Mettre en pause » on each, never « Suspendre »', async () => {
    await draw([automation(), automation({ id: 'auto_old', name: 'Ancienne', enabled: false })], [task()])
    const list = screen.getByTestId('scheduled-list')
    expect(within(list).getAllByTestId('scheduled-row')).toHaveLength(2)
    expect(within(list).getByTestId('schedule-row')).toBeTruthy()
    expect(screen.queryByTestId('schedule-list')).toBeNull()
    expect(within(list).getAllByRole('button', { name: 'Mettre en pause' })).toHaveLength(2)
    expect(within(list).getByRole('button', { name: 'Reprendre' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Suspendre' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Activer' })).toBeNull()
    const old = within(list).getAllByTestId('scheduled-row')[1] as HTMLElement
    expect(within(old).getByTestId('scheduled-state').textContent).toBe('en pause')
  })

  it('« terminé », never « abouti »: we do not know the aim was reached', async () => {
    await draw([automation()], [task()], [mission()])
    expect(screen.getByTestId('scheduled-last').textContent).toMatch(/· terminé$/u)
    expect(screen.getByTestId('schedule-row').textContent).toMatch(/· terminé/u)
    expect(screen.getByTestId('recent-run-status').textContent).toBe('terminé')
    expect(document.body.textContent).not.toMatch(/abouti/u)
  })

  it('nothing at all: no empty list drawn, the empty sentence said', async () => {
    const api = { automations: async () => ({ items: [], timeZone: 'Indian/Reunion' }) }
    render(<ScheduledScreen api={api as never} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} automations />)
    await screen.findByText('Aucune tâche planifiée pour l\'instant.')
    expect(screen.getByTestId('scheduled-list').childElementCount).toBe(0)
    expect(screen.queryByTestId('scheduled-zone')).toBeNull()
  })
})

describe('Derniers passages: by the task\'s name', () => {
  it('the name served on the mission; the instruction only for a mission with no name', async () => {
    await draw([automation()], [], [mission(), (({ title: _title, ...row }) => row)(mission({ id: 'msn_2', prompt: 'Résume la réunion Orange.' }))])
    const runs = screen.getAllByTestId('recent-run')
    expect(runs[0]?.textContent).toMatch(/^Relance des approbations · /u)
    expect(runs[0]?.textContent).not.toMatch(/Relis les approbations/u)
    expect(runs[1]?.textContent).toMatch(/^Résume la réunion Orange\. · /u)
  })
})

describe('Nouveau message: what goes in « À »', () => {
  const sophie = 'sophie@datanalysis.re'
  it('the field says it wants a colleague, the line under it says where the message is written', () => {
    render(<NewDirectScreen members={[sophie]} names={{ [sophie]: 'Sophie' }} onOpen={vi.fn()} t={chatFrench} />)
    const field = screen.getByPlaceholderText('Nom ou adresse d\'un collègue')
    expect(screen.getByTestId('direct-later').textContent).toBe('Tu écriras ton message une fois la conversation ouverte.')
    expect(field.getAttribute('aria-describedby')).toBe('direct-later')
  })

  it('alone in the space: said in place of the field, nothing to open', () => {
    render(<NewDirectScreen members={[]} alone names={{}} onOpen={vi.fn()} t={chatFrench} />)
    expect(screen.getByTestId('direct-space-alone').textContent).toBe('Tu es seul dans cet espace pour l\'instant.')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ouvrir' })).toBeNull()
    expect(screen.queryByText(/Aucun membre ne correspond/u)).toBeNull()
  })

  it('a list not read yet is never taken for « alone »: the field stays', () => {
    render(<NewDirectScreen members={[]} names={{}} onOpen={vi.fn()} t={chatFrench} />)
    expect(screen.queryByTestId('direct-space-alone')).toBeNull()
    expect(screen.getByPlaceholderText('Nom ou adresse d\'un collègue')).toBeTruthy()
  })

  it('a message pasted in « À »: no member, and what to type instead', async () => {
    render(<NewDirectScreen members={[sophie]} names={{ [sophie]: 'Sophie' }} onOpen={vi.fn()} t={chatFrench} />)
    fireEvent.change(screen.getByPlaceholderText('Nom ou adresse d\'un collègue'), { target: { value: 'Bonjour, peux-tu relire le devis ?' } })
    await waitFor(() => {
      expect(screen.getByTestId('direct-no-match').textContent).toBe('Aucun membre ne correspond. Cherche un nom ou une adresse.')
    })
  })
})
