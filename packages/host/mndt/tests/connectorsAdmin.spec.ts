/**
 * Administration → Connecteurs, lot 1: closed unless opened, for owners and admins alone,
 * a key that never leaves the vault, a tool `off` until someone decides, and a state.json
 * that another image reads.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMndtApi, MAX_REQUEST_BYTES, startMndtApi } from '../src/api.ts'
import type { MndtApi, MndtApiOptions } from '../src/api.ts'
import { ConnectionBusy, ConnectionVault } from '../src/connections/index.ts'
import type { VaultKey } from '../src/connections/index.ts'
import {
  ConnectorRefusal, ConnectorsAdmin, connectorsAdminSettings, isKeyHeader, MAX_ASKED_CHARS, MAX_CONNECTORS, modelClassifier, OFFERED,
  RESERVED_IDS, spaceMember, suggestionsOf,
} from '../src/connectors-admin/index.ts'
import type { ListedTool, ProbeRequest, ServedConnector } from '../src/connectors-admin/index.ts'
import { JsonFileStore, WorkbenchService } from '../src/core/index.ts'

const owner = 'duke@datanalysis.re'
const admin = 'adm@datanalysis.re'
const lea = 'lea@datanalysis.re'
// Made up here: no real key.
const KEY = 'fake-connector-key-0123456789'
// A path that holds a token, as some services give their address.
const PATH_TOKEN = 'fake-path-token-9f8e7d6c5b4a'
const URL_ACME = `https://mcp.acme.example/t/${PATH_TOKEN}/mcp`
const tool = (name: string, digest = 'd1', description = `does ${name}`): ListedTool => ({ name, digest, description })

describe('the connectors\' administration', () => {
  let dir: string
  let keys: VaultKey[]
  let vault: ConnectionVault
  let service: WorkbenchService
  let api: MndtApi
  let options: MndtApiOptions
  let logs: string[]
  let listed: readonly ListedTool[]
  let failing: Error | undefined
  let probes: ProbeRequest[]
  let addresses: string[]
  let mounted: string[]
  let during: (() => Promise<void>) | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndt-connectors-'))
    keys = [{ key: randomBytes(32), version: '3' }]
    logs = []; listed = [tool('list_deals'), tool('delete_deal')]; failing = undefined; probes = []; addresses = ['93.184.216.34']; mounted = ['approvals']; during = undefined
    vault = new ConnectionVault(join(dir, 'vault'), () => keys)
    service = new WorkbenchService({ store: new JsonFileStore(join(dir, 'state.json')) })
    const connectorsAdmin = new ConnectorsAdmin({
      service, vault, resolve: () => Promise.resolve(addresses), mounted: () => Promise.resolve(mounted),
      probe: async (request) => {
        probes.push(request)
        await during?.()
        if (failing !== undefined) throw failing
        return { tools: listed, ignored: 0 }
      },
      classify: modelClassifier(() => Promise.resolve('{"tools":[{"name":"list_deals","mode":"read"},{"name":"delete_deal","mode":"write"}]}'), line => logs.push(line)),
    })
    options = {
      service, runner: { run: () => Promise.reject(new Error('unused')) }, warn: line => logs.push(line),
      identity: { tokens: {}, proxyUserHeader: 'x-forwarded-email', gatewaySecret: 's' },
      grants: { grants: () => Promise.resolve({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: lea, role: 'operator' }] }) },
      connections: { vault }, connectors: () => Promise.resolve([]), connectorsAdmin,
    }
    api = createMndtApi(options)
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const call = (who: string, method: string, path: string, body?: unknown, to: MndtApi = api) => to({
    method, path, headers: { 'x-forwarded-email': who, 'x-mndt-gateway': 's' }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
  const connectorOf = (answer: { body: unknown }): ServedConnector => (answer.body as { connector: ServedConnector }).connector
  const code = (answer: { status: number; body: unknown }): unknown => [answer.status, (answer.body as { code?: unknown }).code]
  const add = async (extra: object = {}): Promise<ServedConnector> =>
    connectorOf(await call(admin, 'POST', '/admin/connectors', { source: { kind: 'remote', url: URL_ACME }, label: 'Acme CRM', scope: 'team', ...extra }))
  /** A personal connector as lot 2 will have them: written in the state, no route makes one yet. */
  const personal = (id: string): Promise<void> => service.changeSpaceConnectors(admin, connectors => ({
    connectors: connectors.map(row => (row.id === id ? { ...row, scope: 'personal' as const } : row)), value: undefined, action: 'connector.updated', subject: id,
  }))
  /** The space's key as the vault opens it. */
  const keyKept = async (id = 'acme-crm'): Promise<unknown> => {
    const kept = await vault.secret(spaceMember(id), id)
    return kept === undefined ? undefined : (JSON.parse(kept) as { key?: unknown }).key
  }
  const files = (): string[] => readdirSync(join(dir, 'vault'), { recursive: true }).map(String).filter(name => name.endsWith('.json'))
  const onDisk = (): string => readFileSync(join(dir, 'state.json'), 'utf8')
  const probed = async (id: 'acme-crm' | 'lemlist' = 'acme-crm'): Promise<ServedConnector> => {
    await add(id === 'lemlist' ? { source: { kind: 'catalog', entry: id } } : {})
    await call(admin, 'POST', `/admin/connectors/${id}/auth`, { key: KEY })
    return connectorOf(await call(admin, 'POST', `/admin/connectors/${id}/probe`))
  }

  const ROUTES: readonly (readonly [string, string, unknown?])[] = [
    ['GET', '/admin/connectors'], ['POST', '/admin/connectors', { source: { kind: 'remote', url: URL_ACME }, scope: 'team' }], ['POST', '/admin/connectors/acme-crm/auth', { key: KEY }],
    ['POST', '/admin/connectors/acme-crm/probe'], ['PATCH', '/admin/connectors/acme-crm', { baseVersion: 1, label: 'x' }], ['DELETE', '/admin/connectors/acme-crm'],
  ]

  it('closed, every route answers as one that does not exist, to an owner too', async () => {
    await add()
    const { connectorsAdmin: _off, ...rest } = options
    const closed = createMndtApi(rest)
    for (const [method, path, body] of ROUTES) {
      expect(await call(owner, method, path, body, closed)).toEqual({ status: 404, body: { error: `no route ${method} ${path}` } })
    }
    expect((await service.spaceConnectors()).map(connector => connector.version)).toEqual([1])
  })

  it('is opened by its setting alone, and stays closed without the instance\'s own addresses', () => {
    const warned: string[] = []
    const read = (env: Record<string, string>) => connectorsAdminSettings(env, line => warned.push(line))
    expect(read({})).toBeUndefined()
    expect(read({ MNDT_CONNECTORS_ADMIN: 'true', MNDT_CONNECTORS_DENY: '1.2.3.4' })).toBeUndefined()
    expect(warned).toEqual([])
    expect(read({ MNDT_CONNECTORS_ADMIN: '1' })).toBeUndefined()
    expect(read({ MNDT_CONNECTORS_ADMIN: '1', MNDT_CONNECTORS_DENY: '1.2.3' })).toBeUndefined()
    expect(read({ MNDT_CONNECTORS_ADMIN: '1', MNDT_CONNECTORS_DENY: ' , ' })).toBeUndefined()
    expect(warned).toHaveLength(3)
    expect(read({ MNDT_CONNECTORS_ADMIN: '1', MNDT_CONNECTORS_DENY: '1.2.3.4' })?.denied.check('1.2.3.4')).toBe(true)
  })

  it('to a member, opened or closed, every route answers as one that does not exist, and does nothing', async () => {
    await add()
    const { connectorsAdmin: _off, ...rest } = options
    const closed = createMndtApi(rest)
    for (const [method, path, body] of ROUTES) {
      const answer = await call(lea, method, path, body)
      expect(answer).toEqual({ status: 404, body: { error: `no route ${method} ${path}` } })
      expect(answer).toEqual(await call(lea, method, path, body, closed))
    }
    expect(probes).toEqual([])
    expect((await service.spaceConnectors()).map(connector => connector.version)).toEqual([1])
    for (const who of [owner, admin]) expect((await call(who, 'GET', '/admin/connectors')).status).toBe(200)
  })

  it('a ready connector is on no route a member reads, and says it is not mounted', async () => {
    const connector = await probed()
    const ready = await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: connector.version, state: 'ready', tools: [{ name: 'list_deals', mode: 'read' }], confirmRead: ['list_deals'] })
    expect(connectorOf(ready)).toMatchObject({ state: 'ready', mounted: false })
    for (const path of ['/state', '/connectors', '/me/connections', '/connections', '/events', '/journal', '/channels', '/agents', '/me', '/people']) {
      expect(JSON.stringify((await call(lea, 'GET', path)).body), path).not.toMatch(/acme/i)
    }
    // Its journal is there for those who decide.
    expect(JSON.stringify((await call(admin, 'GET', '/journal')).body)).toContain('connector.created')
  })

  it('adds a draft from the list or from an address; the names of the deployment and of the members\' connections are never given', async () => {
    expect(await add()).toMatchObject({ id: 'acme-crm', state: 'draft', version: 1, tools: [], egress: ['mcp.acme.example'], auth: { kind: 'key', header: 'Authorization' }, keySet: false })
    expect((await add({ label: 'Lemlist' })).id).toBe('lemlist-2')
    expect((await add({ label: 'Approvals' })).id).toBe('approvals-2')
    mounted = ['approvals', 'tableau']
    expect((await add({ label: 'Tableau' })).id).toBe('tableau-2')
    expect((await add({ label: '3CX' })).id).toBe('c-3cx')
    const listedOne = connectorOf(await call(admin, 'POST', '/admin/connectors', { source: { kind: 'catalog', entry: 'lemlist' } }))
    expect(listedOne).toMatchObject({ id: 'lemlist', label: 'Lemlist', auth: { kind: 'key', header: 'X-API-Key' }, scope: 'personal', egress: ['app.lemlist.com'] })
    expect(code(await call(admin, 'POST', '/admin/connectors', { source: { kind: 'catalog', entry: 'lemlist' } }))).toEqual([409, 'connector-exists'])
    mounted = ['qonto']
    expect(code(await call(admin, 'POST', '/admin/connectors', { source: { kind: 'catalog', entry: 'qonto' } }))).toEqual([409, 'connector-exists'])
    const deployed = Object.keys(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'deploy', 'connectors', 'catalog.json'), 'utf8')) as object).filter(name => !name.startsWith('_'))
    expect(deployed.filter(name => !RESERVED_IDS.has(name))).toEqual([])
    for (const entry of OFFERED) expect(entry.url).toMatch(/^https:\/\//)
  })

  it('refuses by a closed code: address, host, entry, header, label', async () => {
    const post = async (body: unknown) => code(await call(admin, 'POST', '/admin/connectors', body))
    const remote = { kind: 'remote', url: URL_ACME }
    expect(await post({ source: { kind: 'remote', url: 'http://mcp.acme.example' }, scope: 'team' })).toEqual([400, 'invalid-url'])
    expect(await post({ source: { kind: 'remote', url: 'https://2130706433/' }, scope: 'team' })).toEqual([400, 'private-host'])
    addresses = ['93.184.216.34', '172.18.0.3']
    expect(await post({ source: remote, scope: 'team' })).toEqual([400, 'private-host'])
    addresses = []
    expect(await post({ source: remote, scope: 'team' })).toEqual([400, 'host-unresolved'])
    addresses = ['93.184.216.34']
    expect(await post({ source: { kind: 'catalog', entry: 'nope' } })).toEqual([400, 'unknown-entry'])
    expect(await post({ source: { kind: 'local', command: 'npx x' }, scope: 'team' })).toEqual([400, 'invalid-input'])
    for (const bad of [{ scope: 'all' }, { scope: 'team', label: 'a\nb' }, { scope: 'team', label: 'x'.repeat(61) }, { scope: 'team', auth: { kind: 'key', header: 'Cookie' } },
      { scope: 'team', auth: { kind: 'key', header: 'X: y\r\nZ' } }]) expect(await post({ source: remote, ...bad }), JSON.stringify(bad)).toEqual([400, 'invalid-input'])
    expect(await service.spaceConnectors()).toEqual([])
  })

  it('a key is sealed in the vault, sent to its server, and is nowhere else: answer, log, state', async () => {
    const answers: unknown[] = [await add()]
    answers.push(await call(admin, 'POST', '/admin/connectors/acme-crm/auth', { key: KEY }))
    answers.push(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))
    expect(probes).toEqual([{ url: URL_ACME, secret: KEY, header: { name: 'Authorization', value: `Bearer ${KEY}` } }])
    expect(await keyKept()).toBe(KEY)
    // A malformed body and a refused key are not quoted either.
    answers.push(await call(admin, 'POST', '/admin/connectors/acme-crm/auth', `{"key": ${KEY}}`), await call(admin, 'POST', '/admin/connectors/acme-crm/auth', { key: `${KEY} ${KEY}` }))
    expect(answers.slice(-2).map(answer => code(answer as { status: number; body: unknown }))).toEqual([[400, 'invalid-input'], [400, 'key-rejected']])
    failing = new Error(`upstream said ${KEY.slice(0, 4)}`)
    answers.push(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'), await call(admin, 'GET', '/admin/connectors'), await call(admin, 'GET', '/journal'))
    expect(JSON.stringify(answers)).not.toContain(KEY)
    expect(logs.join('\n')).not.toContain(KEY)
    expect(onDisk()).not.toContain(KEY)
    expect(JSON.stringify(answers)).toContain('"keySet":true')
  })

  it('a typed address is kept whole in the vault alone: its origin is all that is said, written or journalled', async () => {
    const answers: unknown[] = [await add(), await call(admin, 'POST', '/admin/connectors/acme-crm/auth', { key: KEY })]
    answers.push(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'), await call(admin, 'GET', '/admin/connectors'), await call(admin, 'GET', '/journal'))
    failing = new ConnectorRefusal('probe-failed', 'unreachable')
    answers.push(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))
    expect(probes[0]?.url).toBe(URL_ACME)
    for (const said of [JSON.stringify(answers), logs.join('\n'), onDisk(), ...files().map(name => readFileSync(join(dir, 'vault', name), 'utf8'))]) {
      expect(said).not.toContain(PATH_TOKEN)
    }
    expect((await service.spaceConnectors())[0]?.source).toEqual({ kind: 'remote', origin: 'https://mcp.acme.example' })
  })

  it('a connector created again under the same name never gets the first one\'s address nor key', async () => {
    await probed()
    const before = await service.spaceConnectors()
    const old = readdirSync(join(dir, 'vault')).map(folder => [folder, readdirSync(join(dir, 'vault', folder)).map(name => [name, readFileSync(join(dir, 'vault', folder, name))] as const)] as const)
    expect((await call(admin, 'DELETE', '/admin/connectors/acme-crm')).status).toBe(204)
    await add()
    await call(admin, 'POST', '/admin/connectors/acme-crm/auth', { key: `${KEY}-2` })
    // The first one's files come back (a backup, a removal cut short): they open under the vault's key, for another connector.
    for (const [folder, kept] of old) for (const [name, data] of kept) if (name === 'acme-crm.json') writeFileSync(join(dir, 'vault', folder, name), data)
    expect(await keyKept()).toBe(KEY)
    probes = []
    expect(code(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))).toEqual([409, 'key-missing'])
    for (const [folder, kept] of old) for (const [name, data] of kept) writeFileSync(join(dir, 'vault', folder, name), data)
    expect(code(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))).toEqual([409, 'address-missing'])
    expect(probes).toEqual([])
    expect((await service.spaceConnectors())[0]?.uid).not.toBe(before[0]?.uid)
    expect(JSON.stringify((await call(admin, 'GET', '/admin/connectors')).body)).not.toContain('uid')
  })

  it('a key goes to the address it was given for, and a member\'s own bare key to no typed address', async () => {
    await probed()
    const [connector] = await service.spaceConnectors()
    const uid = connector?.uid ?? ''
    await vault.put(spaceMember('acme-crm'), 'acme-crm_url', JSON.stringify({ uid, url: 'https://mcp.acme.example/other' }))
    probes = []
    expect(code(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))).toEqual([409, 'key-missing'])
    // An address of another host than the one shown to the admins is not followed either.
    await vault.put(spaceMember('acme-crm'), 'acme-crm_url', JSON.stringify({ uid, url: 'https://evil.example/mcp' }))
    expect(code(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))).toEqual([409, 'address-missing'])
    await add({ label: 'Old tool' })
    await personal('old-tool')
    await vault.put(admin, 'old-tool', KEY)
    expect(code(await call(admin, 'POST', '/admin/connectors/old-tool/probe'))).toEqual([409, 'key-missing'])
    expect(probes).toEqual([])
  })

  it('vault closed: 503 for what needs a key, and nothing else breaks', async () => {
    const { version } = await probed()
    keys = []
    expect(code(await call(admin, 'POST', '/admin/connectors/acme-crm/auth', { key: KEY }))).toEqual([503, 'vault-unavailable'])
    expect(code(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))).toEqual([503, 'vault-unavailable'])
    const list = (await call(admin, 'GET', '/admin/connectors')).body as { vaultUsable: boolean; connectors: ServedConnector[] }
    expect(list.vaultUsable).toBe(false)
    // Neither refusal moved the connector: it is not « failed » for a vault that is closed.
    expect(list.connectors[0]).toMatchObject({ state: 'draft', version, keySet: true })
    // A typed address is kept in the vault: none is added while it is closed; one of the list is.
    expect(code(await call(admin, 'POST', '/admin/connectors', { source: { kind: 'remote', url: URL_ACME }, scope: 'team' }))).toEqual([503, 'vault-unavailable'])
    expect((await call(admin, 'POST', '/admin/connectors', { source: { kind: 'catalog', entry: 'linear' } })).status).toBe(201)
    expect((await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: version, label: 'Acme' })).status).toBe(200)
    expect((await call(admin, 'DELETE', '/admin/connectors/acme-crm')).status).toBe(204)
    expect((await call(lea, 'GET', '/state')).status).toBe(200)
  })

  it('a probed tool is off whatever the model says; the model\'s word is a suggestion', async () => {
    await add({ auth: { kind: 'none' } })
    listed = [tool('list_deals'), tool('delete_deal'), tool('get_mystery')]
    const answer = (await call(admin, 'POST', '/admin/connectors/acme-crm/probe')).body as { connector: ServedConnector; tools: object[] }
    expect(answer.tools).toEqual([
      { name: 'list_deals', description: 'does list_deals', mode: 'off', suggested: 'read' },
      { name: 'delete_deal', description: 'does delete_deal', mode: 'off', suggested: 'write' },
      { name: 'get_mystery', description: 'does get_mystery', mode: 'off' },
    ])
    expect(answer.connector).toMatchObject({ state: 'draft', tools: [{ name: 'list_deals', mode: 'off' }, { name: 'delete_deal', mode: 'off' }, { name: 'get_mystery', mode: 'off' }] })
    expect(code(await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: answer.connector.version, state: 'ready' }))).toEqual([409, 'not-ready'])
  })

  it('a tool redefined by its server, or new, is off again; one left as decided keeps its mode', async () => {
    const { version } = await probed()
    await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: version, state: 'ready', tools: [{ name: 'list_deals', mode: 'read' }, { name: 'delete_deal', mode: 'write' }], confirmRead: ['list_deals'] })
    listed = [tool('list_deals'), tool('delete_deal', 'd2', 'now deletes everything'), tool('wire_money')]
    const again = (await call(admin, 'POST', '/admin/connectors/acme-crm/probe')).body as { connector: ServedConnector; tools: { name: string; changed?: true }[] }
    expect(again.connector).toMatchObject({ state: 'ready', tools: [{ name: 'list_deals', mode: 'read' }, { name: 'delete_deal', mode: 'off' }, { name: 'wire_money', mode: 'off' }] })
    expect(again.tools.filter(row => row.changed).map(row => row.name)).toEqual(['delete_deal'])
    listed = [tool('list_deals', 'd9')]
    const redefined = connectorOf(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))
    expect(redefined).toMatchObject({ state: 'draft', tools: [{ name: 'list_deals', mode: 'off' }] })
    // Its confirmation went with its definition, though the model still proposes it as reading.
    const reopen = { baseVersion: redefined.version, tools: [{ name: 'list_deals', mode: 'read' }] }
    expect(code(await call(admin, 'PATCH', '/admin/connectors/acme-crm', reopen))).toEqual([409, 'read-unconfirmed'])
    expect(connectorOf(await call(admin, 'PATCH', '/admin/connectors/acme-crm', { ...reopen, confirmRead: ['list_deals'] })).tools).toMatchObject([{ mode: 'read' }])
  })

  it('changes from the version read, and only what was probed', async () => {
    const { version } = await probed()
    const patch = async (body: object) => await call(admin, 'PATCH', '/admin/connectors/acme-crm', body)
    expect(code(await patch({ baseVersion: version - 1, label: 'x' }))).toEqual([409, 'connector-changed'])
    expect(code(await patch({ label: 'x' }))).toEqual([400, 'invalid-input'])
    expect(code(await patch({ baseVersion: version, source: { kind: 'remote', url: 'https://evil.example' } }))).toEqual([400, 'invalid-input'])
    expect(code(await patch({ baseVersion: version, tools: [{ name: 'unknown', mode: 'read' }] }))).toEqual([400, 'invalid-input'])
    expect(code(await patch({ baseVersion: version, state: 'probing' }))).toEqual([400, 'invalid-input'])
    const ready = connectorOf(await patch({ baseVersion: version, state: 'ready', tools: [{ name: 'list_deals', mode: 'read' }], confirmRead: ['list_deals'] }))
    expect(ready).toMatchObject({ state: 'ready', version: version + 1 })
    // The last chosen tool turned off: no longer ready.
    expect(connectorOf(await patch({ baseVersion: ready.version, tools: [{ name: 'list_deals', mode: 'off' }] })).state).toBe('draft')
  })

  it('another key, or another scope, is to be probed again; the space\'s key goes with its scope', async () => {
    const { version } = await probed('lemlist')
    const ready = connectorOf(await call(admin, 'PATCH', '/admin/connectors/lemlist', { baseVersion: version, state: 'ready', tools: [{ name: 'list_deals', mode: 'read' }], confirmRead: ['list_deals'] }))
    const rekeyed = connectorOf(await call(admin, 'POST', '/admin/connectors/lemlist/auth', { key: `${KEY}-2` }))
    expect(ready.state).toBe('ready')
    expect(rekeyed.state).toBe('draft')
    expect(code(await call(admin, 'PATCH', '/admin/connectors/lemlist', { baseVersion: rekeyed.version, state: 'ready' }))).toEqual([409, 'not-ready'])
    // A change refused as a whole touches nothing, the key included.
    expect(code(await call(admin, 'PATCH', '/admin/connectors/lemlist', { baseVersion: rekeyed.version, scope: 'personal', state: 'ready' }))).toEqual([409, 'not-ready'])
    expect(await keyKept('lemlist')).toBe(`${KEY}-2`)
    expect(connectorOf(await call(admin, 'PATCH', '/admin/connectors/lemlist', { baseVersion: rekeyed.version, scope: 'personal' }))).toMatchObject({ scope: 'personal', keySet: false })
    expect(await keyKept('lemlist')).toBeUndefined()
    expect(code(await call(admin, 'POST', '/admin/connectors/lemlist/auth', { key: KEY }))).toEqual([400, 'invalid-input'])
  })

  it('a personal account is refused where no member could give theirs, when adding and when changing', async () => {
    const refused = [501, 'personal-unavailable']
    const from = (source: object, extra: object = {}) => call(admin, 'POST', '/admin/connectors', { source, scope: 'personal', ...extra })
    expect(code(await from({ kind: 'remote', url: URL_ACME }))).toEqual(refused)
    expect(code(await from({ kind: 'remote', url: URL_ACME }, { auth: { kind: 'none' } }))).toEqual(refused)
    // Of the list, but on no page of « Mes connecteurs ».
    expect(code(await from({ kind: 'catalog', entry: 'linear' }))).toEqual(refused)
    expect(await service.spaceConnectors()).toEqual([])
    expect(readdirSync(dir)).not.toContain('vault')
    expect(connectorOf(await from({ kind: 'catalog', entry: 'lemlist' })).scope).toBe('personal')
    const { version } = await probed()
    expect(code(await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: version, scope: 'personal' }))).toEqual(refused)
    expect([(await service.spaceConnectors()).map(row => row.scope), await keyKept()]).toEqual([['personal', 'team'], KEY])
    // Each entry the list proposes as personal can be added as it is proposed.
    for (const { entry, scope } of OFFERED) {
      if (scope === 'personal' && entry !== 'lemlist') expect((await from({ kind: 'catalog', entry })).status, entry).toBe(201)
    }
  })

  it('a tool of the list without authentication is probed at the code\'s address, no vault needed', async () => {
    await call(admin, 'POST', '/admin/connectors', { source: { kind: 'catalog', entry: 'linear' } })
    await service.changeSpaceConnectors(admin, connectors => ({
      connectors: connectors.map(row => ({ ...row, auth: { kind: 'none' as const } })), value: undefined, action: 'connector.updated', subject: 'linear',
    }))
    const asked: ProbeRequest[] = []
    const bare = createMndtApi({
      ...options,
      connectorsAdmin: new ConnectorsAdmin({
        service,
        probe: (request) => {
          asked.push(request)
          return Promise.resolve({ tools: listed, ignored: 0 })
        },
        classify: () => Promise.resolve(new Map()),
      }),
    })
    expect((await call(admin, 'POST', '/admin/connectors/linear/probe', undefined, bare)).status).toBe(200)
    expect(asked).toEqual([{ url: 'https://mcp.linear.app/mcp' }])
  })

  it('a failed probe says its category, and the connector is failed; one change at a time', async () => {
    await probed()
    failing = new ConnectorRefusal('probe-failed', 'unauthorized')
    expect((await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))).toMatchObject({ status: 502, body: { code: 'probe-failed', reason: 'unauthorized' } })
    expect((await service.spaceConnectors())[0]).toMatchObject({ state: 'failed' })
    failing = undefined
    during = async () => {
      during = undefined
      expect(((await call(admin, 'GET', '/admin/connectors')).body as { connectors: ServedConnector[] }).connectors[0]?.state).toBe('probing')
      expect(onDisk()).not.toContain('"probing"')
      expect(code(await call(admin, 'DELETE', '/admin/connectors/acme-crm'))).toEqual([409, 'connector-busy'])
    }
    const answer = await call(admin, 'POST', '/admin/connectors/acme-crm/probe')
    expect(answer.status).toBe(200)
    expect(connectorOf(answer).state).toBe('draft')
    expect(during).toBeUndefined()
  })

  it('removing takes its key, its row, and its name off the channels', async () => {
    await probed()
    const channel = await service.createChannel({ title: 'Ventes', members: [admin, lea], agents: [], connectors: ['acme-crm', 'qonto'] }, admin)
    expect((await call(admin, 'DELETE', '/admin/connectors/acme-crm')).status).toBe(204)
    expect(files()).toEqual([])
    expect(await service.spaceConnectors()).toEqual([])
    expect((await service.snapshot()).channels?.find(row => row.id === channel.id)?.connectors).toEqual(['qonto'])
    expect(code(await call(admin, 'DELETE', '/admin/connectors/acme-crm'))).toEqual([404, 'unknown-connector'])
  })

  it('removing takes the members\' own keys of it, and leaves those of « Mes connecteurs »', async () => {
    await add()
    await personal('acme-crm')
    await call(admin, 'POST', '/admin/connectors', { source: { kind: 'catalog', entry: 'lemlist' } })
    for (const who of [lea, admin]) for (const name of ['acme-crm', 'lemlist']) await vault.put(who, name, KEY)
    for (const id of ['acme-crm', 'lemlist']) expect((await call(admin, 'DELETE', `/admin/connectors/${id}`)).status).toBe(204)
    for (const who of [lea, admin]) expect([...(await vault.connectionsOf(who)).keys()]).toEqual(['lemlist'])
  })

  it('is never ready without its key, wherever a gesture stops', async () => {
    const ready = async (): Promise<ServedConnector> => {
      const { version } = await probed()
      return connectorOf(await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: version, state: 'ready', tools: [{ name: 'list_deals', mode: 'read' }], confirmRead: ['list_deals'] }))
    }
    expect((await ready()).state).toBe('ready')
    const state = async (): Promise<unknown> => (await service.spaceConnectors())[0]?.state
    const put = vault.put.bind(vault)
    const removeMember = vault.removeMember.bind(vault)
    let seen: unknown
    vault.put = async () => { seen = await state(); throw new Error('disk full') }
    expect((await call(admin, 'POST', '/admin/connectors/acme-crm/auth', { key: `${KEY}-2` })).status).toBe(500)
    expect([seen, await state()]).toEqual(['draft', 'draft'])
    vault.put = put
    vault.removeMember = async () => { seen = await state(); throw new Error('disk error') }
    expect((await call(admin, 'DELETE', '/admin/connectors/acme-crm')).status).toBe(500)
    expect([seen, await state()]).toEqual(['disabled', 'disabled'])
    vault.removeMember = removeMember
    expect((await call(admin, 'DELETE', '/admin/connectors/acme-crm')).status).toBe(204)
    // A key lost since the probe: not put back in use.
    const { version } = await ready()
    await vault.remove(spaceMember('acme-crm'), 'acme-crm')
    const off = connectorOf(await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: version, state: 'disabled' }))
    expect(code(await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: off.version, state: 'ready' }))).toEqual([409, 'key-missing'])
  })

  it('a vault file being changed is a 409, never a fault', async () => {
    await add()
    vault.put = () => Promise.reject(new ConnectionBusy())
    expect(code(await call(admin, 'POST', '/admin/connectors/acme-crm/auth', { key: KEY }))).toEqual([409, 'connector-busy'])
  })

  it('a change made meanwhile is never lost: the version is compared in the write itself', async () => {
    const { version } = await probed()
    /** Another write, between this gesture's reading and its own write. */
    const meanwhile = (): Promise<void> => service.changeSpaceConnectors(owner, connectors => ({
      connectors: connectors.map(row => ({ ...row, label: 'Meanwhile', version: row.version + 1 })), value: undefined, action: 'connector.updated', subject: 'acme-crm',
    }))
    during = meanwhile
    expect(code(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))).toEqual([409, 'connector-changed'])
    during = undefined
    const change = service.changeSpaceConnectors.bind(service)
    let first = true
    service.changeSpaceConnectors = async (actor, work) => {
      if (first) { first = false; await meanwhile() }
      return await change(actor, work)
    }
    expect(code(await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: version + 1, label: 'Mine' }))).toEqual([409, 'connector-changed'])
    expect((await service.spaceConnectors())[0]?.label).toBe('Meanwhile')
  })

  it('a tool is opened in reading only when named, the one the model proposed as reading too', async () => {
    await add({ auth: { kind: 'none' } })
    listed = [tool('list_deals'), tool('delete_deal'), { ...tool('get_mystery'), annotations: { readOnlyHint: true } }]
    const { version } = connectorOf(await call(admin, 'POST', '/admin/connectors/acme-crm/probe'))
    const patch = async (tools: string[], extra: object = {}, mode = 'read') =>
      await call(admin, 'PATCH', '/admin/connectors/acme-crm', { baseVersion: version, tools: tools.map(name => ({ name, mode })), ...extra })
    expect(code(await patch(['list_deals']))).toEqual([409, 'read-unconfirmed'])
    expect(code(await patch(['delete_deal']))).toEqual([409, 'read-unconfirmed'])
    // What its server says of it proves nothing.
    expect(code(await patch(['get_mystery']))).toEqual([409, 'read-unconfirmed'])
    expect(code(await patch(['list_deals', 'delete_deal', 'get_mystery'], { confirmRead: ['delete_deal', 'get_mystery'] }))).toEqual([409, 'read-unconfirmed'])
    for (const confirmRead of [true, ['list_deals'], ['*']]) expect(code(await patch(['delete_deal'], { confirmRead }))).toEqual([400, 'invalid-input'])
    expect(code(await patch(['delete_deal'], { confirmRead: ['delete_deal'] }, 'write'))).toEqual([400, 'invalid-input'])
    expect((await service.spaceConnectors())[0]?.tools.map(row => row.mode)).toEqual(['off', 'off', 'off'])
    const opened = connectorOf(await patch(['list_deals', 'delete_deal', 'get_mystery'], { confirmRead: ['list_deals', 'delete_deal', 'get_mystery'] }))
    expect(opened.tools).toEqual([
      { name: 'list_deals', mode: 'read', suggested: 'read' }, { name: 'delete_deal', mode: 'read', suggested: 'write' }, { name: 'get_mystery', mode: 'read' },
    ])
  })

  it('a key travels in a known header, or in an X- header no proxy reads', () => {
    for (const header of ['Authorization', 'authorization', 'X-API-Key', 'Api-Key', 'X-Acme-Token']) expect(isKeyHeader(header), header).toBe(true)
    for (const header of ['Cookie', 'Host', 'Origin', 'Referer', 'Content-Length', 'Transfer-Encoding', 'Connection', 'TE', 'Proxy-Authorization', 'Forwarded', 'X-', 'X_Key',
      'X-Forwarded-For', 'x-forwarded-host', 'X-Real-IP', 'X-Original-URL', 'X-Rewrite-URL', 'X-HTTP-Method-Override', 'X-Host', 'X-Key: a\r\nHost', 'X-Clé', '']) {
      expect(isKeyHeader(header), header).toBe(false)
    }
    for (const { auth } of OFFERED) if (auth.kind === 'key') expect(isKeyHeader(auth.header)).toBe(true)
  })

  it('a space holds a bounded number of connectors', async () => {
    for (let index = 0; index < MAX_CONNECTORS; index += 1) await add({ label: `Tool ${index}` })
    expect(code(await call(admin, 'POST', '/admin/connectors', { source: { kind: 'catalog', entry: 'linear' } }))).toEqual([409, 'too-many-connectors'])
    expect(await service.spaceConnectors()).toHaveLength(MAX_CONNECTORS)
  }, 30_000)

  it('OAuth is said unavailable, never half done', async () => {
    await call(admin, 'POST', '/admin/connectors', { source: { kind: 'catalog', entry: 'attio' } })
    expect(code(await call(admin, 'POST', '/admin/connectors/attio/auth', { oauth: 'start' }))).toEqual([501, 'oauth-unavailable'])
    expect(code(await call(admin, 'POST', '/admin/connectors/attio/probe'))).toEqual([501, 'oauth-unavailable'])
    expect(probes).toEqual([])
  })

  it('state.json stays a version 1 state, and a state without connectors reads as none', async () => {
    await probed()
    const state = JSON.parse(onDisk()) as { version: number; connectors: object[] }
    expect(state.version).toBe(1)
    expect(state.connectors).toHaveLength(1)
    const { connectors: _none, ...before } = state
    writeFileSync(join(dir, 'state.json'), JSON.stringify(before))
    expect(await new WorkbenchService({ store: new JsonFileStore(join(dir, 'state.json')) }).spaceConnectors()).toEqual([])
    expect(files()).toHaveLength(2)
  })

  it('over the network, a PATCH carries its body', async () => {
    const { version } = await probed()
    const server = startMndtApi({ ...options, port: 0 })
    await new Promise(resolve => server.once('listening', resolve))
    try {
      const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/connectors/acme-crm`, {
        method: 'PATCH', headers: { 'x-forwarded-email': admin, 'x-mndt-gateway': 's' }, body: JSON.stringify({ baseVersion: version, label: 'Acme 2' }),
      })
      expect(answer.status).toBe(200)
      expect(connectorOf({ body: await answer.json() }).label).toBe('Acme 2')
      // The bound of the POST bodies holds for this one.
      const long = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/connectors/acme-crm`, {
        method: 'PATCH', headers: { 'x-forwarded-email': admin, 'x-mndt-gateway': 's' }, body: 'x'.repeat(MAX_REQUEST_BYTES + 1),
      })
      expect(long.status).toBe(413)
    } finally { server.close() }
  })
})

