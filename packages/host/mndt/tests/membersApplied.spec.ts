/**
 * POST /members/applied: the gateway tells the API a change the members service
 * applied. Journalled only when the role table already says the same, by someone
 * who may change roles; a removal takes the person's connections with them.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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

function teamApi(rows: readonly unknown[], extra: { signIn?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'applied-'))
  writeFileSync(join(dir, 'grants.json'), JSON.stringify({ grants: rows }))
  if (extra.signIn !== undefined) writeFileSync(join(dir, 'authenticated_emails'), extra.signIn)
  const service = new WorkbenchService({ store: new MemoryStore() })
  const removed: string[] = []
  const api = createMndtApi({
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants: fileGrants(join(dir, 'grants.json')),
    rolesFrom: 'members',
    domainsFiles: { catalog: join(dir, 'domains.json'), members: join(dir, 'member-domains.json') },
    instanceOwner: owner,
    ...(extra.signIn === undefined ? {} : { signInFile: join(dir, 'authenticated_emails') }),
    connections: { vault: { removeMember: async (subject: string) => { removed.push(subject); return 1 } } } as never,
  })
  const journal = async () => (await service.events()).filter(event => event.action === 'member.role').map(event => `${event.actor} ${event.subject ?? ''} ${event.detail ?? ''}`)
  const domains = (): unknown => JSON.parse(readFileSync(join(dir, 'member-domains.json'), 'utf8'))
  const holding = (rows: readonly unknown[]) => { writeFileSync(join(dir, 'member-domains.json'), JSON.stringify({ members: rows })) }
  return { api, removed, journal, domains, holding, domainsFile: join(dir, 'member-domains.json') }
}

const post = (body: unknown, who = owner) => ({ method: 'POST', path: '/members/applied', headers: as(who), body: JSON.stringify(body) })

describe('POST /members/applied', () => {
  it('journals an addition the table already holds', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
    t.holding([{ subject: operator, domains: ['finance'], domainsVersion: 4 }])
    const answer = await t.api(post({ subject: operator, before: null, after: 'operator' }))
    expect(answer).toMatchObject({ status: 200, body: { recorded: true, domainsCleared: true } })
    // Someone who comes back starts with no domain: never given back in silence.
    expect(t.domains()).toEqual({ members: [{ subject: operator, domains: [], domainsVersion: 5 }] })
    expect(await t.journal()).toEqual([`${owner} ${operator} none -> operator: applied`])
    expect(t.removed).toEqual([])
  })

  it('journals a removal and removes the person\'s connections', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }])
    t.holding([{ subject: viewer, domains: ['rh'], domainsVersion: 1 }])
    expect((await t.api(post({ subject: viewer, before: 'viewer', after: null }))).body).toEqual({ recorded: true, domainsCleared: true })
    expect(t.domains()).toEqual({ members: [{ subject: viewer, domains: [], domainsVersion: 2 }] })
    expect(await t.journal()).toEqual([`${owner} ${viewer} viewer -> none: applied`])
    expect(t.removed).toEqual([viewer])
  })

  it('says when the domains could not be cleared', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }])
    writeFileSync(t.domainsFile, '{ broken')
    expect((await t.api(post({ subject: viewer, before: 'viewer', after: null }))).body).toEqual({ recorded: true, domainsCleared: false })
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

describe('GET /members, for the screen', () => {
  const admin = 'adm@datanalysis.re'
  const rows = [
    { subject: owner, role: 'owner', name: 'Stéphane' }, { subject: admin, role: 'admin' },
    { subject: operator, role: 'operator' }, { subject: viewer, role: 'viewer' }, { subject: viewer, role: 'viewer' },
  ]
  type Line = { subject: string; role: string; name?: string; canSignIn?: boolean | null; can: { role: string[]; revoke: boolean } }
  const lines = async (t: ReturnType<typeof teamApi>, who: string) =>
    ((await t.api({ method: 'GET', path: '/members', headers: as(who) })).body as { members: Line[] }).members

  it('gives each person once, with their name, whether they can sign in, and what the reader may do to them', async () => {
    const t = teamApi(rows, { signIn: `# generated\n${owner}\n${admin}\n${operator}\n` })
    expect(await lines(t, owner)).toEqual([
      { subject: owner, role: 'owner', name: 'Stéphane', domains: [], domainsVersion: 0, canSignIn: true, can: { role: [], revoke: false } },
      { subject: admin, role: 'admin', domains: [], domainsVersion: 0, canSignIn: true, can: { role: ['viewer', 'operator', 'owner'], revoke: true } },
      { subject: operator, role: 'operator', domains: [], domainsVersion: 0, canSignIn: true, can: { role: ['viewer', 'admin', 'owner'], revoke: true } },
      { subject: viewer, role: 'viewer', domains: [], domainsVersion: 0, canSignIn: false, can: { role: ['operator', 'admin', 'owner'], revoke: true } },
    ])
  })

  it('an admin may touch only those below them, and nobody themselves', async () => {
    const t = teamApi(rows, { signIn: '' })
    const byAdmin = await lines(t, admin)
    expect(byAdmin.map(line => [line.subject, line.can])).toEqual([
      [owner, { role: [], revoke: false }], [admin, { role: [], revoke: false }],
      [operator, { role: ['viewer'], revoke: true }], [viewer, { role: ['operator'], revoke: true }],
    ])
    expect((await lines(t, viewer)).every(line => line.can.role.length === 0 && !line.can.revoke)).toBe(true)
  })

  it('says it does not know who can sign in when the list cannot be read', async () => {
    const t = teamApi(rows, { signIn: '' })
    const { rmSync } = await import('node:fs')
    rmSync(t.domainsFile.replace('member-domains.json', 'authenticated_emails'))
    expect((await lines(t, owner)).map(line => line.canSignIn)).toEqual([null, null, null, null])
  })
})
