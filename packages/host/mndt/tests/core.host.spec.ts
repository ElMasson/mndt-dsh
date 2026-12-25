import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../src/core/store.ts'
import { MissionStopped, usedWhenStopped, WorkbenchService } from '../src/core/service.ts'

/** A service with a predictable clock and ids. */
function bench(): WorkbenchService {
  let counter = 0
  return new WorkbenchService({
    store: new MemoryStore(),
    now: () => new Date('2026-10-24T08:00:00.000Z'),
    nextId: prefix => `${prefix}_${(counter += 1)}`,
  })
}

const owner = 'duke@datanalysis.re'

describe('missions', () => {
  it('queues a mission with the requester and its instruction', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Prepare the morning briefing', createdBy: owner })

    expect(mission).toMatchObject({ id: 'mis_1', kind: 'briefing', status: 'queued', createdBy: owner, visibility: 'team' })
  })

  it('refuses a mission without an instruction', async () => {
    const workbench = bench()
    await expect(workbench.createMission({ kind: 'briefing', prompt: '   ', createdBy: owner }))
      .rejects.toThrow('a mission needs an instruction')
  })

  it('refuses an unknown kind', async () => {
    const workbench = bench()
    await expect(workbench.createMission({ kind: 'horoscope' as never, prompt: 'x', createdBy: 'a' }))
      .rejects.toThrow('unknown mission kind')
  })

  it('a briefing that ran without the facts keeps it on the mission, for the screen; one with them carries nothing', async () => {
    const workbench = bench()
    const bare = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    await workbench.startMission(bare.id, 'session-1')
    const { mission: without } = await workbench.completeMission(bare.id, { title: 'B', markdown: 'M', toolsUnavailable: ['workbench_facts'] })
    expect(without.toolsUnavailable).toEqual(['workbench_facts'])
    expect((await workbench.getMission(bare.id))?.toolsUnavailable).toEqual(['workbench_facts'])
    const full = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    await workbench.startMission(full.id, 'session-2')
    const { mission: withFacts } = await workbench.completeMission(full.id, { title: 'B', markdown: 'M', toolsUnavailable: [] })
    expect('toolsUnavailable' in withFacts).toBe(false)
  })

  it('runs a mission through a session and produces a brief', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    await workbench.startMission(mission.id, 'session-1')
    const { mission: finished, brief } = await workbench.completeMission(mission.id, {
      title: 'Morning briefing',
      markdown: 'Three things matter today.',
      sources: [{ connector: 'mail', ref: 'm-1', label: 'Mail, 08:01' }],
      tokens: { input: 1200, output: 80 },
    })

    expect(finished).toMatchObject({ status: 'done', briefId: brief.id, tokens: { input: 1200, output: 80 } })
    expect(brief).toMatchObject({ status: 'draft', missionId: mission.id, createdBy: owner })
    expect(await workbench.listBriefs()).toHaveLength(1)
  })

  it('turns an empty result into an honest failure, never an empty success', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    await workbench.startMission(mission.id, 'session-1')

    await expect(workbench.completeMission(mission.id, { title: 'Brief', markdown: '  ' }))
      .rejects.toThrow('produced no usable content')

    const stored = await workbench.getMission(mission.id)
    expect(stored?.status).toBe('failed')
    expect(stored).toMatchObject({ error: 'Le modèle n’a pas répondu.', reasonKind: 'no-answer' })
    expect(await workbench.listBriefs()).toHaveLength(0)
  })

  it('a mission stopped because its person left says so, and keeps what it used', async () => {
    const workbench = new WorkbenchService({ store: new MemoryStore(), warn: () => undefined })
    const mission = await workbench.createMission({ kind: 'account-review', prompt: 'Review', createdBy: owner })
    await workbench.startMission(mission.id, 'session-1')
    const stopped = new MissionStopped({ input: 100_000, output: 1000, cacheRead: 0, cacheWrite: 0 }, 0.101)
    const failed = await workbench.failMission(mission.id, stopped.message, usedWhenStopped(stopped))
    expect(failed).toMatchObject({
      status: 'failed', reasonKind: 'cancelled', error: 'Arrêté : la personne qui l’a lancé n’a plus accès à cet espace.',
      tokens: { input: 100_000, output: 1000 }, eur: 0.101,
    })
  })

  it('serves the host\'s sentence for a failure, and gives the runtime\'s words to the operator\'s log only', async () => {
    const warned: string[] = []
    const workbench = new WorkbenchService({ store: new MemoryStore(), warn: (line) => { warned.push(line) } })
    const mission = await workbench.createMission({ kind: 'account-review', prompt: 'Review', createdBy: owner })
    await workbench.startMission(mission.id, 'session-1')
    const raw = 'the agent turn failed: 502 from upstream req_9a1 shard eu-3'
    const failed = await workbench.failMission(mission.id, raw)

    expect(failed).toMatchObject({ status: 'failed', error: 'Erreur pendant l’exécution.', reasonKind: 'failed' })
    // The journal line served to members says the same sentence.
    const line = (await workbench.snapshot()).events.find(event => event.action === 'mission.failed')
    expect(line?.detail).toBe('Erreur pendant l’exécution.')
    expect(JSON.stringify(await workbench.snapshot())).not.toContain('req_9a1')
    // The runtime's words reach the operator's log, and only it.
    expect(warned).toEqual([`mndt: mission ${mission.id} (account-review) failed: ${raw}`])
  })

  it('refuses to finish a mission that never started', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    await expect(workbench.completeMission(mission.id, { title: 'T', markdown: 'M' }))
      .rejects.toThrow('only a running mission can finish')
  })
})

