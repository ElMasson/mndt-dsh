/**
 * Nothing of a person is erased but after their explicit removal (C on #233, second
 * pass): the ledger the members service writes is the only source; the raw table is
 * read again just before; the vault checks once more under its own lock.
 */
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { ConnectionBusy, ConnectionVault } from '../src/connections/vault.ts'
import { fileGrants } from '../src/grants.ts'
import { createMemberChanges, workbenchTidying } from '../src/members/changes.ts'
import { appendLedger, newChangeId, presenceIn, readLedger } from '../src/members/ledger.ts'

const owner = 'duke@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const anne = 'anne-sophie@datanalysis.re'
const rowOwner = { subject: owner, role: 'owner' }

async function space(rows: readonly unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'erasing-'))
  const grantsFile = join(dir, 'grants.json')
  const ledgerFile = join(dir, 'changes.jsonl')
  const changesFile = join(dir, 'member-changes.json')
  writeFileSync(grantsFile, JSON.stringify({ grants: rows }))
  const service = new WorkbenchService({ store: new MemoryStore() })
  const key = { key: randomBytes(32), version: '1' }
  const vault = new ConnectionVault(join(dir, 'vault'), () => [key])
  const warnings: string[] = []
  const changes = createMemberChanges({
    grants: fileGrants(grantsFile),
    grantsFile,
    ledgerFile,
    file: changesFile,
    journal: change => service.recordRoleChange(change.actor, change.subject, { before: change.before ?? undefined, after: change.after ?? undefined, outcome: 'applied', id: change.id }),
    ...workbenchTidying({ vault }),
    warn: (line) => { warnings.push(line) },
  })
  const intended = async (subject: string, before: string | null, after: string | null) => {
    const id = newChangeId(Date.now())
    await appendLedger(ledgerFile, { id, state: 'intended', subject, actor: owner, at: new Date().toISOString(), before, after })
    return id
  }
  const ended = (id: string, state = 'applied') => appendLedger(ledgerFile, { id, state, at: new Date().toISOString() })
  const table = (next: unknown) => { writeFileSync(grantsFile, typeof next === 'string' ? next : JSON.stringify({ grants: next })) }
  /** The members service applied a change: intended, the table, applied. */
  const applied = async (subject: string, before: string | null, after: string | null, next: readonly unknown[]) => {
    const id = await intended(subject, before, after)
    table(next)
    await ended(id)
    return id
  }
  const connected = (subject: string) => vault.put(subject, 'brevo', 'xkeysib-secret')
  const holds = async (subject: string) => (await vault.connectionsOf(subject)).size
  const journal = async () => (await service.events()).filter(event => event.action === 'member.role')
  return { dir, grantsFile, ledgerFile, changesFile, vault, changes, warnings, intended, ended, table, applied, connected, holds, journal }
}

