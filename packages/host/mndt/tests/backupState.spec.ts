/**
 * deploy/backup-state.sh: the state, the automations and who holds which role
 * (the members service's role table, the domains), each copy checked as JSON and
 * written 600: the roles name every member of the space.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const script = join(import.meta.dirname, '..', 'deploy', 'backup-state.sh')

/** @returns a tenant's folders (live, members) and an empty backup folder. */
function tenant() {
  const root = mkdtempSync(join(tmpdir(), 'backup-'))
  const live = join(root, 'datanalysis', 'live')
  const members = join(root, 'datanalysis', 'members')
  const backups = join(root, 'backups')
  mkdirSync(live, { recursive: true })
  mkdirSync(members)
  writeFileSync(join(live, 'state.json'), '{"version":1}')
  writeFileSync(join(live, 'automations.json'), '[]')
  writeFileSync(join(live, 'domains.json'), '{"domains":[{"id":"rh","label":"RH"}]}')
  writeFileSync(join(live, 'member-domains.json'), '{"members":[]}')
  writeFileSync(join(members, 'grants.json'), '{"grants":[{"subject":"duke@datanalysis.re","role":"owner"}]}', { mode: 0o644 })
  const run = () => spawnSync('sh', [script], { env: { ...process.env, MNDT_LIVE_DIR: live, MNDT_BACKUP_DIR: backups }, encoding: 'utf8' })
  return { live, members, backups, run }
}

describe('backup-state.sh', () => {
  it('copies the state, the automations, the role table and the domains, each 600', () => {
    const t = tenant()
    const run = t.run()
    expect(run.status).toBe(0)
    const copies = readdirSync(t.backups).sort()
    expect(copies.map(name => name.replace(/-\d{8}T\d{6}Z\.json$/, ''))).toEqual(['automations', 'domains', 'grants', 'member-domains', 'state'])
    for (const name of copies) expect(statSync(join(t.backups, name)).mode & 0o777, name).toBe(0o600)
    const grants = copies.find(name => name.startsWith('grants-')) ?? ''
    expect(readFileSync(join(t.backups, grants), 'utf8')).toContain('duke@datanalysis.re')
  })

  it('copies the members\' ledger of changes, 600, as it is, saying its damaged lines', () => {
    const t = tenant()
    const ledger = '{"id":"chg_1_000000000000","state":"intended"}\nnot json\n{"id":"chg_1_000000000000","sta'
    writeFileSync(join(t.members, 'changes.jsonl'), ledger, { mode: 0o644 })
    const run = t.run()
    expect(run.status).toBe(0)
    const copy = readdirSync(t.backups).find(name => /^changes-\d{8}T\d{6}Z\.jsonl$/.test(name)) ?? ''
    expect(copy).not.toBe('')
    expect(statSync(join(t.backups, copy)).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(t.backups, copy), 'utf8')).toBe(ledger)
    expect(run.stdout).toContain('1 ligne(s) illisible(s)')
  })

  it('stops on a copy that is not JSON, leaving no partial file', () => {
    const t = tenant()
    writeFileSync(join(t.members, 'grants.json'), '{ broken')
    const run = t.run()
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('invalide')
    expect(readdirSync(t.backups).some(name => name.endsWith('.part'))).toBe(false)
  })
})
