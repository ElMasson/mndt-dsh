/**
 * POST /members/applied: the gateway tells the API a change the members service
 * applied. Journalled only when the role table already says the same, by someone
 * who may change roles; a removal takes the person's connections with them.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { fileGrants } from '../src/grants.ts'

const owner = 'duke@datanalysis.re'
const viewer = 'viewer@datanalysis.re'
const operator = 'jdoe@datanalysis.re'
const SECRET = 'gateway-secret-for-tests'
const as = (who: string) => ({ 'x-forwarded-email': who, 'x-mndt-gateway': SECRET })

function teamApi(rows: readonly unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'applied-'))
  writeFileSync(join(dir, 'grants.json'), JSON.stringify({ grants: rows }))
  const service = new WorkbenchService({ store: new MemoryStore() })
  const removed: string[] = []
  const api = createMndtApi({
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants: fileGrants(join(dir, 'grants.json')),
    rolesFrom: 'members',
    connections: { vault: { removeMember: async (subject: string) => { removed.push(subject); return 1 } } } as never,
  })
  const journal = async () => (await service.events()).filter(event => event.action === 'member.role').map(event => `${event.actor} ${event.subject ?? ''} ${event.detail ?? ''}`)
  return { api, removed, journal }
}

const post = (body: unknown, who = owner) => ({ method: 'POST', path: '/members/applied', headers: as(who), body: JSON.stringify(body) })

describe('POST /members/applied', () => {
  it('journals an addition the table already holds', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
    const answer = await t.api(post({ subject: operator, before: null, after: 'operator' }))
    expect(answer).toMatchObject({ status: 200, body: { recorded: true } })
    expect(await t.journal()).toEqual([`${owner} ${operator} none -> operator: applied`])
    expect(t.removed).toEqual([])
  })

  it('journals a removal and removes the person\'s connections', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }])
    expect((await t.api(post({ subject: viewer, before: 'viewer', after: null }))).status).toBe(200)
    expect(await t.journal()).toEqual([`${owner} ${viewer} viewer -> none: applied`])
    expect(t.removed).toEqual([viewer])
  })

  it('journals nothing the table does not say, nor for someone who may not change roles', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }])
    expect((await t.api(post({ subject: viewer, before: 'viewer', after: null }))).body).toMatchObject({ code: 'not-applied' })
    expect((await t.api(post({ subject: 'x@datanalysis.re', before: null, after: null }, viewer))).status).toBe(403)
    expect((await t.api(post({ subject: viewer }))).body).toMatchObject({ code: 'invalid-body' })
    expect(await t.journal()).toEqual([])
    expect(t.removed).toEqual([])
  })

  it('serves the page « members » as where the roles come from', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }])
    const state = await t.api({ method: 'GET', path: '/state', headers: as(owner) })
    expect((state.body as { page?: { rolesFrom?: string } }).page?.rolesFrom).toBe('members')
  })
})