describe('nothing is erased without an explicit removal', () => {
  it('N1: an invalid row drops a person from the roles: no access, said once, nothing erased', async () => {
    const s = await space([rowOwner, { subject: sophie, role: 'viewer' }])
    await s.connected(sophie)
    await s.changes.follow()
    s.table([rowOwner, { subject: sophie, role: 'viewr' }])
    await s.changes.follow()
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(1)
    expect(s.warnings.filter(line => line.includes(`${sophie} holds no role any more`))).toHaveLength(1)
  })

  it('N1: a removal in the ledger, the person still on an invalid row of the table: nothing erased', async () => {
    const s = await space([rowOwner, { subject: sophie, role: 'viewer' }])
    await s.connected(sophie)
    await s.applied(sophie, 'viewer', null, [rowOwner, { subject: ` ${sophie.toUpperCase()} `, role: 'nobody' }])
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(1)
  })

  it('N2: an empty table, a table without owner, a row naming nobody, an unreadable table: nothing erased, tried again', async () => {
    for (const broken of [[], [{ subject: anne, role: 'viewer' }], [rowOwner, { role: 'viewer' }], '{ "grants": [ ']) {
      const s = await space([rowOwner, { subject: sophie, role: 'viewer' }])
      await s.connected(sophie)
      const id = await s.intended(sophie, 'viewer', null)
      s.table(broken)
      await s.ended(id)
      await s.changes.follow()
      expect(await s.holds(sophie), JSON.stringify(broken)).toBe(1)
      expect(s.warnings.join('\n')).toContain('waits')
      // Repaired: the removal goes through.
      s.table([rowOwner])
      await s.changes.follow()
      expect(await s.holds(sophie)).toBe(0)
    }
  })

  it('compares whole addresses: removing sophie@ never keeps her because anne-sophie@ is there, nor erases anne-sophie@', async () => {
    const s = await space([rowOwner, { subject: sophie, role: 'viewer' }, { subject: anne, role: 'viewer' }])
    await s.connected(sophie)
    await s.connected(anne)
    await s.applied(sophie, 'viewer', null, [rowOwner, { subject: anne, role: 'viewer' }])
    await s.changes.follow()
    expect([await s.holds(sophie), await s.holds(anne)]).toEqual([0, 1])
    // An address written with a JSON escape is the same address.
    expect(presenceIn('{"grants":[{"subject":"duke@datanalysis.re","role":"owner"},{"subject":"sophie\\u0040datanalysis.re","role":"viewer"}]}', sophie).kind).toBe('present')
  })

  it('N3: a person who came back keeps everything; an addition still under way does too', async () => {
    const s = await space([rowOwner, { subject: sophie, role: 'viewer' }])
    await s.connected(sophie)
    await s.applied(sophie, 'viewer', null, [rowOwner])
    await s.applied(sophie, null, 'operator', [rowOwner, { subject: sophie, role: 'operator' }])
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(1)
    const t = await space([rowOwner, { subject: sophie, role: 'viewer' }])
    await t.connected(sophie)
    await t.applied(sophie, 'viewer', null, [rowOwner])
    await t.intended(sophie, null, 'viewer')
    await t.changes.follow()
    expect(await t.holds(sophie)).toBe(1)
  })

  it('N3: a connection made while the erasing runs is refused (busy), never lost; a person back under the lock keeps theirs', async () => {
    const s = await space([rowOwner])
    await s.connected(sophie)
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    const erasing = s.vault.eraseMember(sophie, async () => { await held; return 'back' })
    await expect(s.connected(sophie)).rejects.toBeInstanceOf(ConnectionBusy)
    release()
    expect(await erasing).toEqual({ outcome: 'back' })
    expect(await s.holds(sophie)).toBe(1)
  })

  it('N4: member-changes.json lost or edited: removals checked again, the journal not doubled, a present person never erased', async () => {
    const s = await space([rowOwner, { subject: sophie, role: 'viewer' }, { subject: anne, role: 'viewer' }])
    await s.connected(sophie)
    await s.connected(anne)
    await s.applied(anne, 'viewer', null, [rowOwner, { subject: sophie, role: 'viewer' }])
    await s.changes.follow()
    expect(await s.holds(anne)).toBe(0)
    expect(await s.journal()).toHaveLength(1)
    await s.applied(sophie, 'viewer', null, [rowOwner])
    await s.applied(sophie, null, 'viewer', [rowOwner, { subject: sophie, role: 'viewer' }])
    rmSync(s.changesFile)
    await s.changes.follow()
    writeFileSync(s.changesFile, JSON.stringify({ done: [], said: [], seen: [] }))
    await s.changes.follow()
    writeFileSync(s.changesFile, '{ broken')
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(1)
    expect(await s.journal()).toHaveLength(3)
  })

  it('the ledger: a last line cut by a stop is ignored and taken off; a damaged line in the middle stops all erasing, said', async () => {
    const s = await space([rowOwner, { subject: sophie, role: 'viewer' }])
    await s.connected(sophie)
    const id = await s.intended(sophie, 'viewer', null)
    s.table([rowOwner])
    appendFileSync(s.ledgerFile, `{"id":"${id}","sta`)
    expect(await readLedger(s.ledgerFile)).toMatchObject({ ok: true, damaged: 0 })
    await s.ended(id)
    expect(readFileSync(s.ledgerFile, 'utf8').split('\n').filter(line => line !== '')).toHaveLength(2)
    expect(await readLedger(s.ledgerFile)).toMatchObject({ ok: true, damaged: 0, changes: [{ id, state: 'applied' }] })
    appendFileSync(s.ledgerFile, 'not json\n')
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(1)
    expect(s.warnings.join('\n')).toContain('cannot be read: nothing is erased')
  })
})

describe('the three verdicts (C on #233, third pass)', () => {
  it('A: unsure under the vault\'s lock is tried again, never taken as done', async () => {
    const s = await space([rowOwner, { subject: sophie, role: 'viewer' }])
    await s.connected(sophie)
    const id = await s.applied(sophie, 'viewer', null, [rowOwner])
    // The table becomes unreadable between the first check and the one under the lock.
    const erase = s.vault.eraseMember.bind(s.vault)
    let once = true
    s.vault.eraseMember = async (subject, check) => erase(subject, async () => {
      if (once) { once = false; s.table('{ broken') }
      return await check()
    })
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(1)
    expect(existsSync(s.changesFile) ? readFileSync(s.changesFile, 'utf8') : '').not.toContain(id)
    s.table([rowOwner])
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(0)
  })

  it('B: a later addition still « intended » suspends the removal; ended « abandoned », the removal goes through', async () => {
    const s = await space([rowOwner, { subject: sophie, role: 'viewer' }])
    await s.connected(sophie)
    const removal = await s.applied(sophie, 'viewer', null, [rowOwner])
    const addition = await s.intended(sophie, null, 'viewer')
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(1)
    expect(existsSync(s.changesFile) ? readFileSync(s.changesFile, 'utf8') : '').not.toContain(removal)
    await s.ended(addition, 'abandoned')
    await s.changes.follow()
    expect(await s.holds(sophie)).toBe(0)
  })
})
