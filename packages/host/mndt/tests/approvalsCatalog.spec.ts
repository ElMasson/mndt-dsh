/**
 * An agent proposing an agent sees the connectors mounted in its space
 * (Stéphane's test at the 7th jump: « @assistant propose-moi un agent Veille »
 * asked for a web search connector that does not exist, and the card was
 * refused). propose_agent's schema names them as its connectors' only values; the
 * API's refusal names them too (conversation.host.spec.ts).
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'

const APPROVALS = join(import.meta.dirname, '..', 'deploy', 'connectors', 'approvals-mcp.mjs')
const children: ChildProcess[] = []
const servers: Server[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.kill()
  for (const server of servers.splice(0)) server.close()
})

/** A tool as listed. */
interface Listed {
  readonly name: string
  readonly description: string
  readonly inputSchema: { readonly properties: Record<string, unknown> }
}

/** @param api - the API's address. @returns the tools the server lists. */
async function listed(api: string): Promise<Listed[]> {
  const env = { ...process.env, MNDT_API: api, MNDT_ACTOR: 'duke@datanalysis.re' }
  const child = spawn(process.execPath, [APPROVALS], { stdio: ['pipe', 'pipe', 'ignore'], env })
  children.push(child)
  const reply = new Promise<string>((resolve) => {
    createInterface({ input: child.stdout }).on('line', (line) => { if (line.includes('"tools"')) resolve(line) })
  })
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`)
  return (JSON.parse(await reply) as { result: { tools: Listed[] } }).result.tools
}

describe('propose_agent names the connectors mounted in its space', () => {
  it('from the API: as the only values of its connectors (the schema says it shortest)', async () => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      const connectors = [
        { module: 'm', server: 'office365', enabled: true },
        { module: 'm', server: 'qonto', enabled: false },
        { module: 'm', server: 'attio', enabled: true },
      ]
      response.end(JSON.stringify(request.url === '/connectors' ? { connectors } : {}))
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const tools = await listed(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    const propose = tools.find(tool => tool.name === 'propose_agent')
    expect(propose?.inputSchema.properties.connectors).toEqual({ type: 'array', items: { type: 'string', enum: ['attio', 'office365'] } })
  })

  it('the same connectors in another order: the same schema, byte for byte (one cache prefix)', async () => {
    const schemas: string[] = []
    for (const order of [['office365', 'attio', 'qonto', 'attio'], ['qonto', 'office365', 'attio']]) {
      const server = createServer((request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(request.url === '/connectors' ? { connectors: order.map(name => ({ module: 'm', server: name, enabled: true })) } : {}))
      })
      servers.push(server)
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
      const tools = await listed(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
      schemas.push(JSON.stringify(tools.find(tool => tool.name === 'propose_agent')))
    }
    expect(schemas[0]).toBe(schemas[1])
    expect(schemas[0]).toContain('"enum":["attio","office365","qonto"]')
  })

  it('an API that accepts and never answers: within its 1.5 s, the tools as written', async () => {
    // Accepts the connection, never answers.
    const silent = createServer(() => undefined)
    servers.push(silent)
    await new Promise<void>((resolve) => { silent.listen(0, '127.0.0.1', () => { resolve() }) })
    const started = Date.now()
    const tools = await listed(`http://127.0.0.1:${(silent.address() as { port: number }).port}`)
    const took = Date.now() - started
    expect(took).toBeGreaterThanOrEqual(1400)
    expect(took).toBeLessThan(4000)
    const connectors = tools.find(tool => tool.name === 'propose_agent')?.inputSchema.properties.connectors
    expect(connectors).toEqual({ type: 'array', items: { type: 'string' } })
    silent.closeAllConnections()
  })

  it('without an answer from the API: the tools as written, listed at once', async () => {
    const started = Date.now()
    const tools = await listed('http://127.0.0.1:9')
    expect(Date.now() - started).toBeLessThan(3000)
    const connectors = tools.find(tool => tool.name === 'propose_agent')?.inputSchema.properties.connectors
    expect(connectors).toEqual({ type: 'array', items: { type: 'string' } })
  })
})

/**
 * A restart (the tenth jump's rehearsal): the connector lists before the API serves,
 * without the memory's cards the host requires where the space has a base, and its
 * approvals were never ready again. Listed at once still (#132), it asks the API
 * again and says tools/list_changed when the answer changes the list.
 */
