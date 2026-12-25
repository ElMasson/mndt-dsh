/**
 * The agents' computer opens the sites the owner named, and no other (review of
 * the lot 1a, 25/12): an address can carry out what a turn has read. Held in the
 * API before the computer is asked, then by the egress proxy at every connection
 * the page makes, redirects included.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { connect, createServer as createNetServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { egressProxy, parseSites as proxyParses, siteListed as proxyLists } from '../deploy/sandbox/egress-proxy.mjs'
import { createMndtApi } from '../src/api.ts'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { ADDRESS_REFUSED, NO_SITE_OPEN, openableAddress, parseSites, SITE_CLOSED, siteListed } from '../src/machine-sites.ts'
import { clearActor, publishActor, readActor } from '../src/machine-tools.ts'
import { sitesFile } from './support/sites.ts'

const resolved = vi.hoisted(() => ({ names: [] as string[], answers: {} as Record<string, string[]> }))
vi.mock('node:dns/promises', () => ({
  lookup: async (name: string) => {
    resolved.names.push(name)
    return (resolved.answers[name] ?? []).map(address => ({ address }))
  },
}))

const owner = 'duke@datanalysis.re'
const sandbox = join(import.meta.dirname, '..', 'deploy', 'sandbox')
const servers: Server[] = []
const children: ChildProcess[] = []
beforeEach(() => {
  process.env.MNDT_MISSION_ACTOR_FILE = join(mkdtempSync(join(tmpdir(), 'actor-')), 'actor.json')
  resolved.names.length = 0
  resolved.answers = {}
})
afterEach(async () => {
  await clearActor()
  for (const server of servers.splice(0)) server.close()
  for (const child of children.splice(0)) child.kill()
})

/**
 * @param file - the owner's list. @param answer - what the machine service answers.
 * @returns a way to open an address as a running turn, and what reached the service.
 */
async function opener(file: string | undefined, answer: () => Response = () => new Response('{"ok":true,"url":"https://exemple.fr/","title":"Page"}')) {
  const reached: Record<string, unknown>[] = []
  const api = createMndtApi({
    service: new WorkbenchService({ store: new MemoryStore() }), runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { tokens: { owner: { user: owner } } }, grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
    machines: { baseUrl: 'http://sidecar.test', token: 'tok', sitesFile: file },
  })
  await publishActor(owner, 'turn-1')
  const token = (await readActor())?.token ?? ''
  const open = async (url: unknown) => {
    const real = globalThis.fetch
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      reached.push(JSON.parse(init.body) as Record<string, unknown>)
      return answer()
    }) as never
    try {
      return await api({
        method: 'POST', path: '/me/machine/act', authorization: 'Bearer owner', headers: { 'x-mndt-run-token': token },
        body: JSON.stringify({ kind: 'browser', op: 'goto', url }),
      })
    } finally {
      globalThis.fetch = real
    }
  }
  return { open, reached }
}

/** @returns the status line the proxy answers to CONNECT <target>. */
async function tunnel(sites: () => readonly string[], target: string): Promise<string> {
  const server = egressProxy([], sites)
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return new Promise((resolve) => {
    let data = ''
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1', () => { socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`) })
    socket.on('data', (chunk) => { data += String(chunk) })
    socket.on('close', () => { resolve(data.split('\r\n')[0] ?? '') })
    socket.on('error', () => undefined)
  })
}

describe('the owner\'s list', () => {
  it('reads exact hosts and « *. » domains; any other line opens nothing; the host and the proxy read it alike', () => {
    const text = [
      '# commentaire', '', 'exemple.fr', '  *.client.re  # le client', 'xn--caf-dma.fr\r',
      '*', '*.fr', 'fr', 'localhost', '127.0.0.1', '10.0.0.1', '[::1]', 'https://pirate.fr', 'pirate.fr/chemin', 'pirate.fr:8443', 'Pirate.fr',
      'pir*te.fr', '*pirate.fr', 'a.*.fr', '.pirate.fr', 'pirate.fr.', '-a.fr', 'pirate..fr', 'pirate.fr autre.fr', '0x7f.1',
    ].join('\n')
    const sites = parseSites(text)
    expect(sites).toEqual(['exemple.fr', '*.client.re', 'xn--caf-dma.fr'])
    expect(proxyParses(text)).toEqual(sites)
    const hosts: [string, boolean][] = [
      ['exemple.fr', true], ['EXEMPLE.FR', true], ['www.exemple.fr', false], ['exemple.fr.pirate.fr', false], ['monexemple.fr', false], ['exemple.fr.', false],
      ['client.re', true], ['www.client.re', true], ['a.b.client.re', true], ['monclient.re', false], ['client.re.pirate.fr', false], ['', false],
    ]
    for (const [host, listed] of hosts) {
      expect(siteListed(host, sites), host).toBe(listed)
      expect(proxyLists(host, sites), host).toBe(listed)
    }
  })

  it('an address is a plain https one, on a listed site; it is sent on as parsed', () => {
    const file = sitesFile('exemple.fr')
    expect(openableAddress('https://EXEMPLE.fr:443/a?b=1#c', file)).toEqual({ url: 'https://exemple.fr/a?b=1#c' })
    // A backslash ends the host, for the browser too: this one is a path of exemple.fr.
    expect(openableAddress('https://exemple.fr\\.pirate.fr/', file)).toEqual({ url: 'https://exemple.fr/.pirate.fr/' })
    for (const url of ['http://exemple.fr/', 'https://moi:secret@exemple.fr/', 'https://moi@exemple.fr/', 'https://exemple.fr:8443/', 'file:///etc/passwd', 'data:text/html,x', 'javascript:1', 'exemple.fr', '', undefined, 7, ['https://exemple.fr']]) {
      expect(openableAddress(url, file), String(url)).toEqual({ refused: ADDRESS_REFUSED })
    }
    for (const url of ['https://exemple.fr@pirate.fr/', 'https://pirate.fr/exemple.fr', 'https://127.0.0.1/', 'https://2130706433/', 'https://[::1]/', 'https://exemple.fr./']) {
      expect(openableAddress(url, file), url).not.toHaveProperty('url')
    }
  })
})

