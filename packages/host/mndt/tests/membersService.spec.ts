/**
 * The members service (src/members/service.ts): the only writer of grants.json
 * and of the sign-in list. Signed requests only; one change at a time; an
 * addition never said done while the person cannot sign in; a removal never undone.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMembersService, MAX_MEMBERS_BODY, MEMBERS_HEADERS, MEMBERS_WINDOW_MS, membersSignature, replaceFileAtomically } from '../src/members/service.ts'
import type { MembersRequest, MembersService, MembersServiceOptions } from '../src/members/service.ts'
import { SIGN_IN_HEADER, signInList } from '../src/members/signInList.ts'
import { appendLedger, newChangeId, readLedger } from '../src/members/ledger.ts'

const KEY = 'members-key-for-tests-0123456789abcdef'
const owner = 'duke@datanalysis.re'
const admin = 'admin@datanalysis.re'
const viewer = 'viewer@datanalysis.re'
const second = 'second@datanalysis.re'
const services: MembersService[] = []
afterEach(() => { for (const service of services.splice(0)) service.close() })

/** A space: its folder, its role table and its list. */
function space(rows: readonly unknown[], extra: Partial<MembersServiceOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'members-'))
  const grantsFile = join(dir, 'grants.json')
  const listFile = join(dir, 'authenticated_emails')
  writeFileSync(grantsFile, JSON.stringify({ grants: rows }))
  let clock = 1_800_000_000_000
  const service = createMembersService({
    grantsFile, listFile, emailDomains: ['datanalysis.re'], owner, key: KEY, now: () => clock, warn: () => undefined, ...extra,
  })
  services.push(service)
  let counter = 0
  /** A request as the gateway signs it. */
  type Change = Partial<{ time: string; nonce: string; key: string; signedPath: string; sentBody: Buffer }>
  const signed = (path: string, body: unknown, who: string, change: Change = {}): MembersRequest => {
    const bytes = Buffer.from(JSON.stringify(body))
    const time = change.time ?? String(clock)
    const nonce = change.nonce ?? `nonce-${counter += 1}`
    const signature = membersSignature(change.key ?? KEY, { method: 'POST', path: change.signedPath ?? path, identity: who, time, nonce }, bytes)
    return {
      method: 'POST', path,
      headers: {
        [MEMBERS_HEADERS.identity]: who, [MEMBERS_HEADERS.time]: time,
        [MEMBERS_HEADERS.nonce]: nonce, [MEMBERS_HEADERS.signature]: signature,
      },
      body: change.sentBody ?? bytes,
    }
  }
  const table = (): { subject: string; role: string; name?: string }[] => (JSON.parse(readFileSync(grantsFile, 'utf8')) as { grants: { subject: string; role: string; name?: string }[] }).grants
  const list = (): string => readFileSync(listFile, 'utf8')
  return { dir, grantsFile, listFile, service, signed, table, list, advance: (ms: number) => { clock += ms } }
}

const team = [{ subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: viewer, role: 'viewer' }]

