/** « Mes PC » as served (contract §9), its settings, and what is delivered with it: off unless asked for. */
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import type { MndtApiResponse } from '../src/api.ts'
import { newKeyPair, privateKeyPem } from '../src/pc/protocol.ts'
import type { PcLink } from '../src/pc/routes.ts'
import { startPcLink } from '../src/pc/setup.ts'
import type { TurnScheduler } from '../src/turns.ts'
import { askPairing, connectRaw, linkRaw, startRelay, startSpace } from './support/pcBench.ts'
import type { Relay, Space } from './support/pcBench.ts'

const adm = 'adm@exemple.fr'
const lea = 'lea@exemple.fr'
const max = 'max@exemple.fr'
const ops = 'ops@exemple.fr'

type Call = (who: string, method: string, path: string, body?: unknown, query?: Record<string, string>) => Promise<MndtApiResponse>

function api(pc?: PcLink): { call: Call; service: WorkbenchService } {
  const service = new WorkbenchService({ store: new MemoryStore() })
  const handle = createMndtApi({
    service,
    runner: { cancel: () => false } as unknown as TurnScheduler,
    identity: { tokens: { adm: { user: adm }, lea: { user: lea }, max: { user: max }, ops: { user: ops } } },
    grants: { grants: () => Promise.resolve({ ok: true, grants: [
      { subject: adm, role: 'owner' }, { subject: lea, role: 'admin' }, { subject: max, role: 'viewer' }, { subject: ops, role: 'operator' },
    ] }) } as never,
    ...(pc === undefined ? {} : { pc }),
  } as never)
  return {
    service,
    call: (who, method, path, body, query) => handle({
      method, path, authorization: `Bearer ${who.split('@')[0] ?? ''}`, body: body === undefined ? undefined : JSON.stringify(body), ...(query === undefined ? {} : { query }),
    } as never),
  }
}

describe('« Mes PC » off', () => {
  it('shows nothing, and refuses every gesture', async () => {
    const { call } = api()
    expect(await call(lea, 'GET', '/me/pcs')).toEqual({ status: 200, body: { enabled: false, files: false, pcs: [], max: 5 } })
    for (const [method, path] of [['POST', '/me/pcs/pairings/claim'], ['GET', '/me/pcs/journal'], ['DELETE', '/me/pcs/x'], ['POST', '/me/pcs/x/ping']] as const) {
      expect(await call(lea, method, path, {})).toMatchObject({ status: 503, body: { code: 'pc-disabled' } })
    }
  })

  it('a message that asks for a PC is refused whole, before anything is kept', async () => {
    const { call, service } = api()
    const channel = await service.createChannel({ name: 'test' }, adm)
    const answer = await call(adm, 'POST', `/channels/${channel.id}/messages`, { text: 'bonjour', pc: { id: 'x' } })
    expect(answer).toMatchObject({ status: 503, body: { code: 'pc-disabled' } })
    expect((await service.snapshot()).messages ?? []).toEqual([])
  })
})

