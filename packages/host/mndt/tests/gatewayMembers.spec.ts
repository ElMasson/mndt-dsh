/**
 * The gateway's side of a role change (deploy/gateway/server.mjs): a request from
 * the page itself, as JSON, small, from a proven person, relayed to the members
 * service signed, then told to the API. Anything else never reaches the service.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMembersService } from '../src/members/service.ts'
import { freePort } from './support/freePort.ts'
import { proxyFetch, proxyKeyFile } from './support/proxySigned.ts'

const owner = 'duke@datanalysis.re'
const viewer = 'viewer@datanalysis.re'
const ORIGIN = 'https://equipe.datanalysis.re'
const KEY = 'members-key-for-tests-0123456789abcdef'
const cleanup: (() => void)[] = []
afterEach(() => { for (const stop of cleanup.splice(0)) stop() })
const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms) })

/** @returns a server listening on a free port, closed after the test. */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  cleanup.push(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** The members service over HTTP, on a fresh space; counts what reaches it. */
async function membersService(): Promise<{ url: string; grantsFile: string; listFile: string; reached: () => number }> {
  const dir = mkdtempSync(join(tmpdir(), 'members-gw-'))
  const grantsFile = join(dir, 'grants.json')
  const listFile = join(dir, 'authenticated_emails')
  writeFileSync(grantsFile, JSON.stringify({ grants: [{ subject: owner, role: 'owner' }, { subject: viewer, role: 'viewer' }] }))
  const service = createMembersService({ grantsFile, listFile, emailDomains: ['datanalysis.re'], owner, key: KEY, warn: () => undefined })
  cleanup.push(() => { service.close() })
  await service.reconcile()
  let reached = 0
  const url = await listen(createServer((req, res) => {
    reached += 1
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const headers: Record<string, string | undefined> = {}
      for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value[0] : value
      void service.handle({ method: req.method ?? '', path: req.url ?? '', headers, body: Buffer.concat(chunks) }).then((answer) => {
        res.writeHead(answer.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      })
    })
  }))
  return { url, grantsFile, listFile, reached: () => reached }
}

/** An API that records what the gateway tells it. */
async function apiRecorder(): Promise<{ url: string; seen: { path: string; headers: IncomingHttpHeaders; body: string }[] }> {
  const seen: { path: string; headers: IncomingHttpHeaders; body: string }[] = []
  const url = await listen(createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"recorded":true}')
    })
  }))
  return { url, seen }
}

async function gateway(api: string, members: string, extra: Record<string, string> = {}): Promise<string> {
  const port = await freePort()
  const dir = mkdtempSync(join(tmpdir(), 'gateway-members-'))
  writeFileSync(join(dir, 'members_key'), `${KEY}\n`)
  writeFileSync(join(dir, 'gateway_secret'), 'secret-for-tests\n')
  const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'deploy', 'gateway', 'server.mjs')], {
    env: {
      ...process.env, PORT: String(port), API: api, WORKBENCH: api, TOKEN_FILE: '/nonexistent', PROXY_SIGNATURE_KEY_FILE: proxyKeyFile(), OWNER: owner,
      GATEWAY_SECRET_FILE: join(dir, 'gateway_secret'), MEMBERS_URL: members, MEMBERS_KEY_FILE: join(dir, 'members_key'), PUBLIC_ORIGIN: ORIGIN, ...extra,
    },
    stdio: 'ignore',
  })
  cleanup.push(() => { child.kill() })
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) return `http://127.0.0.1:${port}`
    await sleep(50)
  }
  throw new Error('the gateway did not start')
}

const change = (base: string, path: string, body: string, headers: Record<string, string> = {}) =>
  proxyFetch(base, `/mndt-api/members/${path}`, { method: 'POST', body, headers: { 'x-forwarded-email': owner, origin: ORIGIN, 'sec-fetch-site': 'same-origin', ...headers } })