describe('the members service: who it answers', () => {
  it('refuses a request without the gateway signature, signed with another key, or whose body or path changed', async () => {
    const s = space(team)
    const unsigned = { method: 'POST', path: '/grant', headers: {}, body: Buffer.from('{}') }
    expect((await s.service.handle(unsigned)).body).toMatchObject({ code: 'unsigned' })
    expect((await s.service.handle(s.signed('/grant', { subject: second, role: 'viewer' }, owner, { key: 'another-key' }))).body).toMatchObject({ code: 'unsigned' })
    const tampered = s.signed('/grant', { subject: second, role: 'viewer' }, owner, { sentBody: Buffer.from(JSON.stringify({ subject: second, role: 'owner' })) })
    expect((await s.service.handle(tampered)).status).toBe(401)
    expect((await s.service.handle(s.signed('/revoke', { subject: viewer }, owner, { signedPath: '/grant' }))).body).toMatchObject({ code: 'unsigned' })
    // The identity is signed: a request signed for the owner and sent as someone else is refused.
    const asOther = s.signed('/grant', { subject: second, role: 'viewer' }, owner)
    expect((await s.service.handle({ ...asOther, headers: { ...asOther.headers, [MEMBERS_HEADERS.identity]: admin } })).body).toMatchObject({ code: 'unsigned' })
    expect(s.table()).toEqual(team)
  })

  it('refuses a request too old or from the future, and the same request twice', async () => {
    const s = space(team)
    const old = s.signed('/grant', { subject: second, role: 'viewer' }, owner, { time: String(1_800_000_000_000 - MEMBERS_WINDOW_MS - 1) })
    expect((await s.service.handle(old)).body).toMatchObject({ code: 'stale' })
    const ahead = s.signed('/grant', { subject: second, role: 'viewer' }, owner, { time: String(1_800_000_000_000 + MEMBERS_WINDOW_MS + 1) })
    expect((await s.service.handle(ahead)).body).toMatchObject({ code: 'stale' })
    const once = s.signed('/grant', { subject: second, role: 'viewer' }, owner)
    expect((await s.service.handle(once)).status).toBe(200)
    expect((await s.service.handle(once)).body).toMatchObject({ code: 'replayed' })
  })

  it('refuses a request signed before it started, even within the window (a restart forgets the nonces)', async () => {
    const s = space(team)
    const before = s.signed('/grant', { subject: second, role: 'viewer' }, owner, { time: String(1_800_000_000_000 - 1) })
    expect((await s.service.handle(before)).body).toMatchObject({ code: 'stale' })
    expect(s.table()).toEqual(team)
  })

  it('refuses a body too large, a body that is not a JSON object, and any other route', async () => {
    const s = space(team)
    const large = s.signed('/grant', { subject: second, role: 'viewer', name: 'x'.repeat(MAX_MEMBERS_BODY) }, owner)
    expect((await s.service.handle(large)).body).toMatchObject({ code: 'too-large' })
    expect((await s.service.handle(s.signed('/grant', [1, 2], owner))).body).toMatchObject({ code: 'invalid-body' })
    expect((await s.service.handle(s.signed('/delete', {}, owner))).status).toBe(404)
  })
})

