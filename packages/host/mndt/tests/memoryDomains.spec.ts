/**
 * The space's domains (memory PR 3): the catalog in domains.json, each member's
 * on their own row of grants.json. A change writes only those two fields of one
 * row, keeps everything else as it was, replaces the file at once, and is refused
 * on an older version (domains-changed), an unknown domain or member.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { addDomain, DomainsRefusal, membersDomains, readCatalog, removeDomain, setMemberDomains } from '../src/memory/domains.ts'

const owner = 'duke@datanalysis.re'
const lea = 'lea@datanalysis.re'

/** @returns a space's folder, its role table (with a field the API does not know) and no catalog yet. */
function space() {
  const dir = mkdtempSync(join(tmpdir(), 'mndt-domains-'))
  const grants = join(dir, 'grants.json')
  const catalog = join(dir, 'domains.json')
  writeFileSync(grants, JSON.stringify({ comment: 'tenue à la main', grants: [
    { subject: owner, role: 'owner', name: 'Stéphane' }, { subject: 'Lea@datanalysis.re', role: 'viewer', note: 'stagiaire' },
  ] }))
  return { grants, catalog, table: () => JSON.parse(readFileSync(grants, 'utf8')) as { comment: string; grants: Record<string, unknown>[] } }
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
  it('written on their row alone, everything else kept, the version counted', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await addDomain(s.catalog, { id: 'rh' })
    expect(await setMemberDomains(s.grants, s.catalog, lea, ['rh', 'finance', 'rh'], 0)).toEqual({ domains: ['finance', 'rh'], version: 1 })
    const table = s.table()
    expect(table.comment).toBe('tenue à la main')
    expect(table.grants[0]).toEqual({ subject: owner, role: 'owner', name: 'Stéphane' })
    expect(table.grants[1]).toEqual({ subject: 'Lea@datanalysis.re', role: 'viewer', note: 'stagiaire', domains: ['finance', 'rh'], domainsVersion: 1 })
    expect((await membersDomains(s.grants)).get(lea)).toEqual({ domains: ['finance', 'rh'], version: 1 })
  })

  it('refused: an older version (domains-changed), a domain not in the catalog, a member without a role, a list that is not one', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await setMemberDomains(s.grants, s.catalog, lea, ['finance'], 0)
    expect(await code(setMemberDomains(s.grants, s.catalog, lea, [], 0))).toBe('domains-changed')
    expect(await code(setMemberDomains(s.grants, s.catalog, lea, ['marketing'], 1))).toBe('unknown-domain')
    expect(await code(setMemberDomains(s.grants, s.catalog, 'nobody@datanalysis.re', [], 0))).toBe('unknown-member')
    expect(await code(setMemberDomains(s.grants, s.catalog, lea, 'finance', 1))).toBe('invalid')
    expect((await membersDomains(s.grants)).get(lea)).toEqual({ domains: ['finance'], version: 1 })
  })

  it('two changes at once on the same version: one applies, the other is told the domains changed', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await addDomain(s.catalog, { id: 'rh' })
    const both = await Promise.all([code(setMemberDomains(s.grants, s.catalog, lea, ['finance'], 0)), code(setMemberDomains(s.grants, s.catalog, lea, ['rh'], 0))])
    expect(both.sort()).toEqual(['domains-changed', 'done'])
  })

  it('a domain taken out of the catalog leaves every member who held it', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await setMemberDomains(s.grants, s.catalog, lea, ['finance'], 0)
    expect(await removeDomain(s.catalog, s.grants, 'finance')).toBe(true)
    expect(await removeDomain(s.catalog, s.grants, 'finance')).toBe(false)
    expect(await readCatalog(s.catalog)).toEqual([])
    expect((await membersDomains(s.grants)).get(lea)).toEqual({ domains: [], version: 2 })
  })

  it('a removed domain is never made again under its name: it would reopen the notes it gated', async () => {
    const s = space()
    await addDomain(s.catalog, { id: 'finance' })
    await removeDomain(s.catalog, s.grants, 'finance')
    expect(await code(addDomain(s.catalog, { id: 'finance' }))).toBe('removed')
    expect(await readCatalog(s.catalog)).toEqual([])
    expect((await addDomain(s.catalog, { id: 'finances' })).map(domain => domain.id)).toEqual(['finances'])
  })
})
