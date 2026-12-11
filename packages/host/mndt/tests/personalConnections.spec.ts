/**
 * The members' personal connections (contract of 04/12): the vault (sealed, bound to
 * its member and connector, one file each), the routes (states and gestures, never a
 * value), the propose_connection card (its requester's alone), the team's grid
 * (rights.write only), the turn's missing connections, and a key pasted in a thread.
 */
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { describe, expect, it, beforeEach, vi } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Channel } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import type { TurnScheduler } from '../src/turns.ts'
import {
  ConnectionBusy, ConnectionVault, keyOf, keyShape, maskPastedKeys, MASKED, missingConnections, readerOf, VaultKeySource,
} from '../src/connections/index.ts'
import type { VaultKey } from '../src/connections/index.ts'

const owner = 'duke@datanalysis.re'
const admin = 'adm@datanalysis.re'
const lea = 'lea@datanalysis.re'
const max = 'max@datanalysis.re'
const stranger = 'x@ailleurs.fr'
// Shapes of keys, made up here: none is a real key.
const QONTO_KEY = 'datanalysis-1234:Zx9fakeQontoSecretKeyAbc0123456789'
const BREVO_KEY = 'xkeysib-' + 'a1B2'.repeat(16)

const sealed = (): VaultKey => ({ key: randomBytes(32), version: '3' })

describe('the vault', () => {
  let dir: string
  let keys: VaultKey[]
  let vault: ConnectionVault
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndt-vault-'))
    keys = [sealed()]
    vault = new ConnectionVault(dir, () => keys)
  })

  it('keeps a secret sealed, one file of mode 600 per member and connector, and gives it back to its member alone', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    expect(await vault.secret(lea, 'qonto')).toBe(QONTO_KEY)
    expect(await vault.secret(max, 'qonto')).toBeUndefined()
    const folders = readdirSync(dir)
    expect(folders).toHaveLength(1)
    expect(folders[0]).not.toContain('lea')
    const file = join(dir, folders[0] as string, 'qonto.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const text = readFileSync(file, 'utf8')
    expect(text).not.toContain(QONTO_KEY)
    expect(JSON.parse(text)).toMatchObject({ v: 1, keyVersion: '3' })
  })

  it('a file moved to another member, or to another connector, does not open (bound to both)', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    await vault.put(max, 'brevo', BREVO_KEY)
    const folderOf = (member: string): string =>
      readdirSync(dir).find(d => readFileSync(join(dir, d, readdirSync(join(dir, d))[0] as string), 'utf8').includes(`"member":"${member}"`)) as string
    const leaDir = folderOf(lea)
    const maxDir = folderOf(max)
    // Lea's sealed qonto copied as Max's: its member says Lea, its AAD says Lea: refused.
    writeFileSync(join(dir, maxDir, 'qonto.json'), readFileSync(join(dir, leaDir, 'qonto.json')))
    expect(await vault.secret(max, 'qonto')).toBeUndefined()
    // Lea's qonto renamed brevo: refused.
    writeFileSync(join(dir, leaDir, 'brevo.json'), readFileSync(join(dir, leaDir, 'qonto.json')))
    expect(await vault.secret(lea, 'brevo')).toBeUndefined()
  })

  it('a file copied to another member, its member rewritten to match, fails loudly: the seal is bound to its first owner', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    await vault.put(max, 'brevo', BREVO_KEY)
    const folders = readdirSync(dir)
    const leaDir = folders.find(d => readdirSync(join(dir, d)).includes('qonto.json')) as string
    const maxDir = folders.find(d => d !== leaDir) as string
    const copied = JSON.parse(readFileSync(join(dir, leaDir, 'qonto.json'), 'utf8')) as Record<string, string>
    writeFileSync(join(dir, maxDir, 'qonto.json'), JSON.stringify({ ...copied, member: max }))
    await expect(vault.secret(max, 'qonto')).rejects.toThrow()
    // Lea's own file still opens, for her alone.
    expect(await vault.secret(lea, 'qonto')).toBe(QONTO_KEY)
  })

  it('two changes of the same connection at once: the second is refused as busy, another connection is not', async () => {
    const results = await Promise.allSettled([vault.put(lea, 'qonto', QONTO_KEY), vault.put(lea, 'qonto', BREVO_KEY), vault.put(lea, 'brevo', BREVO_KEY)])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(ConnectionBusy)
    expect(await vault.secret(lea, 'qonto')).toBe(QONTO_KEY)
  })

  it('a tampered file fails loudly (never read as « not connected »); another key does not open it', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    const folder = readdirSync(dir)[0] as string
    const file = join(dir, folder, 'qonto.json')
    const body = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
    const data = Buffer.from(body.data as string, 'base64')
    data[0] = (data[0] as number) ^ 1
    writeFileSync(file, JSON.stringify({ ...body, data: data.toString('base64') }))
    await expect(vault.secret(lea, 'qonto')).rejects.toThrow()
    await vault.put(lea, 'qonto', QONTO_KEY)
    keys = [{ key: randomBytes(32), version: '3' }]
    await expect(vault.secret(lea, 'qonto')).rejects.toThrow()
  })

  it('without its key: no write, states still read, removing still works', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    keys = []
    expect(vault.usable()).toBe(false)
    await expect(vault.put(lea, 'brevo', BREVO_KEY)).rejects.toThrow()
    expect([...(await vault.connectionsOf(lea)).keys()]).toEqual(['qonto'])
    expect(await vault.remove(lea, 'qonto')).toBe(true)
    expect((await vault.connectionsOf(lea)).size).toBe(0)
  })

  it('a member leaving takes every connection of theirs, none of another', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    await vault.put(lea, 'brevo', BREVO_KEY)
    await vault.put(max, 'qonto', QONTO_KEY)
    expect(await vault.removeMember(lea)).toBe(2)
    expect((await vault.connectionsOf(lea)).size).toBe(0)
    expect((await vault.connectionsOf(max)).size).toBe(1)
  })

  it('missingConnections: the catalog servers the actor lacks, all of them while the vault is closed', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    expect(await missingConnections(vault, lea, ['qonto', 'brevo', 'swing', 'approvals'])).toEqual(['brevo'])
    expect(await missingConnections(vault, max, ['qonto', 'swing'])).toEqual(['qonto'])
    expect(await missingConnections(vault, '', ['qonto'])).toEqual(['qonto'])
    keys = []
    expect(await missingConnections(vault, lea, ['qonto', 'swing'])).toEqual(['qonto'])
  })
})

