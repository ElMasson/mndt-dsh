/**
 * The space's domains (memory PR 3): the catalog in domains.json, each member's
 * in member-domains.json (never grants.json: the members service writes it). A
 * change writes one row, replaces the file at once, and is refused on an older
 * version (domains-changed), an unknown domain or a person without a role. A
 * person who leaves or comes back holds none; the first start takes over what
 * the role table still carried.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  addDomain, DomainsRefusal, forgetMemberDomains, membersDomains, readCatalog, removeDomain, seedMemberDomains, setMemberDomains,
} from '../src/memory/domains.ts'

const owner = 'duke@datanalysis.re'
const lea = 'lea@datanalysis.re'

/** @returns a space's folder: its role table (read only here), no member domains and no catalog yet. */
function space() {
  const dir = mkdtempSync(join(tmpdir(), 'mndt-domains-'))
  const grants = join(dir, 'grants.json')
  const members = join(dir, 'member-domains.json')
  const catalog = join(dir, 'domains.json')
  writeFileSync(grants, JSON.stringify({ grants: [{ subject: owner, role: 'owner', name: 'Stéphane' }, { subject: 'Lea@datanalysis.re', role: 'viewer' }] }))
  const roles = new Set([owner, lea])
  const hasRole = async (who: string) => roles.has(who)
  return { grants, members, catalog, hasRole, roles, table: () => JSON.parse(readFileSync(members, 'utf8')) as { members: Record<string, unknown>[] } }
}
const code = (promise: Promise<unknown>) => promise.then(() => 'done', (error: unknown) => (error instanceof DomainsRefusal ? error.code : String(error)))

describe('the catalog', () => {
  it('absent: empty; a domain added once; its id checked (what the base\'s settings carry)', async () => {
    const s = space()
    expect(await readCatalog(s.catalog)).toEqual([])
    expect(await addDomain(s.catalog, { id: 'finance', label: 'Finance' })).toEqual([{ id: 'finance', label: 'Finance' }])
    expect(await addDomain(s.catalog, { id: 'finance', label: 'Autre' })).toEqual([{ id: 'finance', label: 'Finance' }])
    for (const id of ['Finance', 'a,b', '', 'x'.repeat(33), 42]) expect(await code(addDomain(s.catalog, { id }))).toBe('invalid')
  })
})

describe('a member\'s domains', () => {
  it('written on their own row of member-domains.json, the version counted, the role table untouched', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await addDomain(s.catalog, { id: 'rh' })
    expect(await setMemberDomains(s.members, s.catalog, lea, ['rh', 'finance', 'rh'], 0, s.hasRole)).toEqual({ domains: ['finance', 'rh'], version: 1 })
    expect(s.table()).toEqual({ members: [{ subject: lea, domains: ['finance', 'rh'], domainsVersion: 1 }] })
    expect(readFileSync(s.grants, 'utf8')).not.toContain('domains')
    expect((await membersDomains(s.members)).get(lea)).toEqual({ domains: ['finance', 'rh'], version: 1 })
  })

  it('refused: an older version (domains-changed), a domain not in the catalog, a member without a role, a list that is not one', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await setMemberDomains(s.members, s.catalog, lea, ['finance'], 0, s.hasRole)
    expect(await code(setMemberDomains(s.members, s.catalog, lea, [], 0, s.hasRole))).toBe('domains-changed')
    expect(await code(setMemberDomains(s.members, s.catalog, lea, ['marketing'], 1, s.hasRole))).toBe('unknown-domain')
    expect(await code(setMemberDomains(s.members, s.catalog, 'nobody@datanalysis.re', [], 0, s.hasRole))).toBe('unknown-member')
    expect(await code(setMemberDomains(s.members, s.catalog, lea, 'finance', 1, s.hasRole))).toBe('invalid')
    expect((await membersDomains(s.members)).get(lea)).toEqual({ domains: ['finance'], version: 1 })
  })

  it('two changes at once on the same version: one applies, the other is told the domains changed', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await addDomain(s.catalog, { id: 'rh' })
    const both = await Promise.all([code(setMemberDomains(s.members, s.catalog, lea, ['finance'], 0, s.hasRole)), code(setMemberDomains(s.members, s.catalog, lea, ['rh'], 0, s.hasRole))])
    expect(both.sort()).toEqual(['domains-changed', 'done'])
  })

  it('a domain taken out of the catalog leaves every member who held it', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await setMemberDomains(s.members, s.catalog, lea, ['finance'], 0, s.hasRole)
    expect(await removeDomain(s.catalog, s.members, 'finance')).toBe(true)
    expect(await removeDomain(s.catalog, s.members, 'finance')).toBe(false)
    expect(await readCatalog(s.catalog)).toEqual([])
    expect((await membersDomains(s.members)).get(lea)).toEqual({ domains: [], version: 2 })
  })

  it('a removed domain is never made again under its name: it would reopen the notes it gated', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await removeDomain(s.catalog, s.members, 'finance')
    expect(await code(addDomain(s.catalog, { id: 'finance' }))).toBe('removed')
    expect(await readCatalog(s.catalog)).toEqual([])
    expect((await addDomain(s.catalog, { id: 'finances' })).map(domain => domain.id)).toEqual(['finances'])
  })
})

describe('a person who leaves or comes back, and the first start', () => {
  it('forgets the domains of a person, the version going on', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await setMemberDomains(s.members, s.catalog, lea, ['finance'], 0, s.hasRole)
    expect(await forgetMemberDomains(s.members, 'Lea@Datanalysis.re')).toBe(true)
    expect((await membersDomains(s.members)).get(lea)).toEqual({ domains: [], version: 2 })
    expect(await forgetMemberDomains(s.members, lea)).toBe(false)
    expect(await forgetMemberDomains(s.members, 'nobody@datanalysis.re')).toBe(false)
  })

  it('takes over the domains the role table carried, once; a table that cannot be read gives nothing', async () => {
    const s = space()
    writeFileSync(s.grants, JSON.stringify({ grants: [
      { subject: owner, role: 'owner' }, { subject: 'Lea@datanalysis.re', role: 'viewer', domains: ['finance', 'BAD'], domainsVersion: 3 },
    ] }))
    expect(await seedMemberDomains(s.members, s.grants)).toBe(true)
    expect(s.table()).toEqual({ members: [{ subject: lea, domains: ['finance'], domainsVersion: 3 }] })
    expect(await seedMemberDomains(s.members, s.grants)).toBe(false)
    const other = space()
    writeFileSync(other.grants, '{ broken')
    expect(await seedMemberDomains(other.members, other.grants)).toBe(false)
    expect(await membersDomains(other.members)).toEqual(new Map())
  })
})