describe('a listing the API did not answer is followed up', () => {
  /** The server, as the tests below drive it. */
  interface Started {
    readonly lines: string[]
    /** What it wrote to stderr, line by line. */
    readonly warnings: string[]
    readonly next: (match: (line: string) => boolean) => Promise<string>
    readonly send: (message: object) => void
  }

  /**
   * @param port - where the API will be. @param follow - the follow-up's timings.
   * @returns the server's lines, and a way to write to it.
   */
  function start(port: number, follow: Record<string, string> = {}): Started {
    const env = { ...process.env, MNDT_API: `http://127.0.0.1:${port}`, MNDT_ACTOR: 'duke@datanalysis.re', MNDT_APPROVALS_FOLLOW_FAST_MS: '200', ...follow }
    const child = spawn(process.execPath, [APPROVALS], { stdio: ['pipe', 'pipe', 'pipe'], env })
    children.push(child)
    const lines: string[] = []
    const warnings: string[] = []
    createInterface({ input: child.stderr }).on('line', (line) => { warnings.push(line) })
    const waiting: { match: (line: string) => boolean; resolve: (line: string) => void }[] = []
    createInterface({ input: child.stdout }).on('line', (line) => {
      lines.push(line)
      for (const wait of waiting.splice(0)) { if (wait.match(line)) wait.resolve(line); else waiting.push(wait) }
    })
    return {
      lines,
      warnings,
      next: match => new Promise((resolve) => {
        const seen = lines.find(match)
        if (seen !== undefined) resolve(seen); else waiting.push({ match, resolve })
      }),
      send: (message) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) },
    }
  }

  /** @param port - the port to serve on (0: any). @returns an API with a memory base, and its port. */
  async function memoryApi(port: number): Promise<number> {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(request.url === '/connectors' ? { connectors: [], memory: true } : {}))
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', () => { resolve() }) })
    return (server.address() as { port: number }).port
  }

  /** @returns a port free now. */
  async function freePort(): Promise<number> {
    const probe = createServer()
    await new Promise<void>((resolve) => { probe.listen(0, '127.0.0.1', () => { resolve() }) })
    const { port } = probe.address() as { port: number }
    await new Promise<void>((resolve) => { probe.close(() => { resolve() }) })
    return port
  }

  const names = (line: string): string[] => (JSON.parse(line) as { result: { tools: Listed[] } }).result.tools.map(tool => tool.name)

  it('says it can change its list', async () => {
    const server = start(9)
    server.send({ id: 1, method: 'initialize', params: {} })
    const init = JSON.parse(await server.next(line => line.includes('"serverInfo"'))) as { result: { capabilities: unknown } }
    expect(init.result.capabilities).toEqual({ tools: { listChanged: true } })
  })

  it('the API up after the listing: tools/list_changed, then the memory cards listed', async () => {
    const port = await freePort()
    const server = start(port)
    server.send({ id: 1, method: 'tools/list', params: {} })
    const first = names(await server.next(line => line.includes('"id":1')))
    expect(first.some(name => name.startsWith('propose_memory'))).toBe(false)
    await memoryApi(port)
    const changed = await server.next(line => line.includes('list_changed'))
    expect(JSON.parse(changed)).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    server.send({ id: 2, method: 'tools/list', params: {} })
    expect(names(await server.next(line => line.includes('"id":2')))).toEqual(expect.arrayContaining(['propose_memory', 'propose_memory_scope']))
  })

  it('the API answering at the listing: nothing to follow up, no tools/list_changed', async () => {
    const server = start(await memoryApi(0))
    server.send({ id: 1, method: 'tools/list', params: {} })
    expect(names(await server.next(line => line.includes('"id":1')))).toContain('propose_memory')
    await new Promise((resolve) => { setTimeout(resolve, 800) })
    expect(server.lines.some(line => line.includes('list_changed'))).toBe(false)
  })

  it('past its first minute it keeps asking, more slowly, with no end until the API answers', async () => {
    const port = await freePort()
    const server = start(port, { MNDT_APPROVALS_FOLLOW_FAST_FOR_MS: '300', MNDT_APPROVALS_FOLLOW_SLOW_MS: '500' })
    server.send({ id: 1, method: 'tools/list', params: {} })
    await server.next(line => line.includes('"id":1'))
    await new Promise((resolve) => { setTimeout(resolve, 1500) })
    expect(server.lines.some(line => line.includes('list_changed'))).toBe(false)
    await memoryApi(port)
    expect(JSON.parse(await server.next(line => line.includes('list_changed')))).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  })

  it('an API that never answers: one line in the logs after the first minute, never one per try (C on #197)', async () => {
    const port = await freePort()
    const server = start(port, { MNDT_APPROVALS_FOLLOW_FAST_FOR_MS: '300', MNDT_APPROVALS_FOLLOW_SLOW_MS: '200' })
    server.send({ id: 1, method: 'tools/list', params: {} })
    await server.next(line => line.includes('"id":1'))
    await new Promise((resolve) => { setTimeout(resolve, 250) })
    expect(server.warnings.filter(line => line.includes('never answered'))).toEqual([])
    await new Promise((resolve) => { setTimeout(resolve, 1500) })
    const said = server.warnings.filter(line => line.includes('never answered'))
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('/connectors in the first minute')
  })

  it('an API that answers within the first minute: no line in the logs', async () => {
    const port = await freePort()
    const server = start(port, { MNDT_APPROVALS_FOLLOW_FAST_FOR_MS: '2000' })
    server.send({ id: 1, method: 'tools/list', params: {} })
    await server.next(line => line.includes('"id":1'))
    await memoryApi(port)
    await server.next(line => line.includes('list_changed'))
    expect(server.warnings.filter(line => line.includes('never answered'))).toEqual([])
  })
})

describe('propose_connection is offered where the members keep personal connections', () => {
  /** @param answer - the API's /connectors answer. @returns the names listed. */
  const namesWith = async (answer: unknown): Promise<string[]> => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(request.url === '/connectors' ? answer : {}))
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    return (await listed(`http://127.0.0.1:${(server.address() as { port: number }).port}`)).map(tool => tool.name)
  }

  it('listed when the API says connections, with no key field in its schema; absent otherwise and without an answer', async () => {
    expect(await namesWith({ connectors: [], connections: true })).toContain('propose_connection')
    expect(await namesWith({ connectors: [], connections: false })).not.toContain('propose_connection')
    expect((await listed('http://127.0.0.1:9')).map(tool => tool.name)).not.toContain('propose_connection')
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(request.url === '/connectors' ? { connectors: [], connections: true } : {}))
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const tool = (await listed(`http://127.0.0.1:${(server.address() as { port: number }).port}`)).find(one => one.name === 'propose_connection')
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(['action', 'connector'])
  })
})