describe('the vault key from Secret Manager', () => {
  const ID = '11111111-2222-3333-4444-555555555555'
  const TOKEN = '66666666-7777-8888-9999-000000000000'
  const reader = (text: string): string => {
    const file = join(mkdtempSync(join(tmpdir(), 'mndt-reader-')), 'vault-reader.env')
    writeFileSync(file, text, { mode: 0o600 })
    return file
  }
  const answer = (status: number, body: unknown): typeof fetch =>
    async () => new Response(JSON.stringify(body), { status })

  it('reads its settings from a file, never a malformed one', () => {
    expect(readerOf(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID="${ID}"\n`)).toEqual({ token: TOKEN, secretId: ID, region: 'fr-par' })
    expect(readerOf(`SCW_SECRET_KEY=nope\nMNDT_VAULT_SECRET_ID=${ID}\n`)).toBeUndefined()
    expect(keyOf(randomBytes(32))?.length).toBe(32)
    expect(keyOf(Buffer.from(randomBytes(32).toString('base64')))?.length).toBe(32)
    expect(keyOf(randomBytes(16))).toBeUndefined()
  })

  it('loads the key and says its version, never its value; says each cause by category', async () => {
    const said: string[] = []
    const key = randomBytes(32)
    const file = reader(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`)
    let asked: { url: string; token: string | null } | undefined
    const fetcher = (async (url: string, init: RequestInit) => {
      asked = { url, token: new Headers(init.headers).get('x-auth-token') }
      return new Response(JSON.stringify({ data: key.toString('base64'), revision: 2 }), { status: 200 })
    }) as unknown as typeof fetch
    const source = new VaultKeySource({ readerFile: file, fetch: fetcher, warn: line => said.push(line) })
    expect(await source.load()).toBe(true)
    expect(asked?.url).toBe(`https://api.scaleway.com/secret-manager/v1beta1/regions/fr-par/secrets/${ID}/versions/latest/access`)
    expect(asked?.token).toBe(TOKEN)
    expect(source.keys()[0]?.key.equals(key)).toBe(true)
    expect(said).toEqual(['mndt: vault key loaded (version 2)'])
    expect(said.join()).not.toContain(key.toString('base64'))
    for (const [status, cause] of [[401, 'unauthorized'], [403, 'unauthorized'], [404, 'not-found'], [500, 'unreachable']] as const) {
      const other = new VaultKeySource({ readerFile: file, fetch: answer(status, {}), warn: () => undefined, retryMs: 3_600_000 })
      expect(await other.load()).toBe(false)
      expect(other.cause()).toBe(cause)
      other.stop()
    }
    const none = new VaultKeySource({ warn: line => said.push(line) })
    expect(await none.load()).toBe(false)
    expect(none.cause()).toBe('unconfigured')
  })
})

describe('masking a key pasted in a thread', () => {
  it('masks the writer\'s own keys and key-shaped tokens; leaves hashes, UUIDs, links and prose', () => {
    expect(maskPastedKeys(`voici ${QONTO_KEY} merci`, [QONTO_KEY]).text).toBe(`voici ${MASKED} merci`)
    expect(maskPastedKeys(`ma clé brevo ${BREVO_KEY}`).text).toBe(`ma clé brevo ${MASKED}`)
    expect(maskPastedKeys('sk-AbCdEf0123456789GhIjKl0123456789MnOp').masked).toBe(1)
    const kept = 'commit 033e5bd3c0a1b2c3d4e5f60718293a4b5c6d7e8f, id 11111111-2222-3333-4444-555555555555, https://exemple.fr/une/page, Bonjour à tous'
    expect(maskPastedKeys(kept)).toEqual({ text: kept, masked: 0 })
  })
})

describe('the routes, the card and the grid', () => {
  let service: WorkbenchService
  let keys: VaultKey[]
  let vault: ConnectionVault
  let channel: Channel
  let running: { turnId: string; channelId: string; messageId: string; agent: { id: string; handle: string } } | undefined
  type Answer = { status: number; body: Record<string, unknown> }
  type Headers = Record<string, string>
  type Call = (method: string, path: string, who: string, body?: unknown, headers?: Headers, query?: Headers) => Promise<Answer>
  let call: Call
  const grants = [
    { subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: lea, role: 'operator' }, { subject: max, role: 'viewer' },
  ] as const

  beforeEach(async () => {
    service = new WorkbenchService({ store: new MemoryStore() })
    keys = [sealed()]
    vault = new ConnectionVault(mkdtempSync(join(tmpdir(), 'mndt-vault-')), () => keys)
    running = undefined
    const turns = { current: () => running, launch: () => undefined, stop: () => undefined } as unknown as TurnScheduler
    const api = createMndtApi({
      service, turns, connections: { vault }, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: {
        tokens: { owner: { user: owner }, admin: { user: admin }, lea: { user: lea }, max: { user: max }, stranger: { user: stranger } },
      },
      grants: { grants: async () => ({ ok: true, grants }) },
    })
    call = async (method, path, who, body, headers, query) => {
      const answer = await api({ method, path, ...(query === undefined ? {} : { query }), authorization: `Bearer ${who}`, ...(headers === undefined ? {} : { headers }), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: answer.status, body: (answer.body ?? {}) as Record<string, unknown> }
    }
    const agentId = ((await call('POST', '/agents', 'owner', { handle: 'compta', name: 'Compta', provider: 'scaleway-genapi', model: 'deepseek-v4.1-flash', eurPerMonth: 5 })).body.agent as { id: string }).id
    channel = (await call('POST', '/channels', 'owner', { name: 'finances', members: [lea, max, admin] })).body.channel as Channel
    const asked = await service.postMessage(channel.id, lea, '@compta le solde Qonto ?')
    running = { turnId: 'run_1', channelId: channel.id, messageId: asked.id, agent: { id: agentId, handle: 'compta' } }
  })

  const rows = async (who: string) => (await call('GET', '/me/connections', who)).body.connections as { connector: string; state: string; usable: boolean; can: { connect: boolean; disconnect: boolean } }[]
  const propose = (who: string, connector: string, action = 'connect') =>
    call('POST', '/approvals', who, { kind: 'propose_connection', payload: {}, connectionProposal: { connector, action } }, { 'x-mndt-run': 'run_1' })
  const cards = async (who: string) => (await call('GET', '/approvals', who, undefined, undefined, { state: 'all' })).body.approvals as { id: string; kind: string; state: string; canDecide: boolean; channelId?: string }[]

  it('GET /me/connections: every catalog row, state and gestures, never a value; a key answers 204 and is never echoed', async () => {
    expect((await rows('lea')).map(row => [row.connector, row.state, row.can.connect])).toEqual([
      ['qonto', 'missing', true], ['lemlist', 'missing', true], ['brevo', 'missing', true], ['office365', 'missing', false], ['attio', 'missing', false],
    ])
    const put = await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    expect([put.status, JSON.stringify(put.body)]).toEqual([204, '{}'])
    const listed = await call('GET', '/me/connections', 'lea')
    expect(JSON.stringify(listed.body)).not.toContain(QONTO_KEY)
    expect((await rows('lea'))[0]).toMatchObject({ state: 'connected', usable: true, can: { connect: false, disconnect: true } })
    expect((await call('DELETE', '/me/connections/qonto', 'lea')).status).toBe(204)
    expect((await rows('lea'))[0]).toMatchObject({ state: 'missing' })
  })

  it('the closed list of refusals', async () => {
    expect((await call('POST', '/me/connections/github/key', 'lea', { key: QONTO_KEY })).body).toMatchObject({ code: 'not-in-catalog' })
    expect((await call('POST', '/me/connections/qonto/key', 'lea', { key: 'court' })).body).toMatchObject({ code: 'key-rejected' })
    expect((await call('POST', '/me/connections/qonto/key', 'lea', { key: 'avec espace dedans' })).body).toMatchObject({ code: 'key-rejected' })
    expect((await call('POST', '/me/connections/office365/key', 'lea', { key: QONTO_KEY })).body).toMatchObject({ code: 'not-allowed' })
    expect((await call('POST', '/me/connections/qonto/key', 'stranger', { key: QONTO_KEY })).status).toBeGreaterThanOrEqual(401)
    keys = []
    const closed = await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    expect([closed.status, closed.body.code]).toEqual([503, 'vault-unavailable'])
    expect((await rows('lea'))[0]).toMatchObject({ usable: false, can: { connect: false, disconnect: false } })
  })

  it('isolation: a person reads their own connections only; an admin reads none of another\'s, only the grid', async () => {
    await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    expect((await rows('max'))[0]).toMatchObject({ state: 'missing' })
    expect((await rows('admin'))[0]).toMatchObject({ state: 'missing' })
    // The grid: for rights.write; who, never a value nor an account.
    expect((await call('GET', '/connections', 'lea')).body).toMatchObject({ code: 'not-allowed' })
    expect((await call('GET', '/connections', 'max')).status).toBe(403)
    const grid = await call('GET', '/connections', 'admin')
    expect(grid.status).toBe(200)
    expect((grid.body.connections as { member: string; connector: string; connected: boolean }[]).filter(cell => cell.connected)).toEqual([
      expect.objectContaining({ member: lea, connector: 'qonto', connected: true }),
    ])
    expect(JSON.stringify(grid.body)).not.toContain(QONTO_KEY)
    // A person's connection events are theirs alone.
    const events = async (who: string) => JSON.stringify((await call('GET', '/events', who)).body)
    expect(await events('lea')).toContain('connection.connected')
    expect(await events('admin')).not.toContain('connection.connected')
    expect(await events('owner')).not.toContain('connection.connected')
  })

  it('the card: asked by the turn\'s actor, filed in their lane, read and decided by them alone; approved when the connection is made', async () => {
    const asked = await propose('lea', 'qonto')
    expect(asked.status).toBe(201)
    const card = asked.body.approval as { id: string; channelId: string; requestedBy: string }
    expect(card.requestedBy).toBe(lea)
    expect(card.channelId).toBe((await service.laneOf(lea)).id)
    expect((await cards('lea')).find(one => one.id === card.id)).toMatchObject({ state: 'pending', canDecide: true })
    for (const other of ['max', 'admin', 'owner']) expect((await cards(other)).find(one => one.id === card.id)).toBeUndefined()
    // Nobody approves it by a decision, not even its requester; nobody else rejects it.
    expect((await call('POST', `/approvals/${card.id}/decide`, 'lea', { decision: 'approved' })).body).toMatchObject({ code: 'not-allowed' })
    expect((await call('POST', `/approvals/${card.id}/decide`, 'owner', { decision: 'rejected', reason: 'non' })).status).toBe(404)
    expect((await propose('lea', 'qonto')).body).toMatchObject({ code: 'already-proposed' })
    await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    expect((await cards('lea')).find(one => one.id === card.id)).toMatchObject({ state: 'approved', canDecide: false })
    expect((await propose('lea', 'qonto')).body).toMatchObject({ code: 'already-connected' })
  })

  it('« Pas maintenant »: no reason needed, and the same card is not asked again for 24 h', async () => {
    const card = (await propose('lea', 'brevo')).body.approval as { id: string }
    expect((await call('POST', `/approvals/${card.id}/decide`, 'lea', { decision: 'rejected' })).body).toMatchObject({ approval: { state: 'rejected' } })
    expect((await propose('lea', 'brevo')).body).toMatchObject({ code: 'recently-declined' })
    expect((await propose('lea', 'lemlist')).status).toBe(201)
  })

  it('the card is asked for the turn\'s actor only, from a turn, about a catalog connector', async () => {
    expect((await propose('max', 'qonto')).body).toMatchObject({ code: 'not-allowed' })
    expect((await call('POST', '/approvals', 'lea', { kind: 'propose_connection', payload: {}, connectionProposal: { connector: 'qonto', action: 'connect' } })).status).toBe(400)
    expect((await propose('lea', 'github')).body).toMatchObject({ code: 'not-in-catalog' })
    expect((await propose('lea', 'qonto', 'disconnect')).body).toMatchObject({ code: 'not-connected' })
  })

  it('a key pasted in a thread is masked before it is kept', async () => {
    await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    const posted = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: `ma clé est ${QONTO_KEY} et brevo ${BREVO_KEY}` })
    expect(posted.status).toBe(201)
    const kept = JSON.stringify(await service.messages(channel.id))
    expect(kept).not.toContain(QONTO_KEY)
    expect(kept).not.toContain(BREVO_KEY)
    expect(kept).toContain(MASKED)
  })

  it('a key never appears in a response, the state, an event or a log; an admin and an owner never see a value', async () => {
    const said: string[] = []
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { said.push(args.map(String).join(' ')) }))
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { said.push(String(chunk)); return true })
    try {
      const answers: unknown[] = []
      const keep = async (answer: Promise<Answer>): Promise<Answer> => { const got = await answer; answers.push(got); return got }
      const card = (await keep(propose('lea', 'qonto'))).body.approval as { id: string }
      await keep(call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY }))
      // Refused keys are not echoed either: too long, a blank inside, the vault closed.
      await keep(call('POST', '/me/connections/brevo/key', 'lea', { key: `${BREVO_KEY} ${BREVO_KEY}` }))
      await keep(call('POST', '/me/connections/brevo/key', 'lea', { key: BREVO_KEY.repeat(10) }))
      await keep(call('POST', '/me/connections/office365/key', 'lea', { key: BREVO_KEY }))
      await keep(call('POST', `/channels/${channel.id}/messages`, 'lea', { text: `tiens ${QONTO_KEY}` }))
      for (const who of ['lea', 'max', 'admin', 'owner']) {
        await keep(call('GET', '/me/connections', who))
        await keep(call('GET', '/connections', who))
        await keep(call('GET', '/events', who))
        await keep(call('GET', '/approvals', who, undefined, undefined, { state: 'all' }))
        await keep(call('GET', `/channels/${channel.id}/messages`, who))
        await keep(call('GET', '/state', who))
      }
      await keep(call('POST', `/approvals/${card.id}/decide`, 'admin', { decision: 'rejected', reason: 'non' }))
      keys = []
      await keep(call('POST', '/me/connections/brevo/key', 'lea', { key: BREVO_KEY }))
      await keep(call('DELETE', '/me/connections/qonto', 'lea'))
      const everything = JSON.stringify({ answers, state: await service.snapshot(), said })
      expect(everything).not.toContain(QONTO_KEY)
      expect(everything).not.toContain(BREVO_KEY)
      expect(everything).not.toContain(BREVO_KEY.slice(8))
      // An admin's own row of Lea's connector says nothing of hers.
      expect(JSON.stringify(answers)).not.toContain('"account"')
    } finally {
      for (const spy of spies) spy.mockRestore()
      write.mockRestore()
    }
  })

  it('two keys for the same connection at once: one is kept, the other answers connector-busy', async () => {
    const both = await Promise.all([
      call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY }),
      call('POST', '/me/connections/qonto/key', 'lea', { key: BREVO_KEY }),
    ])
    expect(both.map(answer => answer.status).sort()).toEqual([204, 409])
    expect(both.find(answer => answer.status === 409)?.body).toMatchObject({ code: 'connector-busy' })
  })

  it('keyShape: trimmed, printable, 8 to 512 characters', () => {
    expect(keyShape(`  ${QONTO_KEY}\n`)).toBe(QONTO_KEY)
    expect(keyShape('x'.repeat(513))).toBeUndefined()
    expect(keyShape(42)).toBeUndefined()
  })
})