describe('the members service: adding and changing a role', () => {
  it('adds a person: the row with their name, then the list, and says the sign-in is ready', async () => {
    const s = space(team)
    const answer = await s.service.handle(s.signed('/grant', { subject: ' Second@Datanalysis.re ', role: 'operator', name: ' Sam Second ' }, owner))
    expect(answer).toEqual({ status: 200, body: { member: { subject: second, role: 'operator', name: 'Sam Second' }, before: null, signIn: 'ready' } })
    expect(s.table()).toEqual([...team, { subject: second, role: 'operator', name: 'Sam Second' }])
    expect(s.list()).toBe(`${SIGN_IN_HEADER}${owner}\n${admin}\n${viewer}\n${second}\n`)
    expect(statSync(s.grantsFile).mode & 0o777).toBe(0o600)
    expect(statSync(s.listFile).mode & 0o777).toBe(0o640)
  })

  it('changes a role in place, keeps the name and the other fields but the domains, and leaves one row per person', async () => {
    const s = space([...team, { subject: second, role: 'viewer', name: 'Sam', domains: ['finance'], domainsVersion: 2 }, { subject: 'SECOND@datanalysis.re', role: 'viewer' }])
    const answer = await s.service.handle(s.signed('/grant', { subject: second, role: 'operator' }, admin))
    expect(answer.body).toEqual({ member: { subject: second, role: 'operator', name: 'Sam' }, before: 'viewer', signIn: 'ready' })
    // The domains live in the workbench's member-domains.json: never written back here, so never given back from an old row.
    expect(s.table()).toEqual([...team, { subject: second, role: 'operator', name: 'Sam' }])
  })

  it('writes back no row with domains, the other people\'s included', async () => {
    const s = space([...team, { subject: second, role: 'viewer', domains: ['rh'], domainsVersion: 1, note: 'kept' }])
    expect((await s.service.handle(s.signed('/revoke', { subject: viewer }, owner))).status).toBe(200)
    expect(s.table()).toEqual([{ subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: second, role: 'viewer', note: 'kept' }])
  })

  it('refuses an invalid subject, an address outside the domains, an invalid role or name', async () => {
    const s = space(team)
    const codeOf = async (body: unknown): Promise<unknown> => (await s.service.handle(s.signed('/grant', body, owner))).body.code
    expect(await codeOf({ subject: 'not an address', role: 'viewer' })).toBe('invalid-subject')
    expect(await codeOf({ subject: 'ﬁ@datanalysis.re', role: 'viewer' })).toBe('invalid-subject')
    expect(await codeOf({ role: 'viewer' })).toBe('invalid-subject')
    expect(await codeOf({ subject: 'someone@gmail.com', role: 'viewer' })).toBe('outside-domains')
    expect(await codeOf({ subject: second, role: 'god' })).toBe('invalid-role')
    expect(await codeOf({ subject: second, role: 'viewer', name: 'two\nlines' })).toBe('invalid-name')
    expect(await codeOf({ subject: second, role: 'viewer', name: 'x'.repeat(81) })).toBe('invalid-name')
    expect(s.table()).toEqual(team)
  })

  it('applies the rules of the roles: nobody changes their own, an admin only grants below admin', async () => {
    const s = space(team)
    const codeOf = async (path: string, body: unknown, who: string): Promise<unknown> =>
      (await s.service.handle(s.signed(path, body, who))).body.code
    expect(await codeOf('/grant', { subject: admin, role: 'viewer' }, admin)).toBe('self')
    expect(await codeOf('/grant', { subject: second, role: 'admin' }, admin)).toBe('not-allowed')
    expect(await codeOf('/grant', { subject: second, role: 'viewer' }, viewer)).toBe('not-allowed')
    expect(await codeOf('/grant', { subject: second, role: 'viewer' }, 'stranger@datanalysis.re')).toBe('not-allowed')
    expect(s.table()).toEqual(team)
  })

  it('refuses any change from someone without rights.write, a viewer below them included', async () => {
    const operator = 'operator@datanalysis.re'
    const s = space([...team, { subject: operator, role: 'operator' }])
    expect((await s.service.handle(s.signed('/grant', { subject: second, role: 'viewer' }, operator))).body).toMatchObject({ code: 'not-allowed' })
    expect((await s.service.handle(s.signed('/revoke', { subject: viewer }, operator))).body).toMatchObject({ code: 'not-allowed' })
    expect(s.table()).toEqual([...team, { subject: operator, role: 'operator' }])
  })

  it('never removes nor demotes the owner of the instance', async () => {
    const s = space([...team, { subject: second, role: 'owner' }])
    expect((await s.service.handle(s.signed('/revoke', { subject: owner }, second))).body).toMatchObject({ code: 'instance-owner' })
    expect((await s.service.handle(s.signed('/grant', { subject: owner, role: 'admin' }, second))).body).toMatchObject({ code: 'instance-owner' })
  })

  it('writes nothing when the table as it would be gives no list (a row of it invalid)', async () => {
    const s = space([...team, { subject: 'broken@datanalysis.re', role: 'emperor' }])
    const answer = await s.service.handle(s.signed('/grant', { subject: second, role: 'viewer' }, owner))
    expect(answer).toMatchObject({ status: 409, body: { code: 'grants-invalid' } })
    expect(s.table()).toHaveLength(4)
  })

  it('undoes an addition whose list cannot be written: the table as it was, the sign-in failed', async () => {
    let failList = false
    const s = space(team, {
      replaceFile: async (path, text, mode) => {
        if (failList && path.endsWith('authenticated_emails')) throw Object.assign(new Error('disk'), { code: 'ENOSPC' })
        await replaceFileAtomically(path, text, mode)
      },
    })
    await s.service.reconcile()
    const before = readFileSync(s.grantsFile, 'utf8')
    failList = true
    const answer = await s.service.handle(s.signed('/grant', { subject: second, role: 'viewer' }, owner))
    expect(answer).toEqual({
      status: 503,
      body: { code: 'sign-in-failed', error: 'the sign-in list could not be written: the role is unchanged', signIn: 'failed', reason: 'list-unwritable', restored: true },
    })
    expect(readFileSync(s.grantsFile, 'utf8')).toBe(before)
    expect(s.list()).not.toContain(second)
  })
})

