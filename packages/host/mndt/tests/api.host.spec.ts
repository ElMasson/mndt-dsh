import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../src/core/index.ts'
import { WorkbenchService } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import type { MissionRunner } from '../src/api.ts'
import { localGrants } from '../src/index.ts'

const owner = 'duke@datanalysis.re'
const viewer = 'contact@datanalysis.re'

/** A runner that produces a fixed brief. */
function fakeRunner(markdown = '## Points du jour\n\nRien de bloquant.'): MissionRunner {
  return { run: async () => ({ title: 'Briefing du jour', markdown, sources: [] }) }
}

/** An API wired for tests, with a real service in memory. */
function bench(runner: MissionRunner = fakeRunner(), operator?: string) {
  const service = new WorkbenchService({ store: new MemoryStore() })
  const api = createMndtApi({
    service,
    runner,
    identity: {
      tokens: {
        'tok-owner': { user: owner },
        'tok-viewer': { user: viewer },
        ...(operator === undefined ? {} : { 'tok-operator': { user: operator } }),
      },
    },
    grants: {
      grants: async () => ({
        ok: true,
        grants: [
          { subject: owner, role: 'owner' },
          { subject: viewer, role: 'viewer' },
          ...(operator === undefined ? [] : [{ subject: operator, role: 'admin' as const }]),
        ],
      }),
    },
    connectors: async () => ([{ module: 'mcp-client-attio', server: 'attio', enabled: true }]),
  })
  return { api, service }
}

const asOwner = { authorization: 'Bearer tok-owner' }
const asOperator = { authorization: 'Bearer tok-operator' }
const asViewer = { authorization: 'Bearer tok-viewer' }

