/**
 * The members' personal connections (contract of 04/12): the vault (sealed, bound to
 * its member and connector, one file each), the routes (states and gestures, never a
 * value), the propose_connection card (its requester's alone), the team's grid
 * (rights.write only), the turn's missing connections, and a key pasted in a thread.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Channel } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import type { TurnScheduler } from '../src/turns.ts'
import {
  CONNECTIONS, ConnectionBusy, ConnectionVault, keyOf, keyShape, keysOf, maskPastedKeys, MASKED, MAX_KNOWN_KEYS, MAX_KEY_LENGTH,
  MAX_MASKED_LENGTH, MessageTooLong, missingConnections, myConnections, readerOf, teamConnections, TooManyConnections, VaultDamaged,
  VaultKeySource, readerProblem, unsafeVaultEnv, vaultApiOf,
  VaultUnavailable,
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

  it('keysOf reads every file the member holds, a connector out of the catalog included, up to MAX_KNOWN_KEYS', async () => {
    for (const entry of CONNECTIONS) await vault.put(lea, entry.connector, `${QONTO_KEY}${entry.connector}`)
    for (const extra of ['extra1', 'extra2', 'extra3']) await vault.put(lea, extra, `${BREVO_KEY}${extra}`)
    const known = await keysOf(vault, lea)
    expect(known).toHaveLength(CONNECTIONS.length + 3)
    expect(known.filter(key => key.includes('extra'))).toHaveLength(3)
    // Up to the cap, every file is read; one more and the writer is refused whole, never masked for a part.
    for (let index = CONNECTIONS.length + 3; index < MAX_KNOWN_KEYS; index += 1) await vault.put(lea, `more${index}`, `${BREVO_KEY}more${index}`)
    expect(await keysOf(vault, lea)).toHaveLength(MAX_KNOWN_KEYS)
    await vault.put(lea, 'onetoomany', `${BREVO_KEY}onetoomany`)
    await expect(keysOf(vault, lea)).rejects.toBeInstanceOf(TooManyConnections)
    expect(() => maskPastedKeys('x', Array.from({ length: MAX_KNOWN_KEYS + 1 }, (_, index) => `${BREVO_KEY}${index}`))).toThrow()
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

  /** @param member - a member. @param connector - a connector. @returns its file in the vault. */
  const fileOf = (member: string, connector: string): string =>
    join(dir, createHash('sha256').update(member).digest('hex').slice(0, 32), `${connector}.json`)
  const stateOfLea = async (connector: string) => (await vault.connectionsOf(lea)).get(connector)

  it('a file moved to another member, or to another connector, is damaged: never read as « not connected », never opened', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    await vault.put(max, 'brevo', BREVO_KEY)
    // Lea's sealed qonto copied as Max's: its member says Lea, its AAD says Lea.
    writeFileSync(fileOf(max, 'qonto'), readFileSync(fileOf(lea, 'qonto')))
    expect((await vault.connectionsOf(max)).get('qonto')).toEqual({ member: max, connector: 'qonto', damaged: true })
    await expect(vault.secret(max, 'qonto')).rejects.toBeInstanceOf(VaultDamaged)
    // Lea's qonto renamed brevo.
    writeFileSync(fileOf(lea, 'brevo'), readFileSync(fileOf(lea, 'qonto')))
    expect(await stateOfLea('brevo')).toMatchObject({ damaged: true })
    await expect(vault.secret(lea, 'brevo')).rejects.toBeInstanceOf(VaultDamaged)
  })

  it('a file copied to another member, its member rewritten to match, is damaged: the seal is bound to its first owner', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    await vault.put(max, 'brevo', BREVO_KEY)
    const copied = JSON.parse(readFileSync(fileOf(lea, 'qonto'), 'utf8')) as Record<string, string>
    writeFileSync(fileOf(max, 'qonto'), JSON.stringify({ ...copied, member: max }))
    expect((await vault.connectionsOf(max)).get('qonto')).toMatchObject({ damaged: true })
    await expect(vault.secret(max, 'qonto')).rejects.toBeInstanceOf(VaultDamaged)
    // Lea's own file still opens, for her alone.
    expect(await vault.secret(lea, 'qonto')).toBe(QONTO_KEY)
  })

  it('a tampered, truncated or edited file is damaged and fails loudly; another key does not open it', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    const file = fileOf(lea, 'qonto')
    const body = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
    const data = Buffer.from(body.data as string, 'base64')
    data[0] = (data[0] as number) ^ 1
    writeFileSync(file, JSON.stringify({ ...body, data: data.toString('base64') }))
    expect(await stateOfLea('qonto')).toMatchObject({ damaged: true })
    await expect(vault.secret(lea, 'qonto')).rejects.toBeInstanceOf(VaultDamaged)
    // Truncated: half a file.
    await vault.put(lea, 'qonto', QONTO_KEY)
    const whole = readFileSync(file, 'utf8')
    writeFileSync(file, whole.slice(0, Math.floor(whole.length / 2)))
    expect(await stateOfLea('qonto')).toEqual({ member: lea, connector: 'qonto', damaged: true })
    await expect(vault.secret(lea, 'qonto')).rejects.toBeInstanceOf(VaultDamaged)
    // Its clear fields are sealed too: a date, an end, a key version edited.
    for (const edit of [{ at: '2020-01-01T00:00:00.000Z' }, { expiresAt: '2099-01-01T00:00:00.000Z' }, { account: 'autre@ailleurs.fr' }]) {
      await vault.put(lea, 'qonto', QONTO_KEY)
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), ...edit }))
      expect(await stateOfLea('qonto')).toMatchObject({ damaged: true })
    }
    // A short IV or a short tag: not the vault's file.
    for (const edit of [{ iv: randomBytes(8).toString('base64') }, { tag: randomBytes(12).toString('base64') }]) {
      await vault.put(lea, 'qonto', QONTO_KEY)
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), ...edit }))
      expect(await stateOfLea('qonto')).toMatchObject({ damaged: true })
      await expect(vault.secret(lea, 'qonto')).rejects.toBeInstanceOf(VaultDamaged)
    }
    await vault.put(lea, 'qonto', QONTO_KEY)
    keys = [{ key: randomBytes(32), version: '3' }]
    await expect(vault.secret(lea, 'qonto')).rejects.toBeInstanceOf(VaultDamaged)
  })

  it('a damaged file is removed by its member, and with the member who leaves', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    await vault.put(lea, 'brevo', BREVO_KEY)
    writeFileSync(fileOf(lea, 'qonto'), '{ pas du json')
    expect(await vault.remove(lea, 'qonto')).toBe(true)
    expect(await stateOfLea('qonto')).toBeUndefined()
    writeFileSync(fileOf(lea, 'brevo'), '\u0000\u0001')
    writeFileSync(`${fileOf(lea, 'brevo')}.0badf00d.tmp`, 'partial')
    expect(await vault.removeMember(lea)).toBe(1)
    expect(existsSync(dirname(fileOf(lea, 'brevo')))).toBe(false)
  })

  it('folders of mode 700, files of mode 600, written whole: a partial file left by a crash is never a connection', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(dirname(fileOf(lea, 'qonto'))).mode & 0o777).toBe(0o700)
    expect(statSync(fileOf(lea, 'qonto')).mode & 0o777).toBe(0o600)
    expect(readdirSync(dirname(fileOf(lea, 'qonto')))).toEqual(['qonto.json'])
    writeFileSync(`${fileOf(lea, 'brevo')}.deadbeef.tmp`, readFileSync(fileOf(lea, 'qonto')))
    expect([...(await vault.connectionsOf(lea)).keys()]).toEqual(['qonto'])
    await expect(vault.secret(lea, 'brevo')).resolves.toBeUndefined()
  })

  it('two changes of the same connection at once: the second is refused as busy, another connection is not', async () => {
    const results = await Promise.allSettled([vault.put(lea, 'qonto', QONTO_KEY), vault.put(lea, 'qonto', BREVO_KEY), vault.put(lea, 'brevo', BREVO_KEY)])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(ConnectionBusy)
    expect(await vault.secret(lea, 'qonto')).toBe(QONTO_KEY)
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

  it('missingConnections: the catalog servers the actor lacks; a closed vault verifies nothing (thrown, never « missing »)', async () => {
    await vault.put(lea, 'qonto', QONTO_KEY)
    expect(await missingConnections(vault, lea, ['qonto', 'brevo', 'swing', 'approvals'])).toEqual(['brevo'])
    expect(await missingConnections(vault, max, ['qonto', 'swing'])).toEqual(['qonto'])
    expect(await missingConnections(vault, '', ['qonto'])).toEqual(['qonto'])
    // A damaged file is not a connection a turn may use: missing, never run on the space's account.
    writeFileSync(fileOf(lea, 'qonto'), '{ abîmé')
    expect(await missingConnections(vault, lea, ['qonto', 'swing'])).toEqual(['qonto'])
    keys = []
    await expect(missingConnections(vault, lea, ['qonto', 'swing'])).rejects.toBeInstanceOf(VaultUnavailable)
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
    expect(readerOf(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID="${ID}"\n`)).toEqual({ token: TOKEN, secretId: ID, region: 'fr-par', api: 'https://api.scaleway.com' })
    // The file never names the API's origin (C on #209): a rehearsal's file copied into production is refused, said.
    const named = `SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\nMNDT_VAULT_API=http://fakesm:8000/\n`
    expect(readerOf(named)).toBeUndefined()
    expect(readerProblem(named)).toContain('MNDT_VAULT_API is not read from the reader file')
    expect(readerProblem(`MNDT_VAULT_SECRET_ID=${ID}\n`)).toBe('SCW_SECRET_KEY is missing')
    expect(readerProblem(`SCW_SECRET_KEY=${TOKEN}\n`)).toBe('MNDT_VAULT_SECRET_ID is missing')
    expect(readerProblem(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\nMNDT_VAULT_REGION=paris\n`)).toContain('MNDT_VAULT_REGION')
    // Its origin: Scaleway's, https always; a rehearsal alone names its https stand-in.
    expect(vaultApiOf({})).toEqual({ api: 'https://api.scaleway.com', rehearsal: false })
    expect(vaultApiOf({ MNDT_VAULT_REHEARSAL_API: 'https://fakesm:8443' })).toEqual({ api: 'https://api.scaleway.com', rehearsal: false })
    expect(vaultApiOf({ MNDT_REHEARSAL: '1', MNDT_VAULT_REHEARSAL_API: 'https://fakesm:8443/' })).toEqual({ api: 'https://fakesm:8443', rehearsal: true })
    for (const api of ['http://fakesm:8000', 'ftp://x', 'https://user:pw@x', 'https://x/path', 'https://x?q=1', 'x:80']) {
      expect(vaultApiOf({ MNDT_REHEARSAL: '1', MNDT_VAULT_REHEARSAL_API: api }).api).toBe('https://api.scaleway.com')
      expect(readerOf(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`, api)).toBeUndefined()
    }
    expect(readerOf(`SCW_SECRET_KEY=nope\nMNDT_VAULT_SECRET_ID=${ID}\n`)).toBeUndefined()
    expect(keyOf(randomBytes(32))?.length).toBe(32)
    expect(keyOf(Buffer.from(randomBytes(32).toString('base64')))?.length).toBe(32)
    expect(keyOf(randomBytes(16))).toBeUndefined()
  })

  it('loads the key and says its version, never its value; says each cause by category', async () => {
    const said: string[] = []
    const key = randomBytes(32)
    const file = reader(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`)
    let asked: { url: string; token: string | null; redirect: RequestRedirect | undefined } | undefined
    const fetcher = (async (url: string, init: RequestInit) => {
      if (url.includes('?status=enabled')) return new Response(JSON.stringify({ versions: [{ revision: 2, status: 'enabled' }], total_count: 1 }), { status: 200 })
      asked = { url, token: new Headers(init.headers).get('x-auth-token'), redirect: init.redirect }
      return new Response(JSON.stringify({ data: key.toString('base64'), revision: 2 }), { status: 200 })
    }) as unknown as typeof fetch
    const source = new VaultKeySource({ readerFile: file, fetch: fetcher, warn: line => said.push(line) })
    expect(await source.load()).toBe(true)
    expect(asked?.url).toBe(`https://api.scaleway.com/secret-manager/v1beta1/regions/fr-par/secrets/${ID}/versions/latest/access`)
    expect(asked?.redirect).toBe('error')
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

  it('its reader file absent, unreadable or malformed: each said in its words, never a value; Secret Manager not reached: its cause said', async () => {
    const said: string[] = []
    const fetcher = (async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) }) }) as unknown as typeof fetch
    const load = async (file: string) => {
      const source = new VaultKeySource({ readerFile: file, fetch: fetcher, warn: line => said.push(line), retryMs: 3_600_000 })
      await source.load()
      source.stop()
      return source.cause()
    }
    expect(await load(join(mkdtempSync(join(tmpdir(), 'mndt-reader-')), 'gone.env'))).toBe('absent')
    expect(said.at(-1)).toContain('vault reader file absent')
    expect(await load(mkdtempSync(join(tmpdir(), 'mndt-reader-')))).toBe('unreadable')
    expect(said.at(-1)).toContain('vault reader file unreadable (not a plain file)')
    expect(await load(reader(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\nMNDT_VAULT_API=http://fakesm:8000\n`))).toBe('malformed')
    expect(said.at(-1)).toContain('vault reader file malformed (MNDT_VAULT_API is not read from the reader file')
    expect(await load(reader(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`))).toBe('unreachable')
    expect(said).toContain('mndt: Secret Manager not reached (TypeError ENOTFOUND)')
    expect(said.join('\n')).not.toContain(TOKEN)
  })

  it('outside a rehearsal, an environment that would skip Secret Manager\'s TLS refuses the reader, named, never its value (C on the integration, V4)', async () => {
    // The image's own NODE_OPTIONS (Dockerfile.workbench) is no reason.
    expect(unsafeVaultEnv({ NODE_OPTIONS: '--max-old-space-size=3072' })).toBeUndefined()
    expect(unsafeVaultEnv({ NODE_OPTIONS: '--experimental-strip-types --max-old-space-size=6144' })).toBeUndefined()
    expect(unsafeVaultEnv({ NODE_TLS_REJECT_UNAUTHORIZED: '1' })).toBeUndefined()
    expect(unsafeVaultEnv({ NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toBe('NODE_TLS_REJECT_UNAUTHORIZED')
    expect(unsafeVaultEnv({ NODE_EXTRA_CA_CERTS: '/tmp/evil.pem' })).toBe('NODE_EXTRA_CA_CERTS')
    expect(unsafeVaultEnv({ NODE_OPTIONS: '--max-old-space-size=3072 --use-openssl-ca' })).toBe('NODE_OPTIONS')
    // A rehearsal trusts its own stand-in's certificate.
    expect(unsafeVaultEnv({ MNDT_REHEARSAL: '1', NODE_EXTRA_CA_CERTS: '/opt/vault-tls/cert.pem' })).toBeUndefined()
    const said: string[] = []
    let asked = false
    const fetcher = (async () => { asked = true; return new Response('{}') }) as unknown as typeof fetch
    const source = new VaultKeySource({ readerFile: reader(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`), fetch: fetcher,
      unsafeEnv: unsafeVaultEnv({ NODE_TLS_REJECT_UNAUTHORIZED: '0' }), warn: line => said.push(line), retryMs: 3_600_000 })
    expect(await source.load()).toBe(false)
    expect(source.cause()).toBe('unsafe-env')
    expect(asked).toBe(false)
    expect(said.at(-1)).toContain('vault reader refused: NODE_TLS_REJECT_UNAUTHORIZED is set')
    expect(said.join()).not.toContain(TOKEN)
    source.stop()
  })

  it('a reader file others may read is refused, never used (exposed)', async () => {
    const file = reader(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`)
    chmodSync(file, 0o644)
    let asked = false
    const fetcher = (async () => { asked = true; return new Response('{}') }) as unknown as typeof fetch
    const source = new VaultKeySource({ readerFile: file, fetch: fetcher, warn: () => undefined, retryMs: 3_600_000 })
    expect(await source.load()).toBe(false)
    expect(source.cause()).toBe('exposed')
    expect(asked).toBe(false)
    source.stop()
  })

  it('a rotation: the earlier enabled versions are read too, so what they sealed still opens; a version not read is locked, never damaged', async () => {
    const v1 = randomBytes(32)
    const v2 = randomBytes(32)
    const file = reader(`SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`)
    let listing = true
    const fetcher = (async (url: string) => {
      if (url.includes('?status=enabled')) {
        return listing
          ? new Response(JSON.stringify({ versions: [{ revision: 2 }, { revision: 1 }], total_count: 2 }), { status: 200 })
          : new Response('{}', { status: 403 })
      }
      const which = /versions\/([^/]+)\/access/.exec(url)?.[1]
      const key = which === '1' ? v1 : v2
      return new Response(JSON.stringify({ data: key.toString('base64'), revision: which === '1' ? 1 : 2 }), { status: 200 })
    }) as unknown as typeof fetch
    // Lea connected under version 1, before the rotation.
    const dir = mkdtempSync(join(tmpdir(), 'mndt-vault-'))
    const before = new ConnectionVault(dir, () => [{ key: v1, version: '1' }])
    await before.put(lea, 'qonto', QONTO_KEY)
    const said: string[] = []
    const source = new VaultKeySource({ readerFile: file, fetch: fetcher, warn: line => said.push(line) })
    expect(await source.load()).toBe(true)
    expect(source.keys().map(key => key.version)).toEqual(['2', '1'])
    expect(said).toEqual(['mndt: vault key loaded (version 2; earlier versions 1)'])
    const after = new ConnectionVault(dir, () => source.keys())
    expect(await after.secret(lea, 'qonto')).toBe(QONTO_KEY)
    expect((await myConnections(after, lea))[0]).toMatchObject({ state: 'connected', usable: true })
    // New writes seal with the latest.
    await after.put(lea, 'brevo', BREVO_KEY)
    // The earlier versions could not be listed (a narrower right): version 1 is not read.
    listing = false
    const narrow = new VaultKeySource({ readerFile: file, fetch: fetcher, warn: line => said.push(line) })
    expect(await narrow.load()).toBe(true)
    expect(said.at(-1)).toBe('mndt: vault key loaded (version 2); earlier versions not read (unauthorized)')
    const locked = new ConnectionVault(dir, () => narrow.keys())
    expect((await locked.connectionsOf(lea)).get('qonto')).toMatchObject({ locked: true })
    expect((await locked.connectionsOf(lea)).get('qonto')?.damaged).toBeUndefined()
    await expect(locked.secret(lea, 'qonto')).rejects.toBeInstanceOf(VaultUnavailable)
    expect(await locked.secret(lea, 'brevo')).toBe(BREVO_KEY)
    const rows = await myConnections(locked, lea)
    expect(rows[0]).toMatchObject({ connector: 'qonto', state: 'connected', usable: false, can: { connect: false, disconnect: false } })
    expect(rows[2]).toMatchObject({ connector: 'brevo', state: 'connected', usable: true })
    expect(await missingConnections(locked, lea, ['qonto', 'brevo'])).toEqual(['qonto'])
    expect((await teamConnections(locked, [lea], () => undefined)).find(cell => cell.connector === 'qonto')).toEqual({ member: lea, connector: 'qonto', connected: false })
  })
})

describe('the vault key, read again', () => {
  const ID = '11111111-2222-3333-4444-555555555555'
  const TOKEN = '66666666-7777-8888-9999-000000000000'

  it('every few minutes, in steady state too: a disabled version stops opening; an outage keeps the keys, a revocation drops them', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mndt-reader-')), 'vault-reader.env')
    writeFileSync(file, `SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`, { mode: 0o600 })
    const v1 = randomBytes(32)
    const v2 = randomBytes(32)
    let enabled = ['2', '1']
    let status = 200
    let calls = 0
    const fetcher = (async (url: string) => {
      calls += 1
      if (status !== 200) return new Response('{}', { status })
      if (url.includes('?status=enabled')) {
        // Two pages: the pagination is followed.
        const page = Number(/page=(\d+)/.exec(url)?.[1] ?? '1')
        const versions = enabled.slice(page - 1, page).map(revision => ({ revision: Number(revision) }))
        return new Response(JSON.stringify({ versions, total_count: enabled.length }), { status: 200 })
      }
      const which = /versions\/([^/]+)\/access/.exec(url)?.[1]
      return new Response(JSON.stringify({ data: (which === '1' ? v1 : v2).toString('base64'), revision: which === '1' ? 1 : 2 }), { status: 200 })
    }) as unknown as typeof fetch
    const dir = mkdtempSync(join(tmpdir(), 'mndt-vault-'))
    await new ConnectionVault(dir, () => [{ key: v1, version: '1' }]).put(lea, 'qonto', QONTO_KEY)
    const said: string[] = []
    const source = new VaultKeySource({ readerFile: file, fetch: fetcher, warn: line => said.push(line), retryMs: 40 })
    const vault = new ConnectionVault(dir, () => source.keys())
    try {
      expect(await source.load()).toBe(true)
      expect(source.keys().map(key => key.version)).toEqual(['2', '1'])
      expect(await vault.secret(lea, 'qonto')).toBe(QONTO_KEY)
      // Steady state: it reads again by itself, and says nothing new while nothing changes.
      const before = calls
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(calls).toBeGreaterThan(before)
      expect(said).toEqual(['mndt: vault key loaded (version 2; earlier versions 1)'])
      // Version 1 disabled in Secret Manager: after the next read it opens nothing.
      enabled = ['2']
      await source.load()
      expect(source.keys().map(key => key.version)).toEqual(['2'])
      await expect(vault.secret(lea, 'qonto')).rejects.toBeInstanceOf(VaultUnavailable)
      expect((await vault.connectionsOf(lea)).get('qonto')).toMatchObject({ locked: true })
      // An outage keeps the keys read; a revocation drops them.
      status = 503
      expect(await source.load()).toBe(true)
      expect(said.at(-1)).toMatch(/^mndt: vault key kept \(version 2\): Secret Manager unreachable/)
      status = 401
      expect(await source.load()).toBe(false)
      expect(source.keys()).toEqual([])
      expect(source.cause()).toBe('unauthorized')
      expect(said.join('\n')).not.toContain(v1.toString('base64'))
      expect(said.join('\n')).not.toContain(v2.toString('base64'))
    } finally {
      source.stop()
    }
  })
})

describe('the vault key, its earlier versions', () => {
  const ID = '11111111-2222-3333-4444-555555555555'
  const TOKEN = '66666666-7777-8888-9999-000000000000'
  const readerFile = (): string => {
    const file = join(mkdtempSync(join(tmpdir(), 'mndt-reader-')), 'vault-reader.env')
    writeFileSync(file, `SCW_SECRET_KEY=${TOKEN}\nMNDT_VAULT_SECRET_ID=${ID}\n`, { mode: 0o600 })
    return file
  }
  const keyFor = (revision: string): Buffer => createHash('sha256').update(`v${revision}`).digest()

  it('only a refusal (401, 404) of the listing purges the earlier versions read; an outage (503, 500) keeps them', async () => {
    let listing = 200
    const fetcher = (async (url: string) => {
      if (url.includes('?status=enabled')) {
        return listing === 200
          ? new Response(JSON.stringify({ versions: [{ revision: 3 }, { revision: 2 }, { revision: 1 }], total_count: 3 }), { status: 200 })
          : new Response('{}', { status: listing })
      }
      const which = /versions\/([^/]+)\/access/.exec(url)?.[1] ?? 'latest'
      const revision = which === 'latest' ? '3' : which
      return new Response(JSON.stringify({ data: keyFor(revision).toString('base64'), revision: Number(revision) }), { status: 200 })
    }) as unknown as typeof fetch
    const said: string[] = []
    const source = new VaultKeySource({ readerFile: readerFile(), fetch: fetcher, warn: line => said.push(line), retryMs: 3_600_000 })
    try {
      await source.load()
      expect(source.keys().map(key => key.version)).toEqual(['3', '2', '1'])
      for (const status of [503, 500]) {
        listing = status
        await source.load()
        expect(source.keys().map(key => key.version)).toEqual(['3', '2', '1'])
      }
      expect(said.at(-1)).toBe('mndt: vault key loaded (version 3; earlier versions 2, 1); earlier versions not read (unreachable)')
      listing = 401
      await source.load()
      expect(source.keys().map(key => key.version)).toEqual(['3'])
      expect(said.at(-1)).toBe('mndt: vault key loaded (version 3); earlier versions not read (unauthorized)')
      listing = 200
      await source.load()
      expect(source.keys().map(key => key.version)).toEqual(['3', '2', '1'])
      listing = 404
      await source.load()
      expect(source.keys().map(key => key.version)).toEqual(['3'])
    } finally {
      source.stop()
    }
  })

  it('a rotation while the listing is down: the previous latest stays in keys()', async () => {
    let latest = '2'
    let listing = 200
    const fetcher = (async (url: string) => {
      if (url.includes('?status=enabled')) {
        return listing === 200
          ? new Response(JSON.stringify({ versions: [{ revision: Number(latest) }], total_count: 1 }), { status: 200 })
          : new Response('{}', { status: listing })
      }
      const which = /versions\/([^/]+)\/access/.exec(url)?.[1] ?? 'latest'
      const revision = which === 'latest' ? latest : which
      return new Response(JSON.stringify({ data: keyFor(revision).toString('base64'), revision: Number(revision) }), { status: 200 })
    }) as unknown as typeof fetch
    const source = new VaultKeySource({ readerFile: readerFile(), fetch: fetcher, warn: () => undefined, retryMs: 3_600_000 })
    try {
      await source.load()
      expect(source.keys().map(key => key.version)).toEqual(['2'])
      // Rotated to 3, the listing down: 2 is kept, what it sealed still opens.
      latest = '3'
      listing = 503
      await source.load()
      expect(source.keys().map(key => key.version)).toEqual(['3', '2'])
      // A refusal of the listing purges it.
      listing = 401
      await source.load()
      expect(source.keys().map(key => key.version)).toEqual(['3'])
    } finally {
      source.stop()
    }
  })

  it('more than 10 pages of enabled versions: too-many-versions said, the latest still read', async () => {
    let pages = 0
    const fetcher = (async (url: string) => {
      if (url.includes('?status=enabled')) {
        pages += 1
        return new Response(JSON.stringify({ versions: [{ revision: 1000 + pages }], total_count: 5000 }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: keyFor('9').toString('base64'), revision: 9 }), { status: 200 })
    }) as unknown as typeof fetch
    const said: string[] = []
    const source = new VaultKeySource({ readerFile: readerFile(), fetch: fetcher, warn: line => said.push(line), retryMs: 3_600_000 })
    try {
      expect(await source.load()).toBe(true)
      expect(pages).toBe(10)
      expect(source.keys().map(key => key.version)).toEqual(['9'])
      expect(said.at(-1)).toBe('mndt: vault key loaded (version 9); earlier versions not read (too-many-versions)')
    } finally {
      source.stop()
    }
  })

  it('stop() during a read in flight arms no further read', async () => {
    let calls = 0
    let release: (() => void) | undefined
    let entered: (() => void) | undefined
    const inFlight = new Promise<void>((resolve) => { entered = resolve })
    const fetcher = (async (url: string) => {
      calls += 1
      if (calls === 1) {
        const held = new Promise<void>((resolve) => { release = resolve })
        entered?.()
        await held
      }
      if (url.includes('?status=enabled')) return new Response(JSON.stringify({ versions: [], total_count: 0 }), { status: 200 })
      return new Response(JSON.stringify({ data: keyFor('1').toString('base64'), revision: 1 }), { status: 200 })
    }) as unknown as typeof fetch
    const source = new VaultKeySource({ readerFile: readerFile(), fetch: fetcher, warn: () => undefined, retryMs: 20 })
    const loading = source.load()
    // Stopped while its first request is in flight, whatever the machine's load.
    await inFlight
    source.stop()
    release?.()
    expect(await loading).toBe(true)
    const after = calls
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(calls).toBe(after)
  })
})

describe('masking a key pasted in a thread', () => {
  it('masks the writer\'s own keys and key-shaped tokens; leaves hashes, UUIDs, links and prose', () => {
    expect(maskPastedKeys(`voici ${QONTO_KEY} merci`, [QONTO_KEY]).text).toBe(`voici ${MASKED} merci`)
    expect(maskPastedKeys(`ma clé brevo ${BREVO_KEY}`).text).toBe(`ma clé brevo ${MASKED}`)
    // Assembled at run time: the image scan (rehearse.sh KEYS) must not find a key-shaped literal here.
    expect(maskPastedKeys(['sk', 'AbCdEf0123456789GhIjKl0123456789MnOp'].join('-')).masked).toBe(1)
    const kept = 'commit 033e5bd3c0a1b2c3d4e5f60718293a4b5c6d7e8f, id 11111111-2222-3333-4444-555555555555, https://exemple.fr/une/page, Bonjour à tous'
    expect(maskPastedKeys(kept)).toEqual({ text: kept, masked: 0 })
  })

  it('a known key cut by a line break or blanks is masked whole', () => {
    const cut = `${QONTO_KEY.slice(0, 20)}\n${QONTO_KEY.slice(20)}`
    expect(maskPastedKeys(`la voici :\n${cut}\nmerci`, [QONTO_KEY]).text).toBe(`la voici :\n${MASKED}\nmerci`)
    const spaced = `${QONTO_KEY.slice(0, 10)} ${QONTO_KEY.slice(10, 30)}  ${QONTO_KEY.slice(30)}`
    expect(maskPastedKeys(`clé ${spaced} ok`, [QONTO_KEY]).text).toBe(`clé ${MASKED} ok`)
  })

  it('an unknown key cut by a line break or a blank is masked whole', () => {
    const key = 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAB7c'
    expect(maskPastedKeys(`${key.slice(0, 18)}\n${key.slice(18)}`).text).toBe(MASKED)
    expect(maskPastedKeys(`tiens ${key.slice(0, 18)} ${key.slice(18)} merci`).text).toBe(`tiens ${MASKED} merci`)
    // Prose around keeps its words: no digit, no join.
    expect(maskPastedKeys('Bonjour Stephane voici la facture numero du mois').masked).toBe(0)
  })

  it('a base64 key with « / » and « + » is masked whole, not in part', () => {
    const key = 'q8Zr/Xk2+Lm9Pq3Rs/Tu4Vw5Xy6Za7Bc8De9Fg0Hi1Jk=='
    expect(maskPastedKeys(`clé ${key} fin`).text).toBe(`clé ${MASKED} fin`)
  })

  it('an unknown key in a link\'s query or fragment is masked, the parameter\'s name, the host and the path kept', () => {
    const key = 'Zq8Xk2Lm9Pq3Rs7Tu4Vw5Xy6Za7Bc8De9Fg'
    expect(maskPastedKeys(`https://api.exemple.fr/v1/data?api_key=${key}&page=2`).text).toBe(`https://api.exemple.fr/v1/data?api_key=${MASKED}&page=2`)
    expect(maskPastedKeys(`https://app.exemple.fr/callback#access_token=${key}`).text).toBe(`https://app.exemple.fr/callback#access_token=${MASKED}`)
    expect(maskPastedKeys('https://exemple.fr/recherche?q=facture&page=2').masked).toBe(0)
  })

  it('a link whose query is cut by a line break or a blank: the key in it is masked whole', () => {
    const cut = 'https://api.exemple.fr/v1?token=AbCdEf1234567890AbCdEf12\nXyZ987654321QwErTy'
    const masked = maskPastedKeys(`voici ${cut}\nmerci`).text
    expect(masked).toBe(`voici https://api.exemple.fr/v1?token=${MASKED}\nmerci`)
    expect(masked).not.toContain('XyZ987654321')
    expect(maskPastedKeys('https://api.exemple.fr/v1?token=AbCdEf1234567890AbCdEf12 XyZ987654321QwErTy').text).toBe(`https://api.exemple.fr/v1?token=${MASKED}`)
  })

  it('a key %-encoded in a query is masked, in its raw form and in its encoded form', () => {
    const raw = 'q8Zr/Xk2+Lm9Pq3Rs/Tu4Vw5Xy6Za7Bc8De9Fg0Hi1Jk'
    const encoded = encodeURIComponent(raw)
    expect(encoded).toContain('%2F')
    expect(encoded).toContain('%2B')
    expect(maskPastedKeys(`https://api.exemple.fr/x?key=${raw}&p=1`).text).toBe(`https://api.exemple.fr/x?key=${MASKED}&p=1`)
    expect(maskPastedKeys(`https://api.exemple.fr/x?key=${encoded}&p=1`).text).toBe(`https://api.exemple.fr/x?key=${MASKED}&p=1`)
    expect(maskPastedKeys('remise de 50% sur la facture').masked).toBe(0)
  })

  it('a key holding a « = » inside, in a query: the value after the parameter\'s first « = » is read whole', () => {
    // C's case: each half on its own is shorter than a key.
    const key = 'AbCdEf1234567890AbCd=Ef1234567890abcdEFGH'
    expect(maskPastedKeys(`https://api.exemple.fr/v1?token=${key}&page=2`).text).toBe(`https://api.exemple.fr/v1?token=${MASKED}&page=2`)
    // A short known key (24 characters) with a « = » inside, in a query and in prose.
    const short = 'Ab3dEf6h=Ij9kLm2nOp5qRs8'
    expect(short).toHaveLength(24)
    expect(maskPastedKeys(`https://api.exemple.fr/v1?token=${short}&page=2`, [short]).text).toBe(`https://api.exemple.fr/v1?token=${MASKED}&page=2`)
    expect(maskPastedKeys(`la clé ${short} merci`, [short]).text).toBe(`la clé ${MASKED} merci`)
  })

  it('an unknown key standing as a parameter\'s name is masked, the « = » kept', () => {
    const key = 'Zq8Xk2Lm9Pq3Rs7Tu4Vw5Xy6Za7Bc8De9FgHh1J'
    expect(key).toHaveLength(39)
    expect(maskPastedKeys(`https://api.exemple.fr/v1?${key}=1`).text).toBe(`https://api.exemple.fr/v1?${MASKED}=1`)
    expect(maskPastedKeys(`https://api.exemple.fr/v1?page=2&${key}`).text).toBe(`https://api.exemple.fr/v1?page=2&${MASKED}`)
    expect(maskPastedKeys(`https://api.exemple.fr/v1?${key}=${key}`).text).toBe(`https://api.exemple.fr/v1?${MASKED}=${MASKED}`)
  })

  it('a short known key %-encoded with a blank or a line break inside a %xx is masked', () => {
    const short = 'Ab+cD/eF1234GhIjKl5678Mn'
    for (const form of ['Ab% 2BcD%2FeF1234GhIjKl5678Mn', 'Ab%2\nBcD%2FeF1234GhIjKl5678Mn', 'Ab%2BcD% 2 f eF1234GhIjKl5678Mn']) {
      expect(maskPastedKeys(`https://api.exemple.fr/v1?k=${form}`, [short]).text).toBe(`https://api.exemple.fr/v1?k=${MASKED}`)
    }
  })

  it('a known key holding an emoji does not throw: its raw form is sought', () => {
    const odd = 'cl\u00e9-\u{1F511}-Ab3dEf6hIj'
    expect(() => maskPastedKeys(`voici ${odd} fin`, [odd])).not.toThrow()
    expect(maskPastedKeys(`voici ${odd} fin`, [odd]).text).toBe(`voici ${MASKED} fin`)
  })

  it('a short known key (24 characters) %-encoded is masked, whatever the case of its %xx', () => {
    const short = 'Ab+cD/eF1234GhIjKl5678Mn'
    expect(short).toHaveLength(24)
    const encoded = encodeURIComponent(short)
    expect(encoded).toBe('Ab%2BcD%2FeF1234GhIjKl5678Mn')
    for (const form of [encoded, encoded.replace(/%2B/g, '%2b').replace(/%2F/g, '%2f'), 'Ab%2BcD/eF1234GhIjKl5678Mn']) {
      expect(maskPastedKeys(`https://api.exemple.fr/v1?key=${form}&p=1`, [short]).text).toBe(`https://api.exemple.fr/v1?key=${MASKED}&p=1`)
      expect(maskPastedKeys(`collée : ${form}`, [short]).text).toBe(`collée : ${MASKED}`)
    }
    // Unknown to the vault, 24 characters are too short to read as a key: said in the conception.
    expect(maskPastedKeys(`https://api.exemple.fr/v1?key=${encoded}`).masked).toBe(0)
  })

  it('a key cut whose tail has no digit is masked whole', () => {
    const head = 'Ab3dEf6hIj9kLm2nOp5q'
    const tail = 'RstUvwXyzAbcdEfgHijKlmNopQ'
    expect(maskPastedKeys(`clé :\n${head}\n${tail}\nmerci`).text).toBe(`clé :\n${MASKED}\nmerci`)
    expect(maskPastedKeys(`clé ${head} ${tail} fin`).text).toBe(`clé ${MASKED} fin`)
    // Prose with a year and long words is not joined into a key.
    expect(maskPastedKeys('Le budget 2026 Prévisionnel Consolidated Revenue Analysis').masked).toBe(0)
  })

  it('an unknown key holding « ! », « * », « ( » or « ~ » in a query is masked whole; « 50% » and a Google Docs link are left', () => {
    for (const char of ['!', '*', '(', '~']) {
      const key = `Zq8Xk2Lm9Pq3Rs7Tu4V${char}w5Xy6Za7Bc8De9FgHh1J`
      expect(key).toHaveLength(40)
      expect(maskPastedKeys(`https://api.exemple.fr/v1?token=${key}&page=2`).text).toBe(`https://api.exemple.fr/v1?token=${MASKED}&page=2`)
    }
    expect(maskPastedKeys('remise de 50% (hors taxes) sur la facture !').masked).toBe(0)
    const link = 'https://docs.google.com/document/d/1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c/edit'
    expect(maskPastedKeys(`le doc (${link}) à relire`).masked).toBe(0)
  })

  it('a writer\'s known keys are MAX_KNOWN_KEYS at most (one per file held, the catalog\'s or not): more are refused by the masking', () => {
    expect(MAX_KNOWN_KEYS).toBe(16)
    const many = Array.from({ length: MAX_KNOWN_KEYS + 1 }, (_, index) => `Ab3dEf6hIj9kLm2nOp5q${index}`)
    expect(() => maskPastedKeys('bonjour', many.slice(0, MAX_KNOWN_KEYS))).not.toThrow()
    expect(() => maskPastedKeys('bonjour', many)).toThrow(/at most/)
  })

  it('a known key %-encoded where encodeURIComponent leaves it raw (%21 !, %27 \', %28 (, %29 ), %2A *, %41 A) is masked', () => {
    // C's case: « ( » written %28 in a query.
    const key = 'Ab3(dEf6hIj9kLm2nOp5q'
    expect(maskPastedKeys('https://api.exemple.fr/v1?k=Ab3%28dEf6hIj9kLm2nOp5q&p=1', [key]).text).toBe(`https://api.exemple.fr/v1?k=${MASKED}&p=1`)
    for (const [char, escape] of [['!', '%21'], ['\'', '%27'], ['(', '%28'], [')', '%29'], ['*', '%2A'], ['*', '%2a']] as const) {
      const known = `Ab3${char}dEf6hIj9kLm2nOp5q`
      expect(encodeURIComponent(known)).toBe(known)
      expect(maskPastedKeys(`https://api.exemple.fr/v1?k=Ab3${escape}dEf6hIj9kLm2nOp5q`, [known]).text).toBe(`https://api.exemple.fr/v1?k=${MASKED}`)
      expect(maskPastedKeys(`collée : Ab3${escape}dEf6hIj9kLm2nOp5q fin`, [known]).text).toBe(`collée : ${MASKED} fin`)
    }
    // An unreserved character %-encoded all the same, by an encoder that escapes everything.
    expect(maskPastedKeys('?k=%41b3%28dEf6hIj9kLm2nOp5q', [key]).text).toBe(`?k=${MASKED}`)
  })

  it('masking is linear: a 64 Ki message of the costliest shapes, known keys of 512 characters included, is masked in less than 200 ms', () => {
    const fill = (unit: string, prefix = '') => (prefix + unit.repeat(Math.ceil(MAX_MASKED_LENGTH / unit.length))).slice(0, MAX_MASKED_LENGTH)
    const known = [QONTO_KEY, BREVO_KEY, 'Ab3(dEf6hIj9kLm2nOp5q', `${'a'.repeat(40)}b`]
    const shapes = [
      fill('ab1cd '), fill('abc1d\n', 'https://x.exemple.fr/?a='), fill('a1b2&', 'https://x.exemple.fr/?'), fill('https://a.fr/?k=Ab1 '),
      fill('Ab3dEf6hIj9kLm2nOp5q '), fill('Ab3%28dEf6 '), fill('a'), fill('%2'), fill(' \n'),
    ]
    for (const text of shapes) {
      expect(text).toHaveLength(MAX_MASKED_LENGTH)
      // C's case: a known key of 512 characters (the longest kept), one and five, on 64 KiB of « a ».
      const long = ['b', 'c', 'd', 'e', 'f'].map(last => `${'a'.repeat(MAX_KEY_LENGTH - 1)}${last}`)
      for (const keys of [[], known, long.slice(0, 1), long]) {
        // The best of five: the cost of the masking, not the scheduler's of a loaded machine.
        const spent = Math.min(...[0, 1, 2, 3, 4].map(() => {
          const start = performance.now()
          maskPastedKeys(text, keys)
          return performance.now() - start
        }))
        expect(spent).toBeLessThan(200)
      }
    }
    expect(() => maskPastedKeys(`${'a'.repeat(MAX_MASKED_LENGTH)}b`)).toThrow(MessageTooLong)
    const key = `${'a'.repeat(MAX_KEY_LENGTH - 1)}b`
    expect(maskPastedKeys(`${'a'.repeat(1000)}${key} fin`, [key]).text).toBe(`${'a'.repeat(1000)}${MASKED} fin`)
    expect(maskPastedKeys(`x ${encodeURIComponent(key).replace(/a/g, '%61')} y`, [key]).text).toBe(`x ${MASKED} y`)
  }, 60_000)

  it('a link is left whole: a Google Docs identifier is not a key; a known key in a link is still masked', () => {
    const link = 'https://docs.google.com/document/d/1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c/edit'
    expect(maskPastedKeys(`le doc : ${link} à relire`)).toEqual({ text: `le doc : ${link} à relire`, masked: 0 })
    expect(maskPastedKeys(`https://api.exemple.fr/?k=${QONTO_KEY}`, [QONTO_KEY]).text).toBe(`https://api.exemple.fr/?k=${MASKED}`)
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
  let warned: string[] = []
  const grants = [
    { subject: owner, role: 'owner' }, { subject: admin, role: 'admin' }, { subject: lea, role: 'operator' }, { subject: max, role: 'viewer' },
  ] as const

  let vaultDir: string
  beforeEach(async () => {
    service = new WorkbenchService({ store: new MemoryStore() })
    keys = [sealed()]
    warned = []
    vaultDir = mkdtempSync(join(tmpdir(), 'mndt-vault-'))
    vault = new ConnectionVault(vaultDir, () => keys)
    running = undefined
    const turns = { current: () => running, launch: () => undefined, stop: () => undefined } as unknown as TurnScheduler
    const api = createMndtApi({
      service, turns, connections: { vault }, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: {
        tokens: { owner: { user: owner }, admin: { user: admin }, lea: { user: lea }, max: { user: max }, stranger: { user: stranger } },
      },
      grants: { grants: async () => ({ ok: true, grants }) },
      warn: (line: string) => { warned.push(line) },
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
    expect((await call('POST', '/me/connections/qonto/key', 'lea', { key: 'Ab3dEf6' })).body).toMatchObject({ code: 'key-rejected' })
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
    // A Lecteur is refused before the route (#235, contrat-roles §0); the turn's actor rule is the next line's.
    expect((await propose('max', 'qonto')).body).toMatchObject({ code: 'read-only' })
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

  it('masking fails closed: a writer whose keys cannot be opened is refused (503), the text neither kept nor echoed', async () => {
    await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    const before = (await service.messages(channel.id)).length
    keys = []
    const closed = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: `tiens ${QONTO_KEY.slice(0, 20)}` })
    expect([closed.status, closed.body.code]).toEqual([503, 'vault-unavailable'])
    expect(JSON.stringify(closed.body)).not.toContain(QONTO_KEY.slice(0, 20))
    // A damaged file of hers: the same.
    keys = [sealed()]
    const damaged = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: 'bonjour' })
    expect([damaged.status, damaged.body.code]).toEqual([503, 'vault-unavailable'])
    expect((await service.messages(channel.id)).length).toBe(before)
    // A writer without any connection writes, the vault closed or not.
    keys = []
    expect((await call('POST', `/channels/${channel.id}/messages`, 'admin', { text: 'bonjour' })).status).toBe(201)
  })

  it('a damaged file of a connector out of the catalog is removed by its member: their messages go through again (C on #209)', async () => {
    await vault.put(lea, 'oldtool', QONTO_KEY)
    const folder = readdirSync(vaultDir).map(name => join(vaultDir, name)).find(path => existsSync(join(path, 'oldtool.json'))) ?? ''
    writeFileSync(join(folder, 'oldtool.json'), '{"damaged": true')
    const refused = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: 'bonjour' })
    expect([refused.status, refused.body.code]).toEqual([503, 'vault-unavailable'])
    // Out of the catalog: never connected anew, but its own file is removed, without a key.
    expect((await call('POST', '/me/connections/oldtool/key', 'lea', { key: QONTO_KEY })).body).toMatchObject({ code: 'not-in-catalog' })
    expect((await call('DELETE', '/me/connections/oldtool', 'max')).body).toMatchObject({ code: 'not-in-catalog' })
    expect((await call('DELETE', '/me/connections/oldtool', 'lea')).status).toBe(204)
    expect(existsSync(join(folder, 'oldtool.json'))).toBe(false)
    expect((await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: 'bonjour' })).status).toBe(201)
    // A name the member holds no file of stays refused, never a path built from it; a malformed escape too (404).
    expect((await call('DELETE', '/me/connections/..%2Fetc', 'lea')).body).toMatchObject({ code: 'not-in-catalog' })
    const malformed = await call('DELETE', '/me/connections/%E0', 'lea')
    expect([malformed.status, malformed.body.code]).toEqual([404, 'not-in-catalog'])
    expect((await call('POST', '/me/connections/%E0/key', 'lea', { key: QONTO_KEY })).status).toBe(404)
    // Her files cannot be listed: said as such, never « not in the catalog ».
    const listing = vi.spyOn(vault, 'connectionsOf').mockRejectedValueOnce(Object.assign(new Error('io'), { code: 'EIO' }))
    expect((await call('DELETE', '/me/connections/oldtool', 'lea')).body).toMatchObject({ code: 'connections-unreadable' })
    listing.mockRestore()
  })

  it('a message longer than the masking reads is refused whole (413), neither kept nor echoed', async () => {
    const before = (await service.messages(channel.id)).length
    const long = `${QONTO_KEY} ${'x'.repeat(MAX_MASKED_LENGTH)}`
    const refused = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: long })
    expect([refused.status, refused.body.code]).toEqual([413, 'message-too-long'])
    expect(JSON.stringify(refused.body)).not.toContain(QONTO_KEY.slice(0, 12))
    expect((await service.messages(channel.id)).length).toBe(before)
    expect((await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: 'x'.repeat(MAX_MASKED_LENGTH) })).status).toBe(201)
  })

  it('a damaged connection is said on the person\'s row and on the grid, never as missing', async () => {
    await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    keys = [sealed()]
    expect((await rows('lea'))[0]).toMatchObject({ connector: 'qonto', state: 'damaged', can: { connect: true, disconnect: true } })
    const grid = (await call('GET', '/connections', 'admin')).body.connections as { member: string; connector: string; connected: boolean; damaged?: boolean }[]
    expect(grid.find(cell => cell.member === lea && cell.connector === 'qonto')).toEqual({ member: lea, connector: 'qonto', connected: false, damaged: true })
    expect((await call('DELETE', '/me/connections/qonto', 'lea')).status).toBe(204)
    expect((await rows('lea'))[0]).toMatchObject({ state: 'missing' })
  })

  it('the card is refused to a turn\'s actor without a role in the space', async () => {
    // One who was let into the channel, then lost their role (grants.json says nothing of them).
    await service.updateChannel(channel.id, { addMembers: [stranger] }, owner)
    const asked = await service.postMessage(channel.id, stranger, '@compta mon solde ?')
    running = { turnId: 'run_1', channelId: channel.id, messageId: asked.id, agent: running?.agent ?? { id: 'a', handle: 'compta' } }
    expect((await propose('stranger', 'qonto')).body).toMatchObject({ code: 'not-allowed' })
  })

  it('a DELETE that cannot remove the file is said to the operator and journalled (removal-failed), never a silent 204', async () => {
    // Lea's connection path is a folder: the file cannot be removed.
    const path = join(vaultDir, createHash('sha256').update(lea).digest('hex').slice(0, 32), 'qonto.json')
    mkdirSync(join(path, 'x'), { recursive: true })
    const answer = await call('DELETE', '/me/connections/qonto', 'lea')
    expect(answer.status).toBe(500)
    expect(answer.body.code).toBeUndefined()
    expect(warned.join('\n')).toMatch(/a connection could not be removed/)
    expect(JSON.stringify((await call('GET', '/events', 'lea')).body)).toContain('connection.removal-failed')
  })

  it('a member\'s unreadable folder marks that member on the grid; the grid still answers', async () => {
    await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    // Max, a Lecteur, adds none now (C, 25/12): one kept from before, in his folder.
    await vault.put(max, 'brevo', keyShape(BREVO_KEY) as string)
    // Max's folder becomes a file: reading it fails.
    const maxFolder = join(vaultDir, createHash('sha256').update(max).digest('hex').slice(0, 32))
    rmSync(maxFolder, { recursive: true })
    writeFileSync(maxFolder, 'pas un dossier')
    const grid = await call('GET', '/connections', 'admin')
    expect(grid.status).toBe(200)
    const cells = grid.body.connections as { member: string; connector: string; connected: boolean; damaged?: boolean }[]
    expect(cells.find(cell => cell.member === lea && cell.connector === 'qonto')).toMatchObject({ connected: true })
    expect(cells.filter(cell => cell.member === max).every(cell => cell.damaged === true && !cell.connected)).toBe(true)
    expect(warned.join('\n')).toMatch(/a member's connections cannot be read \(ENOTDIR\)/)
  })

  it('a connection sealed under a key version not read (locked): its writer\'s messages are refused (503), and so is a new key until it is read', async () => {
    const v1: VaultKey = { key: randomBytes(32), version: '1' }
    keys = [v1]
    await call('POST', '/me/connections/qonto/key', 'lea', { key: QONTO_KEY })
    // A rotation whose earlier version is no longer read.
    keys = [{ key: randomBytes(32), version: '2' }]
    expect((await rows('lea'))[0]).toMatchObject({ connector: 'qonto', state: 'connected', usable: false, can: { connect: false, disconnect: false } })
    const before = (await service.messages(channel.id)).length
    const refused = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: 'bonjour' })
    expect([refused.status, refused.body.code]).toEqual([503, 'vault-unavailable'])
    expect((await service.messages(channel.id)).length).toBe(before)
    expect(warned.join('\n')).toMatch(/a message refused before it was kept: its writer's keys cannot be opened \(vault key or its version not read\)/)
    expect((await call('POST', '/me/connections/qonto/key', 'lea', { key: BREVO_KEY })).body).toMatchObject({ code: 'vault-unavailable' })
    // Read again: it opens, and she writes.
    keys = [{ key: randomBytes(32), version: '2' }, v1]
    expect((await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: 'bonjour' })).status).toBe(201)
  })

  it('keyShape: trimmed, printable, 8 to 512 characters', () => {
    expect(keyShape(`  ${QONTO_KEY}\n`)).toBe(QONTO_KEY)
    expect(keyShape('x'.repeat(513))).toBeUndefined()
    // Shorter than 8 characters: refused (key-rejected), so every key kept is one the masking seeks.
    expect(keyShape('Ab3dEf6')).toBeUndefined()
    expect(keyShape('Ab3dEf6h')).toBe('Ab3dEf6h')
    expect(keyShape(42)).toBeUndefined()
  })
})