describe('the gateway relays a role change to the members service', () => {
  it('relays one from the page, signed, then tells the API who did what', async () => {
    const members = await membersService()
    const api = await apiRecorder()
    const base = await gateway(api.url, members.url)
    const answer = await change(base, 'grant', JSON.stringify({ subject: 'new@datanalysis.re', role: 'operator', name: 'Nouvelle' }))
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ member: { subject: 'new@datanalysis.re', role: 'operator', name: 'Nouvelle' }, before: null, signIn: 'ready', recorded: true })
    expect(readFileSync(members.listFile, 'utf8')).toContain('new@datanalysis.re')
    expect(api.seen.map(seen => seen.path)).toEqual(['/members/applied'])
    expect(api.seen[0]?.headers['x-forwarded-email']).toBe(owner)
    expect(api.seen[0]?.headers['x-mndt-gateway']).toBe('secret-for-tests')
    expect(JSON.parse(api.seen[0]?.body ?? '{}')).toEqual({ subject: 'new@datanalysis.re', before: null, after: 'operator' })
    const removed = await change(base, 'revoke', JSON.stringify({ subject: 'new@datanalysis.re' }))
    expect(await removed.json()).toEqual({ member: { subject: 'new@datanalysis.re', role: null }, before: 'operator', sessions: 'closing', recorded: true })
  })

  it('refuses a change from another origin, without an origin, or a cross-site fetch: the service never sees it', async () => {
    const members = await membersService()
    const api = await apiRecorder()
    const base = await gateway(api.url, members.url)
    const body = JSON.stringify({ subject: 'new@datanalysis.re', role: 'owner' })
    for (const headers of [{ origin: 'https://evil.example' }, { origin: '' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }]) {
      const answer = await change(base, 'grant', body, headers)
      expect(answer.status, JSON.stringify(headers)).toBe(403)
      expect(await answer.json()).toMatchObject({ code: 'cross-origin' })
    }
    expect(members.reached()).toBe(0)
  })

  it('refuses a change that is not JSON, or too large, and one without a proven person', async () => {
    const members = await membersService()
    const api = await apiRecorder()
    const base = await gateway(api.url, members.url)
    const form = await change(base, 'grant', 'subject=new%40datanalysis.re&role=owner', { 'content-type': 'application/x-www-form-urlencoded' })
    expect([form.status, (await form.json() as { code: string }).code]).toEqual([415, 'not-json'])
    const plain = await change(base, 'grant', '{"subject":"new@datanalysis.re","role":"owner"}', { 'content-type': 'text/plain' })
    expect(plain.status).toBe(415)
    const large = await change(base, 'grant', JSON.stringify({ subject: 'new@datanalysis.re', role: 'viewer', name: 'x'.repeat(5000) }))
    expect([large.status, (await large.json() as { code: string }).code]).toEqual([413, 'too-large'])
    const nobody = await change(base, 'grant', JSON.stringify({ subject: 'new@datanalysis.re', role: 'viewer' }), { 'x-forwarded-email': '' })
    expect(nobody.status).toBe(401)
    expect(members.reached()).toBe(0)
  })

  it('never lets a browser say a change was applied', async () => {
    const members = await membersService()
    const api = await apiRecorder()
    const base = await gateway(api.url, members.url)
    const answer = await change(base, 'applied', JSON.stringify({ subject: viewer, before: 'viewer', after: null }))
    expect(answer.status).toBe(404)
    expect(api.seen).toHaveLength(0)
  })

  it('says the service is unreachable, and the API is never told', async () => {
    const api = await apiRecorder()
    const base = await gateway(api.url, `http://127.0.0.1:${await freePort()}`)
    const answer = await change(base, 'revoke', JSON.stringify({ subject: viewer }))
    expect([answer.status, (await answer.json() as { code: string }).code]).toEqual([502, 'members-unreachable'])
    expect(api.seen).toHaveLength(0)
  })

  it('without a members service, relays to the API as before', async () => {
    const api = await apiRecorder()
    const base = await gateway(api.url, '', { MEMBERS_URL: '' })
    await change(base, 'grant', JSON.stringify({ subject: 'new@datanalysis.re', role: 'viewer' }))
    expect(api.seen.map(seen => seen.path)).toEqual(['/members/grant'])
  })
})