describe('« Mes PC »', () => {
  let relay: Relay
  let space: Space
  let call: Call
  beforeEach(async () => {
    relay = await startRelay()
    space = await startSpace(relay, [adm, lea, max])
    ;({ call } = api({ hub: space.hub }))
  })
  afterEach(async () => { space.stop(); await relay.stop() })

  it('claims, confirms, lists, renames, pings and cuts', async () => {
    const { offer } = await askPairing(relay, space, 'Portable')
    await new Promise((resolve) => { setTimeout(resolve, 60) })
    const claimed = await call(lea, 'POST', '/me/pcs/pairings/claim', { code: offer.code })
    expect(claimed).toMatchObject({ status: 200, body: { pairing: { name: 'Portable', state: 'claimed', digits: expect.stringMatching(/^\d{6}$/) as string } } })
    const { id } = (claimed.body as { pairing: { id: string } }).pairing
    expect(await call(lea, 'POST', `/me/pcs/pairings/${id}/confirm`, { name: '' })).toMatchObject({ status: 400, body: { code: 'pc-name-invalid' } })
    expect(await call(lea, 'POST', `/me/pcs/pairings/${id}/confirm`, { name: 'Bureau' })).toMatchObject({ body: { pairing: { state: 'waiting-pc' } } })
    expect(await call(max, 'GET', `/me/pcs/pairings/${id}`)).toMatchObject({ status: 400 })
    expect(await call(lea, 'POST', `/me/pcs/pairings/${id}/cancel`)).toMatchObject({ status: 200 })
    expect(await call(lea, 'GET', `/me/pcs/pairings/${id}`)).toMatchObject({ body: { pairing: { state: 'refused' } } })

    const identity = await linkRaw(relay, space, lea, 'Bureau')
    const session = await connectRaw(relay, space, identity)
    const pcs = `/me/pcs/${identity.deviceId}`
    expect(await call(lea, 'GET', '/me/pcs')).toMatchObject({ body: { enabled: true, files: false, max: 5, pcs: [{ name: 'Bureau', state: 'online' }] } })
    expect(await call(lea, 'POST', `${pcs}/rename`, { name: 'Maison' })).toMatchObject({ status: 200, body: { pc: { name: 'Maison' } } })
    const ping = call(lea, 'POST', `${pcs}/ping`)
    const request = await session.pc.next(space.keys.publicKey)
    session.say({ type: 'result', requestId: request.requestId, ok: true }, 1)
    expect(await ping).toMatchObject({ status: 200, body: { ok: true } })
    expect(await call(lea, 'GET', '/me/pcs/journal', undefined, { limit: '1' })).toMatchObject({ body: { entries: [{ event: 'ping', pcName: 'Maison' }] } })
    expect(await call(lea, 'GET', '/me/pcs/journal', undefined, { limit: 'x' })).toMatchObject({ status: 400 })

    // Another member, an administrator included, sees and does nothing of it.
    for (const who of [max, adm]) {
      expect(await call(who, 'GET', '/me/pcs')).toMatchObject({ body: { pcs: [] } })
      expect(await call(who, 'POST', `${pcs}/ping`)).toMatchObject({ status: 404 })
      expect(await call(who, 'POST', `${pcs}/rename`, { name: 'x' })).toMatchObject({ status: 404 })
      expect(await call(who, 'GET', '/me/pcs/journal')).toMatchObject({ body: { entries: [] } })
      await call(who, 'DELETE', pcs)
    }
    expect(space.hub.list(lea)).toHaveLength(1)
    expect(await call(lea, 'DELETE', pcs)).toMatchObject({ status: 200 })
    expect(await call(lea, 'POST', `${pcs}/ping`)).toMatchObject({ status: 404 })
    // A message naming a PC is refused while no folder may be read.
    expect(await call(lea, 'POST', '/channels/x/messages', { text: 'x', pc: {} })).not.toMatchObject({ status: 200 })
  })

  it('the right to manage roles counts and cuts; an operator and a viewer do not', async () => {
    await linkRaw(relay, space, lea)
    for (const [method, path, body] of [['GET', '/pcs/summary'], ['POST', '/pcs/revoke', { member: lea }], ['POST', '/pcs/reset', { confirm: true }]] as const) {
      for (const who of [ops, max]) expect((await call(who, method, path, body)).status).toBe(403)
    }
    expect((await call(lea, 'GET', '/pcs/summary')).status).toBe(200)
    expect(await call(adm, 'GET', '/pcs/summary')).toMatchObject({ body: { members: [{ member: lea, pcs: 1 }] } })
    expect(JSON.stringify(await call(adm, 'GET', '/pcs/summary'))).not.toContain('PC de test')
    expect(await call(adm, 'POST', '/pcs/reset', { confirm: true })).toMatchObject({ status: 409 })
    expect(await call(adm, 'POST', '/pcs/revoke', { member: 'LEA@exemple.fr' })).toMatchObject({ body: { ok: true, revoked: 1 } })
    expect(space.hub.list(lea)).toEqual([])
  })

  it('a registry brought back from an older copy closes everything until it is reset', async () => {
    const identity = await linkRaw(relay, space, lea)
    const old = readFileSync(join(space.dir, 'pcs.json'), 'utf8')
    await space.hub.unlink(lea, identity.deviceId)
    space.stop()
    writeFileSync(join(space.dir, 'pcs.json'), old)
    const back = await startSpace(relay, [adm, lea], { dir: space.dir, state: space.state, keys: space.keys })
    try {
      const { call: served } = api({ hub: back.hub })
      expect(await served(lea, 'GET', '/me/pcs')).toMatchObject({ status: 503, body: { code: 'pc-registry-stale' } })
      expect(await served(adm, 'POST', '/pcs/reset', {})).toMatchObject({ status: 400 })
      expect(await served(adm, 'POST', '/pcs/reset', { confirm: true })).toMatchObject({ status: 200 })
      expect(await served(lea, 'GET', '/me/pcs')).toMatchObject({ status: 200, body: { pcs: [] } })
    } finally {
      back.stop()
    }
  })
})