describe('a member who leaves', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('their connections go with them; a removal that fails is said to the operator and journalled (removal-failed)', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ allowed: true, reason: 'ok' }), { status: 200 }))
    const service = new WorkbenchService({ store: new MemoryStore() })
    const keys = [sealed()]
    const dir = mkdtempSync(join(tmpdir(), 'mndt-vault-'))
    let failing = false
    class Failing extends ConnectionVault {
      override async removeMember(member: string): Promise<number> {
        if (failing) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        return super.removeMember(member)
      }
    }
    const vault = new Failing(dir, () => keys)
    await vault.put(lea, 'qonto', QONTO_KEY)
    await vault.put(max, 'qonto', QONTO_KEY)
    const warned: string[] = []
    const api = createMndtApi({
      service,
      connections: { vault },
      runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: { tokens: { owner: { user: owner }, lea: { user: lea }, max: { user: max } } },
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: lea, role: 'operator' }, { subject: max, role: 'operator' }] }) },
      authority: { baseUrl: 'http://authority.test', token: 'deployment-token' },
      warn: (line: string) => { warned.push(line) },
    })
    const revoke = (subject: string) => api({ method: 'POST', path: '/members/revoke', authorization: 'Bearer owner', body: JSON.stringify({ subject }) })
    expect((await revoke(lea)).status).toBe(200)
    expect((await vault.connectionsOf(lea)).size).toBe(0)
    failing = true
    expect((await revoke(max)).status).toBe(200)
    expect(warned.join('\n')).toMatch(/the connections of a member who left could not be removed \(EACCES\)/)
    const events = JSON.stringify((await service.snapshot()).events)
    expect(events).toContain('connection.removed-with-member')
    expect(events).toContain('connection.removal-failed')
  })
})