describe('duke api', () => {
  it('answers health without credentials', async () => {
    const { api } = bench()
    const response = await api({ method: 'GET', path: '/health' })
    expect(response.status).toBe(200)
  })

  it('applies the daily cap of a mandate to its delegate', async () => {
    const operator = 'smarion@datanalysis.re'
    const { api } = bench(fakeRunner(), operator)
    const created = await api({
      method: 'POST', path: '/mandates', ...asOwner,
      body: JSON.stringify({ delegataire: operator, purpose: 'cadre', dailyCap: 1, expiresOn: '2027-01-31' }),
    })
    expect(created.status).toBe(201)
    const mandate = (created.body as { id: string }).id
    const signed = await api({ method: 'POST', path: `/mandates/${mandate}/sign`, ...asOperator, body: JSON.stringify({}) })
    expect(signed.status).toBe(200)
    const first = await api({
      method: 'POST', path: '/missions', ...asOperator,
      body: JSON.stringify({ kind: 'custom', prompt: 'premier', mandateId: mandate }),
    })
    expect(first.status).toBe(201)
    const second = await api({
      method: 'POST', path: '/missions', ...asOperator,
      body: JSON.stringify({ kind: 'custom', prompt: 'second', mandateId: mandate }),
    })
    expect(second.status).toBe(403)
    const reason = (second.body as { error?: string }).error ?? ''
    expect(reason.length).toBeGreaterThan(0)
    expect(reason.toLowerCase()).toContain('daily limit')
  })

  it('searches the whole state, not only the loaded page', async () => {
    const { api, service } = bench()
    await service.createMission({ kind: 'custom', prompt: 'revue de compte annuelle', createdBy: owner, visibility: 'team' })
    const found = await api({ method: 'GET', path: '/search', query: { q: 'annuelle' }, ...asOwner })
    expect(found.status).toBe(200)
    const hits = (found.body as { hits: { kind: string; label: string }[] }).hits
    expect(hits.some(hit => hit.kind === 'mission' && hit.label.includes('annuelle'))).toBe(true)
    const empty = await api({ method: 'GET', path: '/search', query: { q: '' }, ...asOwner })
    expect((empty.body as { hits: unknown[] }).hits).toEqual([])
    const brief = await service.createMission({ kind: 'custom', prompt: 'synthese', createdBy: owner, visibility: 'team' })
    await service.startMission(brief.id, 'session-1')
    await service.completeMission(brief.id, { title: 'Synthese', markdown: '# indicateur cle corps' })
    const byBrief = await api({ method: 'GET', path: '/search', query: { q: 'indicateur' }, ...asOwner })
    expect((byBrief.body as { hits: { kind: string }[] }).hits.some(hit => hit.kind === 'brief')).toBe(true)
  })

  it('publishes a small metrics document for monitoring', async () => {
    const { api } = bench()
    const response = await api({ method: 'GET', path: '/metrics', ...asOwner })
    expect(response.status).toBe(200)
    const metrics = response.body as { up: number; missions: { done: number }; approvalsPending: number; automationsEnabled: number }
    expect(metrics.up).toBe(1)
    expect(typeof metrics.missions.done).toBe('number')
    expect(metrics.approvalsPending).toBeGreaterThanOrEqual(0)
    expect(typeof metrics.automationsEnabled).toBe('number')
  })

  it('serves the page state to the person the proxy proved, with their own rights', async () => {
    const { api } = bench()
    const asOwnerState = await api({ method: 'GET', path: '/state', ...asOwner })
    const asViewerState = await api({ method: 'GET', path: '/state', ...asViewer })
    expect(asOwnerState.status).toBe(200)
    expect(asViewerState.status).toBe(200)
    const ownerPage = (asOwnerState.body as { page: { you: string; canWrite: boolean } }).page
    const viewerPage = (asViewerState.body as { page: { you: string; canWrite: boolean } }).page
    expect(ownerPage.you).toBe(owner)
    expect(viewerPage.you).toBe(viewer)
    expect(ownerPage.canWrite).toBe(true)
    expect(viewerPage.canWrite).toBe(false)
  })

  it('refuses every other route without a proven identity', async () => {
    const { api } = bench()
    for (const path of ['/me', '/missions', '/briefs', '/approvals', '/memory', '/connectors']) {
      const response = await api({ method: 'GET', path })
      expect(response.status).toBe(401)
      expect(response.body).toMatchObject({ error: expect.stringContaining('required') as never })
    }
  })

  it('names the caller the token proves', async () => {
    const { api } = bench()
    const response = await api({ method: 'GET', path: '/me', ...asOwner })
    // The role comes with the e-mail: the team screen shows « Mode avancé » to the owner only.
    // Solo (no sign-on proxy): the person at the workstation has the shell.
    expect(response.body).toEqual({ you: owner, role: 'owner', shell: true })
  })

  it('lets an owner run a mission and returns the produced brief', async () => {
    const { api } = bench()
    const response = await api({
      method: 'POST',
      path: '/missions',
      ...asOwner,
      body: JSON.stringify({ kind: 'briefing', prompt: 'Prepare the morning briefing' }),
    })

    expect(response.status).toBe(201)
    const body = response.body as { mission: { status: string; createdBy: string }; brief: { markdown: string; status: string } }
    expect(body.mission.status).toBe('done')
    expect(body.mission.createdBy).toBe(owner)
    expect(body.brief.markdown).toContain('Points du jour')
    expect(body.brief.status).toBe('draft')
  })

  it('refuses a mission from a viewer, with the reason', async () => {
    const { api } = bench()
    const response = await api({
      method: 'POST',
      path: '/missions',
      ...asViewer,
      body: JSON.stringify({ kind: 'briefing', prompt: 'x' }),
    })

    expect(response.status).toBe(403)
    expect((response.body as { error: string }).error).toContain('does not hold workflows.write')
  })

  it('reports a failed run as a failure, never as an empty brief', async () => {
    const { api } = bench({ run: async () => { throw new Error('the agent turn failed: model refused') } })
    const response = await api({
      method: 'POST',
      path: '/missions',
      ...asOwner,
      body: JSON.stringify({ kind: 'briefing', prompt: 'x' }),
    })

    expect(response.status).toBe(502)
    const body = response.body as { error: string; mission: { status: string; error: string; reasonKind: string } }
    // The host's sentence, never the runtime's words (those go to the operator's log).
    expect(body.error).toBe('Erreur pendant l’exécution.')
    expect(body.mission).toMatchObject({ status: 'failed', error: 'Erreur pendant l’exécution.', reasonKind: 'failed' })
    expect(JSON.stringify(body)).not.toContain('model refused')
  })

  it('keeps a private mission to its author', async () => {
    const { api } = bench()
    const created = await api({
      method: 'POST',
      path: '/missions',
      ...asOwner,
      body: JSON.stringify({ kind: 'custom', prompt: 'x', visibility: 'private' }),
    })
    const id = (created.body as { mission: { id: string } }).mission.id

    expect((await api({ method: 'GET', path: `/missions/${id}`, ...asOwner })).status).toBe(200)
    // Unreadable reads as absent (visibility.ts), never as « private to <author> ».
    const seenByViewer = await api({ method: 'GET', path: `/missions/${id}`, ...asViewer })
    expect(seenByViewer.status).toBe(404)
    expect(JSON.stringify(seenByViewer.body)).not.toContain('@')
    const list = await api({ method: 'GET', path: '/missions', ...asViewer })
    expect((list.body as { missions: unknown[] }).missions).toHaveLength(0)
  })

  it('holds an external action until a person with rights decides', async () => {
    const { api } = bench()
    const requested = await api({
      method: 'POST',
      path: '/approvals',
      ...asOwner,
      body: JSON.stringify({ kind: 'send-email', title: 'Relance facture', payload: { to: 'client@example.com' } }),
    })
    expect(requested.status).toBe(201)
    const id = (requested.body as { approval: { id: string } }).approval.id

    const byViewer = await api({
      method: 'POST',
      path: `/approvals/${id}/decide`,
      ...asViewer,
      body: JSON.stringify({ decision: 'approved' }),
    })
    // A card outside any channel is read by the one who asked it and those who
    // may decide: a viewer who did neither does not see it, so it reads as absent.
    expect(byViewer.status).toBe(404)

    const byOwner = await api({
      method: 'POST',
      path: `/approvals/${id}/decide`,
      ...asOwner,
      body: JSON.stringify({ decision: 'approved' }),
    })
    expect(byOwner.status).toBe(200)
    expect((byOwner.body as { approval: { state: string } }).approval.state).toBe('approved')
  })

  it('keeps memory and shows it back, newest first', async () => {
    const { api } = bench()
    await api({ method: 'POST', path: '/memory', ...asOwner, body: JSON.stringify({ scope: 'team', kind: 'decision', text: 'Point quotidien à 8h30.' }) })
    await api({ method: 'POST', path: '/memory', ...asOwner, body: JSON.stringify({ scope: 'team', kind: 'fact', text: 'Deux clients en renouvellement.' }) })

    const response = await api({ method: 'GET', path: '/memory', ...asOwner })
    const body = response.body as { memories: { text: string }[] }
    expect(body.memories).toHaveLength(2)
    expect(body.memories[0]?.text).toContain('renouvellement')
  })

  it('lists the mounted connectors', async () => {
    const { api } = bench()
    const response = await api({ method: 'GET', path: '/connectors', ...asOwner })
    // memory: whether this space has a memory base (its tools are offered only then); connections: whether its
    // members keep personal connections (propose_connection is offered only then).
    expect(response.body).toEqual({ connectors: [{ module: 'mcp-client-attio', server: 'attio', enabled: true }], memory: false, connections: false })
  })

  it('serves the product history', async () => {
    const { api } = bench()
    await api({
      method: 'POST',
      path: '/missions',
      ...asOwner,
      body: JSON.stringify({ kind: 'briefing', prompt: 'x' }),
    })
    const response = await api({ method: 'GET', path: '/events', ...asOwner })
    const body = response.body as { events: { action: string }[] }
    expect(body.events.map(event => event.action)).toEqual(['mission.queued', 'mission.started', 'mission.done'])
  })
})