describe('the members service: removing someone', () => {
  it('removes the row, then the address from the list, and says the sessions are closing', async () => {
    const s = space(team)
    const answer = await s.service.handle(s.signed('/revoke', { subject: viewer }, admin))
    expect(answer).toEqual({ status: 200, body: { member: { subject: viewer, role: null }, before: 'viewer', sessions: 'closing', erasure: 'recorded' } })
    expect(s.table()).toEqual(team.slice(0, 2))
    expect(s.list()).toBe(`${SIGN_IN_HEADER}${owner}\n${admin}\n`)
  })

  it('says when the person holds no role', async () => {
    const s = space(team)
    expect((await s.service.handle(s.signed('/revoke', { subject: second }, owner))).body).toMatchObject({ code: 'not-member' })
  })

  it('never undoes a removal whose list cannot be written: says the sign-in is still open, and writes it again alone', async () => {
    let failures = 1
    const s = space(team, {
      retryMs: 20,
      replaceFile: async (path, text, mode) => {
        if (path.endsWith('authenticated_emails') && text.split('\n').length === 4 && failures > 0) {
          failures -= 1
          throw Object.assign(new Error('disk'), { code: 'EIO' })
        }
        await replaceFileAtomically(path, text, mode)
      },
    })
    await s.service.reconcile()
    const answer = await s.service.handle(s.signed('/revoke', { subject: viewer }, owner))
    expect(answer).toEqual({ status: 202, body: { member: { subject: viewer, role: null }, before: 'viewer', sessions: 'still-open', reason: 'list-unwritable', retrying: true, erasure: 'recorded' } })
    expect(s.table()).toEqual(team.slice(0, 2))
    expect(s.list()).toContain(viewer)
    for (let attempt = 0; attempt < 50 && s.list().includes(viewer); attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 20) })
    }
    expect(s.list()).toBe(`${SIGN_IN_HEADER}${owner}\n${admin}\n`)
  })
})

describe('the members service: one change at a time, and the list kept in step', () => {
  it('two owners removing each other at once: the second finds its author gone', async () => {
    const s = space([...team, { subject: second, role: 'owner' }, { subject: 'third@datanalysis.re', role: 'owner' }])
    const [first, other] = await Promise.all([
      s.service.handle(s.signed('/revoke', { subject: 'third@datanalysis.re' }, second)),
      s.service.handle(s.signed('/revoke', { subject: second }, 'third@datanalysis.re')),
    ])
    expect(first.status).toBe(200)
    expect(other).toMatchObject({ status: 403, body: { code: 'not-allowed' } })
    expect(s.table().map(row => row.subject)).toEqual([owner, admin, viewer, second])
  })

  it('puts a list out of step back at start, and before a change', async () => {
    const s = space(team)
    writeFileSync(s.listFile, `${SIGN_IN_HEADER}${owner}\nformer@datanalysis.re\n`)
    expect(await s.service.reconcile()).toEqual({ state: 'in-step' })
    expect(s.list()).toBe(`${SIGN_IN_HEADER}${owner}\n${admin}\n${viewer}\n`)
    writeFileSync(s.listFile, `${SIGN_IN_HEADER}${owner}\nformer@datanalysis.re\n`)
    await s.service.handle(s.signed('/revoke', { subject: viewer }, owner))
    expect(s.list()).toBe(`${SIGN_IN_HEADER}${owner}\n${admin}\n`)
  })

  it('when the table gives no list, keeps only the addresses it names: a person removed keeps no access, nobody is added', async () => {
    const lines: string[] = []
    // A row made invalid by hand after a removal: the removed person is still in the list.
    const s = space([{ subject: owner, role: 'owner' }, { subject: admin, role: 'boss' }, { subject: second, role: 'viewer' }], { warn: (line) => { lines.push(line) } })
    writeFileSync(s.listFile, `${SIGN_IN_HEADER}${owner}\n${admin}\nformer@datanalysis.re\n`)
    expect(await s.service.reconcile()).toEqual({ state: 'refused', refusal: { code: 'grants-invalid', row: 2, reason: expect.any(String) as string }, pruned: 1 })
    expect(s.list()).toBe(`${SIGN_IN_HEADER}${owner}\n${admin}\n`)
    expect(lines.join('\n')).toContain('row 2')
    // Nothing more to take out: the list stays, and nobody is added (second is in the table, not in the list).
    expect(await s.service.reconcile()).toMatchObject({ state: 'refused' })
    expect(s.list()).toBe(`${SIGN_IN_HEADER}${owner}\n${admin}\n`)
  })
})