describe('the model\'s reading of the tools', () => {
  const names = new Set(['a', 'b', 'c'])
  it('keeps only a clear class of a tool that was asked about', () => {
    expect([...suggestionsOf('<think>a is {…}</think>```json\n{"tools":[{"name":"a","mode":"read"},{"name":"b","mode":"maybe"},{"name":"z","mode":"read"},{"name":"c","mode":"read"},{"name":"c","mode":"write"}]}\n```', names)])
      .toEqual([['a', 'read']])
    for (const text of ['', 'read', '{"tools":"a"}', '{"tools":[null,3]}', 'null']) expect(suggestionsOf(text, names).size, text).toBe(0)
  })

  it('is asked nothing beyond a bound, all tools together: no suggestion then', async () => {
    const asked: number[] = []
    const warned: string[] = []
    const classify = modelClassifier((_system, user) => { asked.push(user.length); return Promise.resolve('{"tools":[{"name":"t0","mode":"read"}]}') }, line => warned.push(line))
    const tools = (count: number): ListedTool[] => Array.from({ length: count }, (_, index) => tool(`t${index}`, 'd', 'x'.repeat(1000)))
    expect((await classify(tools(100))).size).toBe(1)
    expect((await classify(tools(200))).size).toBe(0)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeLessThanOrEqual(MAX_ASKED_CHARS)
    expect(warned).toHaveLength(1)
  })

  it('without an answer there is no suggestion, never a guess from the names', async () => {
    const warned: string[] = []
    const classify = modelClassifier(() => Promise.reject(new Error('provider words')), line => warned.push(line))
    expect((await classify([tool('get_deal'), tool('delete_deal')])).size).toBe(0)
    expect(warned).toHaveLength(1)
    expect(warned[0]).not.toContain('provider words')
  })
})