describe('solo mode', () => {
  it('refuses writes when nobody is nominated as owner', async () => {
    const source = localGrants(undefined)
    const decision = await source.grants()
    expect(decision.ok).toBe(false)
  })
})

describe('hybrid sharing', () => {
  it('keeps a mission a person starts private until they share it', async () => {
    const { api } = bench()
    const created = await api({ method: 'POST', path: '/missions', ...asOwner, body: JSON.stringify({ kind: 'custom', prompt: 'prepare une note' }) })
    expect(created.status).toBe(201)
    const mission = (created.body as { mission: { id: string; visibility: string } }).mission
    expect(mission.visibility).toBe('private')

    const ownerList = await api({ method: 'GET', path: '/missions', ...asOwner })
    const viewerList = await api({ method: 'GET', path: '/missions', ...asViewer })
    expect((ownerList.body as { missions: { id: string }[] }).missions.map(row => row.id)).toContain(mission.id)
    expect((viewerList.body as { missions: { id: string }[] }).missions.map(row => row.id)).not.toContain(mission.id)
  })

  it('shows a shared mission and its brief to the whole team', async () => {
    const { api } = bench()
    const created = await api({ method: 'POST', path: '/missions', ...asOwner, body: JSON.stringify({ kind: 'custom', prompt: 'prepare une note' }) })
    const mission = (created.body as { mission: { id: string } }).mission
    // This runner holds no policy: what the mission read is not known, so its author is asked.
    const asked = await api({ method: 'POST', path: `/missions/${mission.id}/visibility`, ...asOwner, body: JSON.stringify({ visibility: 'team' }) })
    expect(asked).toMatchObject({ status: 409, body: { code: 'personal-confirm' } })
    const shared = await api({
      method: 'POST', path: `/missions/${mission.id}/visibility`, ...asOwner, body: JSON.stringify({ visibility: 'team', confirmPersonal: true }),
    })
    expect(shared.status).toBe(200)
    expect((shared.body as { mission: { visibility: string } }).mission.visibility).toBe('team')

    const viewerMissions = await api({ method: 'GET', path: '/missions', ...asViewer })
    expect((viewerMissions.body as { missions: { id: string }[] }).missions.map(row => row.id)).toContain(mission.id)
    const viewerBriefs = await api({ method: 'GET', path: '/briefs', ...asViewer })
    expect((viewerBriefs.body as { briefs: unknown[] }).briefs.length).toBeGreaterThan(0)
  })

  it('refuses a share the caller has no right to make', async () => {
    const { api } = bench()
    const created = await api({ method: 'POST', path: '/missions', ...asOwner, body: JSON.stringify({ kind: 'custom', prompt: 'prepare une note' }) })
    const mission = (created.body as { mission: { id: string } }).mission
    // Private to the owner: the viewer cannot read it, so it is absent to them.
    const refused = await api({ method: 'POST', path: `/missions/${mission.id}/visibility`, ...asViewer, body: JSON.stringify({ visibility: 'team' }) })
    expect(refused.status).toBe(404)
    // Shared: the viewer reads it, and still may not change who reads it.
    const shared = await api({ method: 'POST', path: '/missions', ...asOwner, body: JSON.stringify({ kind: 'custom', prompt: 'note partagee', visibility: 'team' }) })
    const sharedId = (shared.body as { mission: { id: string } }).mission.id
    const forbidden = await api({ method: 'POST', path: `/missions/${sharedId}/visibility`, ...asViewer, body: JSON.stringify({ visibility: 'private' }) })
    expect(forbidden.status).toBe(403)
  })

  it('keeps a note personal until it is shared', async () => {
    const { api } = bench()
    const created = await api({ method: 'POST', path: '/memory', ...asOwner, body: JSON.stringify({ kind: 'fact', text: 'le client EXCO attend une relance' }) })
    expect(created.status).toBe(201)
    const note = (created.body as { memory: { id: string; scope: string } }).memory
    expect(note.scope).toBe('user')
    const viewerNotes = await api({ method: 'GET', path: '/memory', ...asViewer })
    expect((viewerNotes.body as { memories: { id: string }[] }).memories.map(row => row.id)).not.toContain(note.id)

    const shared = await api({ method: 'POST', path: `/memory/${note.id}/scope`, ...asOwner, body: JSON.stringify({ scope: 'team' }) })
    expect(shared.status).toBe(200)
    const afterShare = await api({ method: 'GET', path: '/memory', ...asViewer })
    expect((afterShare.body as { memories: { id: string }[] }).memories.map(row => row.id)).toContain(note.id)
  })
})

