/**
 * The egress proxy of a member's computer (« Mon ordinateur », 26/11): the sites
 * the owner named, over HTTPS, nothing else (machineSites.spec.ts holds the list);
 * the address it checked is the one it connects to.
 */
import { connect, createServer } from 'node:net'
import type { AddressInfo, Server as TcpServer, Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import type { EgressParts } from '../deploy/sandbox/egress-proxy.mjs'
import { egressProxy, isPublicAddress, publicTarget, validDenial } from '../deploy/sandbox/egress-proxy.mjs'

const servers: (Server | TcpServer)[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })

async function proxy(
  denied: string[] = [], sites: readonly string[] | (() => readonly string[]) = [], parts?: EgressParts,
): Promise<number> {
  const server = egressProxy(denied, typeof sites === 'function' ? sites : () => sites, parts)
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return (server.address() as AddressInfo).port
}

/** @returns the first line the proxy answers to a raw request. */
async function ask(port: number, raw: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => { socket.write(raw) })
    let data = ''
    socket.on('data', (chunk) => { data += String(chunk); if (data.includes('\r\n')) { socket.destroy(); resolve(data.split('\r\n')[0] ?? '') } })
    socket.on('error', () => { resolve(data.split('\r\n')[0] ?? '') })
    socket.on('close', () => { resolve(data.split('\r\n')[0] ?? '') })
  })
}

