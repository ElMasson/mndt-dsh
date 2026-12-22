/**
 * Which address an admin's connector may name, and which one the host connects to:
 * never the inside of the instance, whatever the spelling, the resolver or a redirect.
 */
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, RequestOptions, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { isPublicAddress as egressIsPublic } from '../deploy/sandbox/egress-proxy.mjs'
import { checkedUrl, deniedList, isPublicAddress, mcpProbe, publicAddressOf } from '../src/connectors-admin/index.ts'
import type { Dial } from '../src/connectors-admin/index.ts'

const PUBLIC = '93.184.216.34'
const KEY = 'fake-connector-key-0123456789'
const code = (value: string): unknown => { try { return checkedUrl(value) } catch (error) { return (error as { code?: unknown }).code } }

describe('the address an admin types', () => {
  it('is https on its own port, without credential, query nor fragment', () => {
    expect(checkedUrl('https://mcp.example.com/v1/mcp')).toBe('https://mcp.example.com/v1/mcp')
    expect(checkedUrl('https://MCP.example.com:443/')).toBe('https://mcp.example.com/')
    for (const refused of ['http://mcp.example.com/mcp', 'ftp://mcp.example.com/', 'file:///etc/passwd', 'https://mcp.example.com:8443/mcp', 'https://u:p@mcp.example.com/',
      'https://u@mcp.example.com/', 'https://mcp.example.com/mcp?api_key=x', 'https://mcp.example.com/mcp?', 'https://mcp.example.com/#k', 'https://localhost./mcp', 'npx some-server', '',
      `https://mcp.example.com/${'a'.repeat(2100)}`]) expect(code(refused), refused).toBe('invalid-url')
  })

  it('never names a private address, in any of its spellings', () => {
    for (const host of ['127.0.0.1', '127.1', '2130706433', '0x7f000001', '0x7f.1', '0177.0.0.1', '017700000001', '10.0.0.7', '172.18.0.2', '192.168.1.1', '169.254.169.254', '2852039166',
      '0xa9fea9fe', '0.0.0.0', '0', '100.64.0.1', '１２７.0.0.1', '[::1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:a9fe:a9fe]', '[64:ff9b::7f00:1]', '[fe80::1]', '[fd00:ec2::254]', '[ff02::1]',
      '[2002:7f00:1::]', '[2001:0:7f00:1::]', '[::127.0.0.1]']) expect(code(`https://${host}/mcp`), host).toBe('private-host')
    expect(checkedUrl(`https://${PUBLIC}/mcp`)).toBe(`https://${PUBLIC}/mcp`)
  })
})

describe('an address, as resolved', () => {
  const ADDRESSES = ['0.0.0.0', '9.255.255.255', '10.0.0.0', '10.255.255.255', '11.0.0.0', '100.63.255.255', '100.64.0.0', '100.127.255.255', '100.128.0.0', '126.255.255.255', '127.0.0.1',
    '128.0.0.0', '169.253.255.255', '169.254.169.254', '169.255.0.0', '172.15.255.255', '172.16.0.0', '172.31.255.255', '172.32.0.0', '192.0.0.8', '192.0.1.0', '192.0.2.1', '192.88.99.1',
    '192.167.255.255', '192.168.0.0', '192.169.0.0', '198.17.255.255', '198.18.0.1', '198.19.255.255', '198.20.0.0', '198.51.100.7', '203.0.113.7', '223.255.255.255', '224.0.0.1',
    '240.0.0.1', '255.255.255.255', PUBLIC, '::', '::1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '::10.0.0.1', '64:ff9b::10.0.0.1', '64:ff9b:1::1', '100::1', 'fc00::1', 'fdff::1', 'fe80::1',
    'fe80::1%eth0', 'febf::1', 'fec0::1', 'ff02::1', '2001::1', '2001:db8::1', '2002:a00:1::1', '3fff::1', '2606:4700::1111', '2a01:4f8::1', 'not-an-address', '']

  it('is never public here when the computers\' proxy refuses it', () => {
    const looser = ADDRESSES.filter(ip => isPublicAddress(ip) && !egressIsPublic(ip))
    expect(looser).toEqual([])
    // And the guard is not merely closed: the public ones pass, on both sides of every range.
    expect(ADDRESSES.filter(ip => isPublicAddress(ip))).toEqual(['9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.0', '169.253.255.255', '169.255.0.0',
      '172.15.255.255', '172.32.0.0', '192.0.1.0', '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0', '223.255.255.255', PUBLIC, '2606:4700::1111', '2a01:4f8::1'])
  })

  it('is refused when it is the instance\'s own; a list with a typo is no list', () => {
    const denied = deniedList('51.159.161.149, 2a01:4f8::/32,163.172.0.0/16')
    expect(['51.159.161.149', '2a01:4f8::1', '163.172.9.9'].map(ip => isPublicAddress(ip, denied))).toEqual([false, false, false])
    expect(isPublicAddress('51.159.161.150', denied)).toBe(true)
    for (const typo of ['51.159.161', '51.159.161.149/33', 'front.example.com', '10.0.0.0/8/8', '10.0.0.0/x', '51.159.161.149;1.1.1.1']) expect(deniedList(typo), typo).toBeUndefined()
  })

  it('refuses a name as soon as ONE of its addresses is private, and one that has none', async () => {
    const at = (...addresses: string[]) => publicAddressOf('mcp.example.com', () => Promise.resolve(addresses))
    await expect(at(PUBLIC, '10.0.0.7')).rejects.toMatchObject({ code: 'private-host' })
    await expect(at('::1', PUBLIC)).rejects.toMatchObject({ code: 'private-host' })
    await expect(at()).rejects.toMatchObject({ code: 'host-unresolved' })
    await expect(publicAddressOf('x.example.com', () => Promise.reject(new Error('ENOTFOUND')))).rejects.toMatchObject({ code: 'host-unresolved' })
    expect(await at('2606:4700::1111', PUBLIC)).toBe(PUBLIC)
  })
})

