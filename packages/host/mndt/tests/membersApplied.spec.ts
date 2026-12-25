/**
 * POST /members/applied: the gateway tells the API a change the members service
 * applied. Journalled only when the role table already says the same, by someone
 * who may change roles; a removal takes the person's connections with them.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { fileGrants } from '../src/grants.ts'
import { GATEWAY_OWN_HEADERS, gatewayOwnProof } from '../src/identity.ts'
import { createMemberChanges, workbenchTidying } from '../src/members/changes.ts'
import { appendLedger, newChangeId } from '../src/members/ledger.ts'

const owner = 'duke@datanalysis.re'
const viewer = 'viewer@datanalysis.re'
const operator = 'jdoe@datanalysis.re'
const SECRET = 'gateway-secret-for-tests'
const as = (who: string) => ({ 'x-forwarded-email': who, 'x-mndt-gateway': SECRET })

function teamApi(rows: readonly unknown[], extra: { signIn?: string; vault?: (subject: string) => Promise<number> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'applied-'))
  const grantsFile = join(dir, 'grants.json')
  const ledgerFile = join(dir, 'changes.jsonl')
  writeFileSync(grantsFile, JSON.stringify({ grants: rows }))
  if (extra.signIn !== undefined) writeFileSync(join(dir, 'authenticated_emails'), extra.signIn)
  const service = new WorkbenchService({ store: new MemoryStore() })
  const removed: string[] = []
  const warnings: string[] = []
  const grants = fileGrants(grantsFile)
  const vault = {
    eraseMember: async (subject: string, check: () => Promise<'gone' | 'back' | 'unsure'>) => {
      const verdict = await check()
      if (verdict !== 'gone') return { outcome: verdict }
      if (extra.vault !== undefined) return { outcome: 'erased' as const, files: await extra.vault(subject) }
      removed.push(subject)
      return { outcome: 'erased' as const, files: 1 }
    },
    holdsAny: async () => false,
    removeMember: async () => 0,
  }
  const changesFile = join(dir, 'member-changes.json')
  const memberChanges = createMemberChanges({
    grants,
    grantsFile,
    ledgerFile,
    file: changesFile,
    journal: change => service.recordRoleChange(change.actor, change.subject, { before: change.before ?? undefined, after: change.after ?? undefined, outcome: 'applied', id: change.id }),
    ...workbenchTidying({ domainsFile: join(dir, 'member-domains.json'), vault, connectionsRemoved: subject => service.recordConnection(subject, '*', 'removed-with-member') }),
    warn: (line) => { warnings.push(line) },
  })
  const api = createMndtApi({
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants,
    rolesFrom: 'members',
    domainsFiles: { catalog: join(dir, 'domains.json'), members: join(dir, 'member-domains.json') },
    instanceOwner: owner,
    ...(extra.signIn === undefined ? {} : { signInFile: join(dir, 'authenticated_emails') }),
    connections: { vault } as never,
    memberChanges,
  })
  const journal = async () => (await service.events()).filter(event => event.action === 'member.role').map(event => `${event.actor} ${event.subject ?? ''} ${(event.detail ?? '').replace(/ \(chg_[0-9a-z_]+\)$/, '')}`)
  const domains = (): unknown => JSON.parse(readFileSync(join(dir, 'member-domains.json'), 'utf8'))
  const holding = (held: readonly unknown[]) => { writeFileSync(join(dir, 'member-domains.json'), JSON.stringify({ members: held })) }
  /** The members service applied a change: its ledger lines, then the table (members/service.ts). */
  const applied = async (actor: string, subject: string, before: string | null, after: string | null, next: readonly unknown[]) => {
    const id = newChangeId(Date.now())
    await appendLedger(ledgerFile, { id, state: 'intended', subject, actor, at: new Date().toISOString(), before, after })
    writeFileSync(grantsFile, JSON.stringify({ grants: next }))
    await appendLedger(ledgerFile, { id, state: 'applied', at: new Date().toISOString() })
    return id
  }
  /** The table changed by hand: no ledger line. */
  const table = (next: readonly unknown[]) => { writeFileSync(grantsFile, JSON.stringify({ grants: next })) }
  const done = (): unknown => (JSON.parse(readFileSync(changesFile, 'utf8')) as { done: unknown }).done
  return { api, removed, journal, domains, holding, applied, table, memberChanges, done, warnings, grantsFile, ledgerFile, domainsFile: join(dir, 'member-domains.json'), changesFile }
}

/** As the gateway says it, in its own name (deploy/gateway/server.mjs tellApplied). */
const post = (body: unknown, who = owner, path = '/members/applied') => {
  const text = JSON.stringify(body)
  const time = String(Date.now())
  return {
    method: 'POST', path, body: text,
    headers: { ...as(who), [GATEWAY_OWN_HEADERS.time]: time, [GATEWAY_OWN_HEADERS.proof]: gatewayOwnProof(SECRET, '/members/applied', time, who, text) },
  }
}