describe('the settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mndt-pc-setup-'))
  const token = join(dir, 'token')
  const key = join(dir, 'key')
  writeFileSync(token, 'x'.repeat(48))
  writeFileSync(key, privateKeyPem(newKeyPair().privateKey))
  const whole = { MNDT_PC_LINK: '1', MNDT_PC_DIR: join(dir, 'pcs'), MNDT_PC_RELAY_URL: 'ws://127.0.0.1:9/host', MNDT_PC_RELAY_TOKEN_FILE: token, MNDT_PC_SIGNING_KEY_FILE: key }
  const start = async (
    env: Record<string, string>, read = () => Promise.resolve(0),
  ): Promise<{ started: Awaited<ReturnType<typeof startPcLink>>; lines: string[] }> => {
    const lines: string[] = []
    const started = await startPcLink({
      env, witness: { read, write: () => Promise.resolve() }, roleOf: () => Promise.resolve('held'), warn: (line) => { lines.push(line) },
    })
    started?.stop()
    return { started, lines }
  }

  it('off unless MNDT_PC_LINK is 1, without a word', async () => {
    for (const env of [{}, { ...whole, MNDT_PC_LINK: '0' }, { ...whole, MNDT_PC_LINK: 'true' }]) expect(await start(env)).toEqual({ started: undefined, lines: [] })
  })

  it('one missing piece keeps it closed, and says which', async () => {
    expect((await start(whole)).started?.link.hub).toBeDefined()
    for (const [name, bad] of [['MNDT_PC_DIR', 'relative'], ['MNDT_PC_RELAY_URL', 'http://x'], ['MNDT_PC_RELAY_TOKEN_FILE', '/nowhere'], ['MNDT_PC_SIGNING_KEY_FILE', token]] as const) {
      const { started, lines } = await start({ ...whole, [name]: bad })
      expect(started?.link).toEqual({})
      expect(lines.join('\n')).toContain(name)
      expect(await api(started?.link).call(lea, 'GET', '/me/pcs')).toMatchObject({ status: 503, body: { code: 'pc-unavailable' } })
    }
    expect((await start(whole, () => Promise.reject(new Error('x')))).started?.link).toEqual({})
  })

  it('the days before a cut are a number from 2 to 365', async () => {
    for (const bad of ['0', '1', '366', '2.5', 'x']) {
      const { started, lines } = await start({ ...whole, MNDT_PC_REVOKE_AFTER_DAYS: bad })
      expect(started?.link).toEqual({})
      expect(lines.join('\n')).toContain('MNDT_PC_REVOKE_AFTER_DAYS')
    }
    expect((await start({ ...whole, MNDT_PC_REVOKE_AFTER_DAYS: '30' })).started?.link.hub).toBeDefined()
  })

  it('the relay is built from a fixed image', () => {
    const lines = readFileSync(new URL('../deploy/pc-relay/Dockerfile', import.meta.url), 'utf8').split('\n').filter(line => line.startsWith('FROM '))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/@sha256:[0-9a-f]{64}$/)
  })

  it('nothing deployed turns it on, and the state’s copy never carries the registry', () => {
    const deploy = fileURLToPath(new URL('../deploy/', import.meta.url))
    const read = (path: string): string => readFileSync(join(deploy, path), 'utf8')
    for (const file of readdirSync(deploy).filter(name => /\.(sh|py|mjs)$/.test(name))) {
      expect(read(file), file).not.toMatch(/docker-compose\.pc-link|MNDT_PC_LINK/)
    }
    expect(read('tenant/docker-compose.yml.template')).not.toMatch(/MNDT_PC_|pc-link/)
    const extra = read('tenant/docker-compose.pc-link.yml.template')
    expect(extra).toContain('Path(`/pc-link`)')
    expect(extra).not.toContain('PathPrefix')
    expect(extra).toContain('__PC_DIR__:/pc-link')
    expect(extra).not.toMatch(/__DATA__/)
  })
})