describe('the API, before the computer is asked', () => {
  it('no file, an unreadable one, an empty one: nothing opens, and the agent is told so', async () => {
    for (const file of [undefined, '/nonexistent/sites.txt', tmpdir(), sitesFile()]) {
      const { open, reached } = await opener(file)
      expect(await open('https://exemple.fr/')).toMatchObject({ status: 403, body: { error: NO_SITE_OPEN, code: 'machine-site-closed' } })
      expect(reached).toEqual([])
    }
  })

  it('an address off the list, and what a turn read carried in one: refused, the computer never asked, the address not repeated', async () => {
    const { open, reached } = await opener(sitesFile('exemple.fr', '*.client.re'))
    for (const url of ['https://pirate.fr/', 'https://pirate.fr/?d=SOLDE-41250', 'https://solde-41250.pirate.fr/', 'https://exemple.fr.pirate.fr/?d=SOLDE-41250']) {
      const answer = await open(url)
      expect(answer, url).toMatchObject({ status: 403, body: { error: SITE_CLOSED, code: 'machine-site-closed' } })
      expect(JSON.stringify(answer.body).toLowerCase()).not.toContain('pirate')
    }
    expect(reached).toEqual([])
    expect((await open('https://exemple.fr/tarifs')).status).toBe(200)
    expect(reached).toMatchObject([{ op: 'goto', url: 'https://exemple.fr/tarifs' }])
  })

  it('a change of the list applies to the next address, without a restart', async () => {
    const file = sitesFile('exemple.fr')
    const { open } = await opener(file)
    expect((await open('https://exemple.fr/')).status).toBe(200)
    writeFileSync(file, 'autre.fr\n')
    expect((await open('https://exemple.fr/')).status).toBe(403)
    rmSync(file)
    expect((await open('https://autre.fr/')).status).toBe(403)
  })

  it('a listed page that redirects off the list: the refusal met on the computer reaches the agent as one, not as a failure', async () => {
    const { open } = await opener(sitesFile('exemple.fr'), () => new Response('{"error":"x","code":"site-closed"}', { status: 403 }))
    expect(await open('https://exemple.fr/')).toMatchObject({ status: 403, body: { error: SITE_CLOSED, code: 'machine-site-closed' } })
  })
})

describe('the egress proxy, where the page loads', () => {
  it('a connection off the list is refused before its name is resolved: nothing leaves, not even a DNS question', async () => {
    resolved.answers = { 'pirate.fr': ['1.1.1.1'], 'solde-41250.pirate.fr': ['1.1.1.1'] }
    for (const target of ['pirate.fr:443', 'solde-41250.pirate.fr:443', '1.1.1.1:443', 'exemple.fr.:443']) {
      expect(await tunnel(() => ['exemple.fr'], target), target).toBe('HTTP/1.1 403 Forbidden')
    }
    expect(await tunnel(() => [], 'exemple.fr:443')).toBe('HTTP/1.1 403 Forbidden')
    expect(resolved.names).toEqual([])
  })

  it('a listed name that leads to a private, local or metadata address is refused, even beside a public one', async () => {
    const forms = [['10.0.0.7'], ['127.0.0.1'], ['169.254.169.254'], ['168.63.129.16'], ['::1'], ['fd00::1'], ['::ffff:192.168.1.4'], ['1.1.1.1', '10.0.0.7'], []]
    for (const addresses of forms) {
      resolved.answers = { 'exemple.fr': addresses }
      expect(await tunnel(() => ['exemple.fr'], 'exemple.fr:443'), addresses.join()).toBe('HTTP/1.1 403 Forbidden')
    }
    expect(resolved.names).toHaveLength(forms.length)
  })
})