describe('which addresses are public', () => {
  it('refuses every private, local, reserved or metadata address, in IPv4 and IPv6 forms', () => {
    for (const denied of ['127.0.0.1', '10.0.3.7', '172.16.0.1', '172.31.255.255', '192.168.1.4', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '224.0.0.1', '255.255.255.255', '192.0.2.10', '198.18.0.1', '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
      '::ffff:10.0.0.1', '::ffff:169.254.169.254', '64:ff9b::a00:1', '2001:db8::1', 'not-an-ip',
      // IPv4 carried inside IPv6: compatible (::/96), 6to4, Teredo, local-use NAT64; and discard.
      '::10.0.0.1', '::a9fe:a9fe', '::1.1.1.1', '2002:a00:1::1', '2002:101:101::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      '64:ff9b:1::a00:1', '64:ff9b:1::101:101', '100::1',
      // Azure's metadata on a public address; protocol assignments, new documentation, and what no one was given.
      '168.63.129.16', '::ffff:168.63.129.16', '2001:2::1', '2001:10::1', '3fff::1', '4000::1', '5f00::1', 'fec0::1']) {
      expect(isPublicAddress(denied), denied).toBe(false)
    }
    for (const allowed of ['1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '168.63.129.17', '::ffff:1.1.1.1']) {
      expect(isPublicAddress(allowed), allowed).toBe(true)
    }
  })

  it('refuses the instance\'s own address, however public', () => {
    expect(isPublicAddress('51.159.161.149', ['51.159.161.149'])).toBe(false)
  })

  it('refuses what a range of EGRESS_DENY holds (the instance\'s block, the compose\'s networks), in both families and the mapped form', () => {
    const denied = ['51.159.160.0/22', '2001:bc8:1200::/40', '203.0.113.7']
    for (const ip of ['51.159.160.1', '51.159.163.254', '2001:bc8:12ff::1', '::ffff:51.159.161.149']) expect(isPublicAddress(ip, denied), ip).toBe(false)
    for (const ip of ['51.159.164.1', '51.159.159.255', '2001:bc8:1300::1', '1.1.1.1']) expect(isPublicAddress(ip, denied), ip).toBe(true)
    // A /0 refuses its whole family; a /32 one address.
    expect(isPublicAddress('8.8.8.8', ['0.0.0.0/0'])).toBe(false)
    expect(isPublicAddress('2606:4700:4700::1111', ['0.0.0.0/0'])).toBe(true)
    expect(isPublicAddress('51.159.161.150', ['51.159.161.149/32'])).toBe(true)
  })

  it('an item that is neither an address nor a range is invalid', () => {
    for (const ok of ['51.159.161.149', '172.18.0.0/16', '::1', 'fd00::/8', '0.0.0.0/0']) expect(validDenial(ok), ok).toBe(true)
    for (const bad of ['51.159.161', '172.18.0.0/33', 'fd00::/129', '10.0.0.0/8/1', 'equipe.datanalysis.re', '10.0.0.0/x', '']) expect(validDenial(bad), bad).toBe(false)
  })

  it('a name resolving to a private address is refused', async () => {
    expect(await publicTarget('localhost')).toBeUndefined()
    expect(await publicTarget('127.0.0.1')).toBeUndefined()
    expect(await publicTarget('[::1]')).toBeUndefined()
  })
})

describe('the proxy', () => {
  it('refuses to start without the instance\'s own addresses', () => {
    const script = join(import.meta.dirname, '..', 'deploy', 'sandbox', 'egress-proxy.mjs')
    const started = spawnSync(process.execPath, [script], { env: { ...process.env, EGRESS_DENY: ' , ', EGRESS_PORT: '0' }, encoding: 'utf8', timeout: 10_000 })
    expect(started.status).toBe(2)
    expect(started.stderr).toContain('EGRESS_DENY is empty')
    // A typo stops it too: it never opens the address it meant to close.
    const typo = spawnSync(process.execPath, [script], { env: { ...process.env, EGRESS_DENY: '51.159.161.149,172.18.0.0/33', EGRESS_PORT: '0' }, encoding: 'utf8', timeout: 10_000 })
    expect(typo.status).toBe(2)
    expect(typo.stderr).toContain('neither an address nor a range')
  })

  it('is bounded in connections', () => {
    expect(egressProxy(['51.159.161.149']).maxConnections).toBe(256)
  })

  it('refuses a listed name on any port but 443, and every plain request, listed or not', async () => {
    const port = await proxy([], ['example.org'])
    expect(await ask(port, 'CONNECT example.org:22 HTTP/1.1\r\nhost: x\r\n\r\n')).toBe('HTTP/1.1 403 Forbidden')
    for (const target of ['http://example.org/', 'http://127.0.0.1/', 'http://1.1.1.1:8080/', '/relative']) {
      expect(await ask(port, `GET ${target} HTTP/1.1\r\nhost: example.org\r\n\r\n`), target).toBe('HTTP/1.1 403 Forbidden')
    }
  })
})

/** A site that says back what it is told, and the sockets it was opened. */
async function site(): Promise<{ readonly dial: NonNullable<EgressParts['dial']>; readonly opened: Socket[] }> {
  const opened: Socket[] = []
  const server = createServer((socket) => { socket.on('error', () => undefined); socket.pipe(socket) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  return {
    opened,
    dial: (_port, _address, connected) => {
      const socket = connect(port, '127.0.0.1', connected)
      opened.push(socket)
      return socket
    },
  }
}

/** One name's resolution, held until the test lets it go. */
function heldResolution(): { readonly asked: Promise<void>; readonly target: NonNullable<EgressParts['target']>; readonly settle: (how: 'address' | 'failure') => void } {
  let ask = (): void => undefined
  let settle = (_how: 'address' | 'failure'): void => undefined
  const asked = new Promise<void>((resolve) => { ask = resolve })
  const held = new Promise<string>((resolve, reject) => {
    settle = (how) => { if (how === 'address') resolve('203.0.113.1'); else reject(new Error('the resolver broke')) }
  })
  return { asked, target: async (host) => { if (host !== 'slow.example.org') return '203.0.113.1'; ask(); return held }, settle: (how) => { settle(how) } }
}

const CONNECT = (host: string): string => `CONNECT ${host}:443 HTTP/1.1\r\nhost: ${host}\r\n\r\n`
const wait = async (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

describe('a client that leaves, a list that changes', () => {
  // The proxy is every computer's only way out: one client must never stop it. An
  // uncaught error in this process fails the run, as it would stop the proxy.
  it.each(['a reset', 'an end'] as const)('%s while the name is resolved: nothing is opened, the next request is served', async (how) => {
    const { dial, opened } = await site()
    const resolution = heldResolution()
    const port = await proxy([], ['*.example.org'], { target: resolution.target, dial })
    const client = connect(port, '127.0.0.1', () => { client.write(CONNECT('slow.example.org')) })
    client.on('error', () => undefined)
    await resolution.asked
    if (how === 'a reset') client.resetAndDestroy()
    else client.end()
    await wait(100)
    resolution.settle('address')
    await wait(100)
    expect(opened).toHaveLength(0)
    client.destroy()
    expect(await ask(port, CONNECT('www.example.org'))).toBe('HTTP/1.1 200 Connection Established')
    expect(opened).toHaveLength(1)
  })

  it('a resolution that fails drops its client alone', async () => {
    const { dial, opened } = await site()
    const resolution = heldResolution()
    const port = await proxy([], ['*.example.org'], { target: resolution.target, dial })
    const dropped = ask(port, CONNECT('slow.example.org'))
    await resolution.asked
    resolution.settle('failure')
    expect(await dropped).toBe('')
    expect(await ask(port, CONNECT('www.example.org'))).toBe('HTTP/1.1 200 Connection Established')
    expect(opened).toHaveLength(1)
  })

  it('a site taken off the list while its name is resolved is refused', async () => {
    const { dial, opened } = await site()
    const resolution = heldResolution()
    let sites = ['slow.example.org']
    const port = await proxy([], () => sites, { target: resolution.target, dial })
    const answer = ask(port, CONNECT('slow.example.org'))
    await resolution.asked
    sites = []
    resolution.settle('address')
    expect(await answer).toBe('HTTP/1.1 403 Forbidden')
    expect(opened).toHaveLength(0)
  })

  it('a site taken off the list loses its open tunnel; the others keep theirs', async () => {
    const { dial } = await site()
    let sites = ['a.example.org', 'b.example.org']
    const port = await proxy([], () => sites, { target: async () => '203.0.113.1', dial, recheckMs: 20 })
    const open = async (host: string): Promise<{ readonly socket: Socket; heard: string; closed: boolean }> => {
      const socket = connect(port, '127.0.0.1', () => { socket.write(CONNECT(host)) })
      const state = { socket, heard: '', closed: false }
      socket.on('error', () => undefined)
      socket.on('data', (chunk) => { state.heard += String(chunk) })
      socket.on('close', () => { state.closed = true })
      await expect.poll(() => state.heard).toContain('200 Connection Established')
      return state
    }
    const a = await open('a.example.org')
    const b = await open('b.example.org')
    a.socket.write('kept while listed')
    await expect.poll(() => a.heard).toContain('kept while listed')
    sites = ['b.example.org']
    await expect.poll(() => a.closed).toBe(true)
    b.socket.write('still here')
    await expect.poll(() => b.heard).toContain('still here')
    expect(b.closed).toBe(false)
    b.socket.destroy()
  })
})