describe('mission tracking routes', () => {
  it('cancels a waiting mission and retries a failed one', async () => {
    const { api, service } = bench()
    const waiting = await service.createMission({ kind: 'custom', prompt: 'attente', createdBy: owner, visibility: 'team' })
    const cancelled = await api({ method: 'POST', path: `/missions/${waiting.id}/cancel`, ...asOwner })
    expect(cancelled.status).toBe(200)
    expect((cancelled.body as { status: string }).status).toBe('failed')

    const failed = await service.createMission({ kind: 'custom', prompt: 'panne', createdBy: owner, visibility: 'team' })
    await service.startMission(failed.id, 'session-1')
    await service.failMission(failed.id, 'panne du modele')
    const retried = await api({ method: 'POST', path: `/missions/${failed.id}/retry`, ...asOwner })
    expect(retried.status).toBe(201)
    const retriedBody = retried.body as { mission: { prompt: string; status: string } }
    expect(retriedBody.mission.prompt).toBe('panne')
    expect(retriedBody.mission.status).toBe('done')
  })

  it('refuses to cancel a finished mission and to retry a waiting one', async () => {
    const { api, service } = bench()
    const done = await service.createMission({ kind: 'custom', prompt: 'fini', createdBy: owner, visibility: 'team' })
    await service.startMission(done.id, 'session-1')
    await service.completeMission(done.id, { title: 'T', markdown: 'M' })
    const refusedCancel = await api({ method: 'POST', path: `/missions/${done.id}/cancel`, ...asOwner })
    expect(refusedCancel.status).toBe(409)
    const waiting = await service.createMission({ kind: 'custom', prompt: 'attente', createdBy: owner, visibility: 'team' })
    const refusedRetry = await api({ method: 'POST', path: `/missions/${waiting.id}/retry`, ...asOwner })
    expect(refusedRetry.status).toBe(409)
  })
})