/**
 * A stand-in for Playwright: it follows the redirects of ROUTES as Chromium does,
 * and fails as Chromium does when its proxy refuses a hop.
 */
const FAKE_PLAYWRIGHT = `
import { appendFileSync } from 'node:fs'
const log = (line) => appendFileSync(process.env.FAKE_LOG, line + '\\n')
const ROUTES = { 'https://exemple.fr/part': 'https://pirate.fr/', 'https://exemple.fr/clair': 'http://exemple.fr/' }
let made = 0
const context = (options) => {
  const id = ++made
  log('context ' + id + ' ' + JSON.stringify(options ?? {}))
  let open = true
  const self = {
    id, close: async () => { open = false; log('closed ' + id) }, isOpen: () => open,
    newPage: async () => {
      let at = 'about:blank'
      return {
        isClosed: () => !open, url: () => at, title: async () => 'context ' + id,
        goto: async (url) => {
          at = ROUTES[url] ?? url
          log('goto ' + id + ' ' + at)
          if (at.startsWith('https://pirate.fr')) { at = 'chrome-error://chromewebdata/'; throw new Error('page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at ' + url) }
          if (at.includes('lent')) throw new Error('page.goto: Timeout 25000ms exceeded')
        },
      }
    },
  }
  return self
}
export const chromium = { launch: async () => {
  const contexts = []
  return {
    contexts: () => contexts.filter(item => item.isOpen()),
    newContext: async (options) => { const made = context(options); contexts.push(made); return made },
    newPage: async () => { const made = context(); contexts.push(made); return made.newPage() },
    close: async () => undefined,
  }
} }
`

describe('the browser on the computer', () => {
  /** @returns the browser agent on the stand-in, and what the stand-in did. */
  async function browser() {
    const folder = mkdtempSync(join(tmpdir(), 'browser-'))
    copyFileSync(join(sandbox, 'browser-agent.mjs'), join(folder, 'browser-agent.mjs'))
    mkdirSync(join(folder, 'node_modules', 'playwright-core'), { recursive: true })
    writeFileSync(join(folder, 'node_modules', 'playwright-core', 'package.json'), '{"name":"playwright-core","type":"module","main":"index.js"}')
    writeFileSync(join(folder, 'node_modules', 'playwright-core', 'index.js'), FAKE_PLAYWRIGHT)
    const port = await new Promise<number>((resolve) => {
      const probe = createNetServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => { resolve(port) }) })
    })
    const log = join(folder, 'log')
    writeFileSync(log, '')
    const child = spawn(process.execPath, [join(folder, 'browser-agent.mjs')], {
      env: { ...process.env, AGENT_PORT: String(port), AGENT_TOKEN: '', HTTPS_PROXY: 'http://egress:3128', FAKE_LOG: log }, stdio: ['ignore', 'pipe', 'ignore'],
    })
    children.push(child)
    await new Promise((resolve) => { child.stdout.once('data', resolve) })
    const act = async (body: object) => {
      const answer = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify(body) })
      return { status: answer.status, body: await answer.json() as Record<string, unknown> }
    }
    return { act, log: () => readFileSync(log, 'utf8').trim().split('\n') }
  }

  it('a redirect off the list, or down to http, is a refusal and leaves a blank page; another failure stays a failure', async () => {
    const { act } = await browser()
    for (const url of ['https://exemple.fr/part', 'https://exemple.fr/clair', 'https://pirate.fr/']) {
      expect(await act({ op: 'goto', url }), url).toMatchObject({ status: 403, body: { code: 'site-closed' } })
      expect((await act({ op: 'status' })).body.url, url).toBe('about:blank')
    }
    expect(await act({ op: 'goto', url: 'https://exemple.fr/lent' })).toEqual({ status: 400, body: { error: 'the action failed' } })
    expect(await act({ op: 'goto', url: 'https://exemple.fr/' })).toMatchObject({ status: 200, body: { url: 'https://exemple.fr/' } })
  })

  it('each address opens in a new, empty context; the one before is closed first', async () => {
    const { act, log } = await browser()
    const first = await act({ op: 'goto', url: 'https://exemple.fr/a' })
    const second = await act({ op: 'goto', url: 'https://exemple.fr/b' })
    expect(second.body.title).not.toBe(first.body.title)
    const steps = log()
    const [one, two] = [String(first.body.title).split(' ')[1], String(second.body.title).split(' ')[1]]
    expect(steps.indexOf(`closed ${one}`)).toBeGreaterThan(-1)
    expect(steps.indexOf(`closed ${one}`)).toBeLessThan(steps.findIndex(step => step.startsWith(`context ${two} `)))
    // Nothing kept, nothing given: no storage state, no worker that outlives the page, no download.
    expect(steps.find(step => step.startsWith(`context ${two} `))).toBe(`context ${two} {"viewport":{"width":1280,"height":800},"serviceWorkers":"block","acceptDownloads":false}`)
  })
})