describe('POST /members/applied', () => {
  it('opens only to the gateway\'s own proof, by every spelling of its path: the relayed secret alone is refused', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }])
    t.holding([{ subject: viewer, domains: ['rh'], domainsVersion: 1 }])
    const body = JSON.stringify({ subject: viewer, before: 'viewer', after: null })
    for (const path of ['/members/applied', '/members/applied/', '//members//applied', '/Members/Applied', '/members%2Fapplied', '/members/./applied']) {
      expect((await t.api({ method: 'POST', path, headers: as(owner), body })).body, path).toMatchObject({ code: 'not-the-gateway' })
    }
    // A proof for another body, or too old.
    const proven = post({ subject: viewer, before: 'viewer', after: null })
    expect((await t.api({ ...proven, body: JSON.stringify({ subject: owner, before: 'owner', after: null }) })).status).toBe(403)
    const old = String(Date.now() - 60_000)
    expect((await t.api({ ...proven, headers: { ...proven.headers, [GATEWAY_OWN_HEADERS.time]: old, [GATEWAY_OWN_HEADERS.proof]: gatewayOwnProof(SECRET, '/members/applied', old, owner, body) } })).status).toBe(403)
    expect(t.removed).toEqual([])
    expect(t.domains()).toEqual({ members: [{ subject: viewer, domains: ['rh'], domainsVersion: 1 }] })
    expect(await t.journal()).toEqual([])
    // With it, under another spelling too: the same route.
    expect((await t.api(post({ subject: viewer, before: 'viewer', after: null }, owner, '/members/applied/'))).status).toBe(200)
  })

  it('journals an addition the ledger names, with its author; one who arrives has no domain', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    t.holding([{ subject: operator, domains: ['finance'], domainsVersion: 4 }])
    await t.applied(owner, operator, null, 'operator', [{ subject: owner, role: 'owner' }, { subject: operator, role: 'operator' }])
    const answer = await t.api(post({ subject: operator, before: null, after: 'operator' }))
    expect(answer).toMatchObject({ status: 200, body: { recorded: true, followed: 'done' } })
    expect(t.domains()).toEqual({ members: [{ subject: operator, domains: [], domainsVersion: 5 }] })
    expect(await t.journal()).toEqual([`${owner} ${operator} none -> operator: applied`])
    expect(t.removed).toEqual([])
  })

  it('journals a removal and removes the person\'s domains and connections', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }])
    await t.memberChanges.follow()
    t.holding([{ subject: viewer, domains: ['rh'], domainsVersion: 1 }])
    await t.applied(owner, viewer, 'viewer', null, [{ subject: owner, role: 'owner' }])
    expect((await t.api(post({ subject: viewer, before: 'viewer', after: null }))).body).toEqual({ recorded: true, followed: 'done' })
    expect(t.domains()).toEqual({ members: [{ subject: viewer, domains: [], domainsVersion: 2 }] })
    expect(await t.journal()).toEqual([`${owner} ${viewer} viewer -> none: applied`])
    expect(t.removed).toEqual([viewer])
  })

  it('the gateway\'s word lost: the next pass journals and erases all the same, once, with the author the ledger names', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }])
    await t.applied(owner, viewer, 'viewer', null, [{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    await t.memberChanges.follow()
    expect(await t.journal()).toEqual([`${owner} ${viewer} viewer -> none: applied`])
    expect(t.removed).toEqual([viewer])
    // The gateway's word arriving late changes nothing more.
    expect((await t.api(post({ subject: viewer, before: 'viewer', after: null }))).body).toEqual({ recorded: true, followed: 'done' })
    expect(await t.journal()).toHaveLength(1)
  })

  it('an erasing that fails is tried again until done, journalled once; « recorded » only when done', async () => {
    let fails = 2
    const t = teamApi([{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }], {
      vault: async () => { if (fails > 0) { fails -= 1; throw new Error('vault down') } return 1 },
    })
    const id = await t.applied(owner, viewer, 'viewer', null, [{ subject: owner, role: 'owner' }])
    expect((await t.api(post({ subject: viewer, before: 'viewer', after: null }))).body).toEqual({ recorded: false, followed: 'pending' })
    expect(t.warnings.join('\n')).toContain('not fully followed yet')
    await t.memberChanges.follow()
    expect(t.done()).not.toContain(id)
    await t.memberChanges.follow()
    expect(t.done()).toContain(id)
    expect(await t.journal()).toEqual([`${owner} ${viewer} viewer -> none: applied`])
  })

  it('a missing domains file after a removal never brings the old rows\' domains back', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer', domains: ['rh'], domainsVersion: 1 }])
    await t.memberChanges.follow()
    const { seedMemberDomains } = await import('../src/memory/domains.ts')
    // Followed from now on: the mark is there, the seeding never runs again.
    expect(await seedMemberDomains(t.domainsFile, t.grantsFile, t.changesFile)).toBe(false)
    expect(existsSync(t.domainsFile)).toBe(false)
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

  it('serves the roles the reader may give to someone new', async () => {
    const t = teamApi(rows, { signIn: '' })
    const grantable = async (who: string) => ((await t.api({ method: 'GET', path: '/members', headers: as(who) })).body as { grantable: string[] }).grantable
    expect(await grantable(owner)).toEqual(['viewer', 'operator', 'admin', 'owner'])
    expect(await grantable(admin)).toEqual(['viewer', 'operator'])
    expect(await grantable(operator)).toEqual([])
    expect(await grantable(viewer)).toEqual([])
  })

  it('serves the people without a role whose connections are not erased, to remove again (C)', async () => {
    const t = teamApi([{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }])
    await t.memberChanges.follow()
    t.table([{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    const unerased = async (who: string) => ((await t.api({ method: 'GET', path: '/members', headers: as(who) })).body as { unerased: string[] }).unerased
    expect(await unerased(owner)).toEqual([viewer])
    // Once their removal is recorded and followed: no longer.
    await t.applied(owner, viewer, null, null, [{ subject: owner, role: 'owner' }])
    await t.memberChanges.follow()
    expect(await unerased(owner)).toEqual([])
    expect(t.removed).toEqual([viewer])
  })

  it('says it does not know who can sign in when the list cannot be read', async () => {
    const t = teamApi(rows, { signIn: '' })
    const { rmSync } = await import('node:fs')
    rmSync(t.domainsFile.replace('member-domains.json', 'authenticated_emails'))
    expect((await lines(t, owner)).map(line => line.canSignIn)).toEqual([null, null, null, null])
  })
})