describe('approvals', () => {
  it('holds an external action until a person decides', async () => {
    const workbench = bench()
    const approval = await workbench.requestApproval({
      kind: 'send-email',
      title: 'Relance facture 2026-014',
      payload: { to: 'client@example.com', subject: 'Facture échue' },
      requestedBy: owner,
    })

    expect(approval.state).toBe('pending')
    expect(await workbench.listApprovals('pending')).toHaveLength(1)

    const decided = await workbench.decideApproval(approval.id, owner, 'approved')
    expect(decided).toMatchObject({ state: 'approved', decidedBy: owner })
    expect(await workbench.listApprovals('pending')).toHaveLength(0)
  })

  it('needs a reason to reject, and only decides once', async () => {
    const workbench = bench()
    const approval = await workbench.requestApproval({ kind: 'publish', title: 'Publier le brief', requestedBy: 'a@b.c' })

    await expect(workbench.decideApproval(approval.id, 'a@b.c', 'rejected')).rejects.toThrow('a rejection needs a reason')
    await workbench.decideApproval(approval.id, 'a@b.c', 'rejected', 'trop tôt')
    await expect(workbench.decideApproval(approval.id, 'a@b.c', 'approved')).rejects.toThrow('already rejected')
  })
})

describe('memory and history', () => {
  it('keeps notes by scope and reads them newest first', async () => {
    const workbench = bench()
    await workbench.remember({ scope: 'team', kind: 'decision', text: 'Le point quotidien est à 8h30.', createdBy: owner })
    await workbench.remember({ scope: 'user', kind: 'preference', text: 'Tutoiement dans les mails internes.', createdBy: owner })

    const team = await workbench.recall({ scope: 'team' })
    expect(team).toHaveLength(1)
    expect(team[0]?.text).toContain('8h30')
  })

  it('writes the history of what happened', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    await workbench.startMission(mission.id, 'session-1')
    await workbench.completeMission(mission.id, { title: 'B', markdown: 'M' })

    expect((await workbench.events()).map(event => event.action)).toEqual(['mission.queued', 'mission.started', 'mission.done'])
  })
})

describe('sharing', () => {
  it('makes the brief follow its mission when the mission is shared or hidden again', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner, visibility: 'private' })
    await workbench.startMission(mission.id, 'session-1')
    const finished = await workbench.completeMission(mission.id, { title: 'B', markdown: 'M' })

    await workbench.setMissionVisibility(mission.id, 'team', { identity: mission.createdBy, confirmed: true })
    const shared = await workbench.getBrief(finished.brief.id)
    expect(shared?.visibility).toBe('team')

    await workbench.setMissionVisibility(mission.id, 'private', { identity: mission.createdBy, confirmed: true })
    const hidden = await workbench.getBrief(finished.brief.id)
    expect(hidden?.visibility).toBe('private')
  })
})

describe('mission tracking', () => {
  it('stops a waiting mission and refuses to stop a finished one', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    const cancelled = await workbench.cancelMission(mission.id, owner, false)
    expect(cancelled.status).toBe('failed')
    expect(cancelled.error).toContain('cancelled by')
    await expect(workbench.cancelMission(mission.id, owner, false)).rejects.toThrow('only a waiting mission')
  })

  it('refuses someone else s cancellation without the administration right', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    await expect(workbench.cancelMission(mission.id, 'autre@datanalysis.re', false)).rejects.toThrow('belongs to')
    const cancelled = await workbench.cancelMission(mission.id, 'admin@datanalysis.re', true)
    expect(cancelled.status).toBe('failed')
  })

  it('retries a failed mission as a fresh one', async () => {
    const workbench = bench()
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner })
    await workbench.startMission(mission.id, 'session-1')
    await workbench.failMission(mission.id, 'panne')
    const retried = await workbench.retryMission(mission.id, owner)
    expect(retried.id).not.toBe(mission.id)
    expect(retried.status).toBe('queued')
    expect(retried.prompt).toBe('Morning')
    await expect(workbench.retryMission(retried.id, owner)).rejects.toThrow('only a failed mission')
  })

  it('a retried mission keeps its name, never its automation', async () => {
    const workbench = new WorkbenchService({ store: new MemoryStore() })
    const mission = await workbench.createMission({ kind: 'briefing', prompt: 'Morning', createdBy: owner, title: 'Point du lundi', automationId: 'aut_1' })
    await workbench.startMission(mission.id, 'session-1')
    await workbench.failMission(mission.id, 'panne')
    const retried = await workbench.retryMission(mission.id, owner)
    expect(retried.title).toBe('Point du lundi')
    expect(retried).not.toHaveProperty('automationId')
    const untitled = await workbench.createMission({ kind: 'briefing', prompt: 'Soir', createdBy: owner })
    await workbench.failMission(untitled.id, 'panne')
    expect(await workbench.retryMission(untitled.id, owner)).not.toHaveProperty('title')
  })
})