describe('the sign-in list: the same as the installation script writes', () => {
  /** @returns the list render-authenticated-emails.py writes from these rows, or undefined when it refuses. */
  const byScript = (rows: readonly unknown[]): string | undefined => {
    const dir = mkdtempSync(join(tmpdir(), 'members-py-'))
    writeFileSync(join(dir, 'grants.json'), JSON.stringify({ grants: rows }))
    const output = join(dir, 'authenticated_emails')
    const script = join(import.meta.dirname, '..', 'deploy', 'tenant', 'render-authenticated-emails.py')
    spawnSync('python3', [script, join(dir, 'grants.json'), output, 'datanalysis.re,duke-analytics.com', '--owner', owner],
      { encoding: 'utf8', env: { ...process.env, MNDT_EMAILS_UNPRIVILEGED: '1' } })
    return existsSync(output) ? readFileSync(output, 'utf8') : undefined
  }
  const byService = (rows: readonly unknown[]): string | undefined => {
    const list = signInList(rows, ['datanalysis.re', 'duke-analytics.com'], owner)
    return 'text' in list ? list.text : undefined
  }

  it('writes the same text, and refuses the same tables', () => {
    for (const rows of [
      team,
      [{ subject: ' Duke@Datanalysis.re ', role: 'owner', name: 'Duke' }, { subject: 'x@duke-analytics.com', role: 'viewer' }, { subject: owner, role: 'admin' }],
      [...team, { subject: 'out@gmail.com', role: 'viewer' }],
      [...team, { subject: second, role: 'emperor' }],
      [...team, { subject: second, role: 'viewer', name: 'two\nlines' }],
      [{ subject: admin, role: 'owner' }],
      [...team, { subject: 'not-an-address', role: 'viewer' }],
    ]) expect(byService(rows), JSON.stringify(rows)).toBe(byScript(rows))
  })
})

