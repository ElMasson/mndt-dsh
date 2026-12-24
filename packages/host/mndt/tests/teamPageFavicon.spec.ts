/**
 * The mndt icon on the page the members open (coordination, 23/12): the team page is served at « / »
 * by the API through the gateway, its files under /team-assets/. Proven on the page really built,
 * really served, for a member who is not the owner: each icon it declares is fetched and is a PNG.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { startMndtApi } from '../src/api.ts'
import { proxyFetch, proxyKeyFile } from './support/proxySigned.ts'
import { freePort } from './support/freePort.ts'

const owner = 'duke@datanalysis.re'
const member = 'smarion@datanalysis.re'
const stops: (() => void)[] = []
let out = ''
let base = ''
const sleep = (ms: number) => new Promise((done) => { setTimeout(done, ms) })

beforeAll(async () => {
  // The page as the image ships it, built apart from lib/.
  out = await mkdtemp(join(tmpdir(), 'mndt-team-favicon-'))
  const config = resolve(import.meta.dirname, '..', '..', '..', 'client', 'ui-mndt', 'standalone', 'vite.config.ts')
  await build({ configFile: config, logLevel: 'silent', build: { outDir: out, emptyOutDir: true } })
  process.env.DSH_MNDT_TEAM_DIR = out
  const api = startMndtApi({
    port: 0,
    service: new WorkbenchService({ store: new MemoryStore() }),
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: {},
    grants: { grants: async () => ({ ok: true, grants: [] }) },
  })
  await new Promise<void>((done) => { api.once('listening', () => { done() }) })
  stops.push(() => { api.closeAllConnections(); api.close() })
  const port = await freePort()
  const child: ChildProcess = spawn(process.execPath, [join(import.meta.dirname, '..', 'deploy', 'gateway', 'server.mjs')], {
    env: {
      ...process.env, PORT: String(port), API: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, WORKBENCH: 'http://127.0.0.1:9',
      TOKEN_FILE: '/nonexistent', PROXY_SIGNATURE_KEY_FILE: proxyKeyFile(), OWNER: owner,
    },
    stdio: 'ignore',
  })
  stops.push(() => { child.kill() })
  for (let attempt = 0; attempt < 100 && base === ''; attempt += 1) {
    if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) base = `http://127.0.0.1:${port}`
    else await sleep(50)
  }
}, 180_000)

afterAll(async () => {
  for (const stop of stops.splice(0)) stop()
  delete process.env.DSH_MNDT_TEAM_DIR
  if (out !== '') await rm(out, { recursive: true, force: true })
})

/** @param html - the page. @returns its icon links: rel, sizes, href. */
const iconsOf = (html: string): { rel: string; sizes: string; href: string }[] =>
  [...html.matchAll(/<link\b[^>]*>/gu)].map(([tag]) => ({
    rel: /\brel="([^"]*)"/u.exec(tag)?.[1] ?? '',
    sizes: /\bsizes="([^"]*)"/u.exec(tag)?.[1] ?? '',
    href: /\bhref="([^"]*)"/u.exec(tag)?.[1] ?? '',
  })).filter(link => link.rel === 'icon' || link.rel === 'apple-touch-icon')

describe('the mndt icon on the team page, through the gateway, for a member', () => {
  it('the page at « / » is named « mndt » and declares 16, 32, 48 and 180 px, all under /team-assets/', async () => {
    expect(base).not.toBe('')
    const page = await proxyFetch(base, '/', { headers: { 'x-forwarded-email': member } })
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(/<title>([^<]*)<\/title>/u.exec(html)?.[1]).toBe('mndt')
    const icons = iconsOf(html)
    expect(icons.map(icon => `${icon.rel} ${icon.sizes}`).sort()).toEqual(['apple-touch-icon 180x180', 'icon 16x16', 'icon 32x32', 'icon 48x48'])
    for (const icon of icons) expect(icon.href, icon.rel).toMatch(/^\/team-assets\/[\w.-]+\.png$/u)
  })

  it('each icon it declares comes back: 200, image/png, a real PNG', async () => {
    const html = await (await proxyFetch(base, '/', { headers: { 'x-forwarded-email': member } })).text()
    const icons = iconsOf(html)
    expect(icons.length).toBeGreaterThan(0)
    for (const icon of icons) {
      const answer = await proxyFetch(base, icon.href, { headers: { 'x-forwarded-email': member } })
      expect(answer.status, icon.href).toBe(200)
      expect(answer.headers.get('content-type'), icon.href).toBe('image/png')
      const bytes = new Uint8Array(await answer.arrayBuffer())
      expect(bytes.length, icon.href).toBeGreaterThan(8)
      expect([...bytes.slice(0, 8)], icon.href).toEqual([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    }
  })
})