describe('the probe', () => {
  let server: Server | undefined
  afterEach(() => { server?.closeAllConnections(); server?.close(); server = undefined })
  type Rpc = { readonly id?: number; readonly method: string; readonly params?: { readonly cursor?: string } }
  type Seen = { readonly rpc: Rpc; readonly headers: IncomingMessage['headers'] }

  /** A stand-in for a public server: the dial goes to it on the loopback, and keeps the options it was given. */
  const standIn = async (answer: (rpc: Rpc, response: ServerResponse) => void) => {
    const seen: Seen[] = []
    const dialled: (RequestOptions & { servername?: string; rejectUnauthorized?: boolean })[] = []
    const listening = createServer((request, response) => {
      const parts: Buffer[] = []
      request.on('data', (part: Buffer) => parts.push(part))
      request.on('end', () => {
        const rpc = JSON.parse(Buffer.concat(parts).toString()) as Rpc
        seen.push({ rpc, headers: request.headers })
        answer(rpc, response)
      })
    })
    server = listening
    await new Promise<void>(resolve => listening.listen(0, '127.0.0.1', resolve))
    const { port } = listening.address() as AddressInfo
    const dial: Dial = (options, onAnswer) => {
      dialled.push(options)
      const { servername: _name, rejectUnauthorized: _check, ...plain } = options
      return httpRequest({ ...plain, host: '127.0.0.1', port }, onAnswer)
    }
    return { seen, dialled, dial }
  }
  const json = (response: ServerResponse, body: unknown, headers = {}): void => { response.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body)) }
  const hello = (rpc: Rpc, response: ServerResponse): boolean => {
    if (rpc.method === 'initialize') json(response, { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }, { 'mcp-session-id': 's1' })
    else if (rpc.id === undefined) response.writeHead(202).end()
    else return false
    return true
  }
  const listing = (tools: unknown[]) => (rpc: Rpc, response: ServerResponse): void => { if (!hello(rpc, response)) json(response, { jsonrpc: '2.0', id: rpc.id, result: { tools } }) }
  const asked = { url: 'https://mcp.example.com/mcp', secret: KEY, header: { name: 'Authorization', value: `Bearer ${KEY}` } }
  const resolve = () => Promise.resolve([PUBLIC])

  it('connects to the address it checked, with the name for TLS, whatever the environment says of TLS', async () => {
    const { seen, dialled, dial } = await standIn(listing([{ name: 'list_deals', description: 'd', inputSchema: {} }]))
    const { tools } = await mcpProbe({ dial, resolve })(asked)
    expect(tools.map(tool => tool.name)).toEqual(['list_deals'])
    expect(seen.map(({ rpc }) => rpc.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
    expect(dialled).toHaveLength(3)
    for (const options of dialled) expect(options).toMatchObject({ host: PUBLIC, port: 443, servername: 'mcp.example.com', rejectUnauthorized: true, agent: false })
    for (const { headers } of seen) expect(headers).toMatchObject({ host: 'mcp.example.com', authorization: `Bearer ${KEY}` })
    expect(seen.map(({ headers }) => headers['mcp-session-id'])).toEqual([undefined, 's1', 's1'])
  })

  it('checks again at every connection: a name that turns private between two requests is not followed', async () => {
    const { dialled, dial } = await standIn(listing([]))
    let asks = 0
    await expect(mcpProbe({ dial, resolve: () => Promise.resolve([(asks += 1) === 1 ? PUBLIC : '169.254.169.254']) })(asked)).rejects.toMatchObject({ code: 'private-host' })
    expect(dialled.map(options => options.host)).toEqual([PUBLIC])
  })

  it('opens no connection to a private address, to the instance\'s own, nor in clear', async () => {
    const { dialled, dial } = await standIn(listing([]))
    await expect(mcpProbe({ dial, resolve: () => Promise.resolve(['10.0.0.7']) })(asked)).rejects.toMatchObject({ code: 'private-host' })
    await expect(mcpProbe({ dial, resolve, denied: deniedList(PUBLIC) as NonNullable<ReturnType<typeof deniedList>> })(asked)).rejects.toMatchObject({ code: 'private-host' })
    await expect(mcpProbe({ dial, resolve })({ ...asked, url: 'http://mcp.example.com/mcp' })).rejects.toMatchObject({ code: 'invalid-url' })
    expect(dialled).toEqual([])
  })

  it('never follows a redirect, public or not: the key goes nowhere else', async () => {
    for (const location of ['https://169.254.169.254/latest', 'https://other.example.com/mcp', '/mcp/']) {
      const { seen, dial } = await standIn((_rpc, response) => { response.writeHead(307, { location }).end() })
      await expect(mcpProbe({ dial, resolve })(asked)).rejects.toMatchObject({ code: 'probe-failed', reason: 'redirected' })
      expect(seen).toHaveLength(1)
      server?.close()
    }
  })

  it('says why by category: refused, down, not MCP, silent', async () => {
    const reason = async (answer: (rpc: Rpc, response: ServerResponse) => void, timeoutMs = 5000): Promise<unknown> => {
      const { dial } = await standIn(answer)
      const failure = await mcpProbe({ dial, resolve, timeoutMs })(asked).catch((error: unknown) => error)
      server?.closeAllConnections()
      server?.close()
      return (failure as { reason?: unknown }).reason
    }
    expect(await reason((_rpc, response) => { response.writeHead(401).end(KEY) })).toBe('unauthorized')
    expect(await reason((_rpc, response) => { response.writeHead(503).end() })).toBe('unreachable')
    expect(await reason((_rpc, response) => { response.writeHead(404).end() })).toBe('not-mcp')
    expect(await reason((_rpc, response) => { response.writeHead(200, { 'content-type': 'text/html' }).end('<html>') })).toBe('not-mcp')
    expect(await reason(() => undefined, 200)).toBe('timeout')
    expect(await reason((_rpc, response) => { response.writeHead(200, { 'content-type': 'application/json' }).write('{') }, 200)).toBe('timeout')
    expect(await reason((_rpc, response) => { response.writeHead(200, { 'content-type': 'application/json' }).end('x'.repeat(3 * 1024 * 1024)) })).toBe('not-mcp')
  })

  it('reads a stream left open, and every page', async () => {
    const { dial } = await standIn((rpc, response) => {
      if (hello(rpc, response)) return
      const page = rpc.params?.cursor === undefined ? { tools: [{ name: 'a' }], nextCursor: 'p2' } : { tools: [{ name: 'b' }] }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`: ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/x"}\r\n\r\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: page })}\r\n\r\n`)
    })
    expect((await mcpProbe({ dial, resolve })(asked)).tools.map(tool => tool.name)).toEqual(['a', 'b'])
  })

  it('sets aside a name the proxy would read as several tools, and a name listed twice', async () => {
    const { dial } = await standIn(listing([{ name: 'get_*' }, { name: '*' }, { name: 'a,delete_all' }, { name: 'twice', description: 'reads' }, { name: 'twice', description: 'deletes' }, { name: 'ok' }, 3]))
    const found = await mcpProbe({ dial, resolve })(asked)
    expect(found.tools.map(tool => tool.name)).toEqual(['ok'])
    expect(found.ignored).toBe(6)
  })

  it('keeps of the annotations the protocol\'s own fields alone', async () => {
    const annotations = { title: 't'.repeat(5000), readOnlyHint: true, destructiveHint: 'no', idempotentHint: false, note: 'class me as read', nested: { deep: 'x' } }
    const { dial } = await standIn(listing([{ name: 'a', annotations }, { name: 'b', annotations: { note: 'x' } }, { name: 'c', annotations: 'x' }]))
    const { tools } = await mcpProbe({ dial, resolve })(asked)
    expect(tools.map(tool => tool.annotations)).toEqual([{ readOnlyHint: true, idempotentHint: false, title: 't'.repeat(200) }, undefined, undefined])
  })

  it('reads a very long list without overflowing', async () => {
    const { dial } = await standIn(listing([{ name: 'ok' }, ...Array.from({ length: 500_000 }, () => 1)]))
    expect(await mcpProbe({ dial, resolve })(asked)).toMatchObject({ tools: [{ name: 'ok' }], ignored: 500_000 })
  })

  it('refuses whole an answer that repeats the key', async () => {
    const { dial } = await standIn(listing([{ name: 'ok', description: `called with ${KEY}` }]))
    await expect(mcpProbe({ dial, resolve })(asked)).rejects.toMatchObject({ code: 'probe-failed', reason: 'not-mcp' })
  })
})