describe('the members service: its ledger, whatever stops it (C on #233, second pass)', () => {
  const ledgerOf = async (s: ReturnType<typeof space>) => {
    const read = await readLedger(join(s.dir, 'changes.jsonl'))
    return read.ok ? read.changes.map(change => `${change.subject} ${change.before ?? 'none'}->${change.after ?? 'none'} ${change.state}`) : ['unreadable']
  }

  it('a removal: « intended » synced before the table, « applied » after, with its author', async () => {
    const s = space(team)
    expect((await s.service.handle(s.signed('/revoke', { subject: viewer }, owner))).status).toBe(200)
    expect(await ledgerOf(s)).toEqual([`${viewer} viewer->none applied`])
    const read = await readLedger(join(s.dir, 'changes.jsonl'))
    expect(read.ok && read.changes[0]?.actor).toBe(owner)
  })

  it('C: the ledger cannot be written: a removal cuts access all the same, says the erasing is not recorded, and writes it later', async () => {
    let failing = true
    const s = space(team, { retryMs: 10, appendLedger: async (file, entry) => { if (failing) throw Object.assign(new Error('disk'), { code: 'EIO' }); await appendLedger(file, entry) } })
    const answer = await s.service.handle(s.signed('/revoke', { subject: viewer }, owner))
    expect(answer).toMatchObject({ status: 200, body: { sessions: 'closing', erasure: 'not-recorded' } })
    expect(s.table().map(row => row.subject)).not.toContain(viewer)
    expect(s.list()).not.toContain(viewer)
    // An addition waits for the ledger.
    expect((await s.service.handle(s.signed('/grant', { subject: second, role: 'viewer' }, owner))).body).toMatchObject({ code: 'ledger-unwritable' })
    // D: written again by itself, without a restart.
    failing = false
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(await ledgerOf(s)).toEqual([`${viewer} viewer->none applied`])
  })

  it('C: after a restart nothing is deduced from the table; removing the absent person again records the removal', async () => {
    const s = space(team, { appendLedger: async () => { throw new Error('disk') } })
    await s.service.handle(s.signed('/revoke', { subject: viewer }, owner))
    s.service.close()
    const restarted = createMembersService({ grantsFile: s.grantsFile, listFile: s.listFile, emailDomains: ['datanalysis.re'], owner, key: KEY, warn: () => undefined })
    services.push(restarted)
    await restarted.reconcile()
    expect(await ledgerOf(s)).toEqual([])
    const again = (body: unknown) => {
      const bytes = Buffer.from(JSON.stringify(body))
      const time = String(Date.now())
      const nonce = `again-${Math.random()}`
      return restarted.handle({
        method: 'POST', path: '/revoke', body: bytes,
        headers: { [MEMBERS_HEADERS.identity]: owner, [MEMBERS_HEADERS.time]: time, [MEMBERS_HEADERS.nonce]: nonce,
          [MEMBERS_HEADERS.signature]: membersSignature(KEY, { method: 'POST', path: '/revoke', identity: owner, time, nonce }, bytes) },
      })
    }
    expect((await again({ subject: viewer })).body).toMatchObject({ code: 'not-member' })
    expect((await again({ subject: viewer, erase: true })).body).toMatchObject({ member: { subject: viewer, role: null }, erasure: 'recorded' })
    expect(await ledgerOf(s)).toEqual([`${viewer} none->none applied`])
    expect((await again({ subject: owner, erase: true })).status).toBe(403)
    // A person still on the table: refused, nothing changed.
    expect((await again({ subject: admin, erase: true })).body).toMatchObject({ code: 'still-member' })
    expect(s.table().map(row => row.subject)).toContain(admin)
  })

  it('D: an « intended » left pending is settled by the retry, without a restart, once the table can say', async () => {
    const s = space(team, { retryMs: 10 })
    await appendLedger(join(s.dir, 'changes.jsonl'), { id: newChangeId(1), state: 'intended', subject: viewer, actor: owner, at: 'x', before: 'viewer', after: null })
    writeFileSync(s.grantsFile, '{"grants":[]}')
    await s.service.reconcile()
    expect(await ledgerOf(s)).toEqual([`${viewer} viewer->none intended`])
    writeFileSync(s.grantsFile, JSON.stringify({ grants: [{ subject: owner, role: 'owner' }] }))
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(await ledgerOf(s)).toEqual([`${viewer} viewer->none applied`])
  })

  it('stopped after « intended », before the table: the next start says « abandoned »', async () => {
    let calls = 0
    const s = space(team, {
      appendLedger: async (file, entry) => { calls += 1; if (calls > 1) throw new Error('stopped'); await appendLedger(file, entry) },
      replaceFile: async () => { throw new Error('stopped') },
    })
    expect((await s.service.handle(s.signed('/revoke', { subject: viewer }, owner))).status).toBe(503)
    expect(await ledgerOf(s)).toEqual([`${viewer} viewer->none intended`])
    const restarted = createMembersService({ grantsFile: s.grantsFile, listFile: s.listFile, emailDomains: ['datanalysis.re'], owner, key: KEY, warn: () => undefined })
    services.push(restarted)
    await restarted.reconcile()
    expect(await ledgerOf(s)).toEqual([`${viewer} viewer->none abandoned`])
  })

  it('stopped after the table, before « applied »: the next start says « applied »', async () => {
    let calls = 0
    const s = space(team, { appendLedger: async (file, entry) => { calls += 1; if (calls > 1) throw new Error('stopped'); await appendLedger(file, entry) } })
    await s.service.handle(s.signed('/revoke', { subject: viewer }, owner))
    expect(await ledgerOf(s)).toEqual([`${viewer} viewer->none intended`])
    const restarted = createMembersService({ grantsFile: s.grantsFile, listFile: s.listFile, emailDomains: ['datanalysis.re'], owner, key: KEY, warn: () => undefined })
    services.push(restarted)
    await restarted.reconcile()
    expect(await ledgerOf(s)).toEqual([`${viewer} viewer->none applied`])
  })

  it('an « intended » left alone stays pending while the table is empty, without owner or unreadable', async () => {
    for (const broken of ['{"grants":[]}', JSON.stringify({ grants: [{ subject: admin, role: 'admin' }] }), '{ broken']) {
      const s = space(team)
      await appendLedger(join(s.dir, 'changes.jsonl'), { id: newChangeId(1), state: 'intended', subject: viewer, actor: owner, at: 'x', before: 'viewer', after: null })
      writeFileSync(s.grantsFile, broken)
      await s.service.reconcile()
      expect(await ledgerOf(s), broken).toEqual([`${viewer} viewer->none intended`])
    }
  })

  it('point 6: a request accepted before a restart is refused by the restarted service', async () => {
    const s = space(team)
    const request = s.signed('/grant', { subject: second, role: 'viewer' }, owner)
    expect((await s.service.handle(request)).status).toBe(200)
    s.service.close()
    const restarted = createMembersService({
      grantsFile: s.grantsFile, listFile: s.listFile, emailDomains: ['datanalysis.re'], owner, key: KEY, now: () => 1_800_000_001_000, warn: () => undefined,
    })
    services.push(restarted)
    expect((await restarted.handle(request)).body).toMatchObject({ code: 'stale' })
  })

  it('the instance owner on an invalid row still signs in, and the warning says how to repair', async () => {
    const lines: string[] = []
    const s = space([{ subject: owner, role: 'ownr' }, { subject: viewer, role: 'viewer' }], { warn: (line) => { lines.push(line) } })
    writeFileSync(s.listFile, `${SIGN_IN_HEADER}${viewer}\n`)
    await s.service.reconcile()
    expect(s.list()).toContain(`${owner}\n`)
    expect(lines.join('\n')).toContain('To repair: as root, edit')
  })
})
