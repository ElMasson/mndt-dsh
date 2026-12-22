/**
 * The bodies the API reads off the network: a character split between two chunks stays
 * itself, a body has a bound even undeclared, and a caller who leaves takes nothing down.
 */
import { connect } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_REQUEST_BYTES, startMndtApi } from '../src/api.ts'
import { MAX_MASKED_LENGTH } from '../src/connections/index.ts'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'

const owner = 'duke@datanalysis.re'

describe('a request body, off the network', () => {
  let server: Server
  let service: WorkbenchService
  let port: number
  let channelId: string

  beforeEach(async () => {
    service = new WorkbenchService({ store: new MemoryStore() })
    channelId = (await service.createChannel({ name: 'ventes', members: [owner], agents: [], connectors: [] }, owner)).id
    server = startMndtApi({
      service, runner: { run: () => Promise.reject(new Error('unused')) }, port: 0,
      identity: { tokens: { tok: { user: owner } } },
      grants: { grants: () => Promise.resolve({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
      connectors: () => Promise.resolve([]),
    })
    await new Promise(resolve => server.once('listening', resolve))
    port = (server.address() as AddressInfo).port
  })
  afterEach(() => { server.closeAllConnections(); server.close() })

  const head = (extra: string): string =>
    `POST /channels/${channelId}/messages HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer tok\r\nContent-Type: application/json\r\nConnection: close\r\n${extra}\r\n`
  /** Open a request by hand, and collect all that comes back. */
  const open = (extra: string): { socket: Socket; answer: Promise<string> } => {
    const socket = connect(port, '127.0.0.1')
    socket.setNoDelay(true)
    const parts: Buffer[] = []
    socket.on('data', (part: Buffer) => parts.push(part))
    const answer = new Promise<string>((resolve) => {
      socket.on('error', () => undefined)
      socket.on('close', () => { resolve(Buffer.concat(parts).toString('utf8')) })
    })
    socket.write(head(extra))
    return { socket, answer }
  }
  const pause = (ms = 40): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })
  /** Send a body without its length, chunk by chunk. */
  const chunked = async (pieces: readonly Buffer[]): Promise<string> => {
    const { socket, answer } = open('Transfer-Encoding: chunked\r\n')
    for (const piece of pieces) {
      socket.write(Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]))
      await pause()
    }
    socket.write('0\r\n\r\n')
    return await answer
  }
  const texts = async (): Promise<readonly string[]> => (await service.messages(channelId, undefined, 10)).map(message => message.text)
  /** A valid body of exactly that many bytes. */
  const bodyOf = (bytes: number): Buffer => {
    const frame = JSON.stringify({ text: 'court', pad: '' })
    return Buffer.from(JSON.stringify({ text: 'court', pad: 'x'.repeat(bytes - frame.length) }))
  }

  it('keeps a character split between two chunks', async () => {
    const body = Buffer.from(JSON.stringify({ text: 'Été à Évry 🌋' }))
    const accent = body.indexOf(Buffer.from('É'))
    const emoji = body.indexOf(Buffer.from('🌋'))
    const pieces = [body.subarray(0, accent + 1), body.subarray(accent + 1, emoji + 2), body.subarray(emoji + 2)]
    expect(await chunked(pieces)).toMatch(/^HTTP\/1\.1 20[01] /)
    expect(await texts()).toEqual(['Été à Évry 🌋'])
  })

  it('takes a body of exactly the bound, and refuses one byte more, its length undeclared', async () => {
    const half = MAX_REQUEST_BYTES / 2
    const at = bodyOf(MAX_REQUEST_BYTES)
    expect(at).toHaveLength(MAX_REQUEST_BYTES)
    expect(await chunked([at.subarray(0, half), at.subarray(half)])).toMatch(/^HTTP\/1\.1 20[01] /)
    const over = bodyOf(MAX_REQUEST_BYTES + 1)
    const refused = await chunked([over.subarray(0, half), over.subarray(half)])
    expect(refused).toMatch(/^HTTP\/1\.1 413 /)
    expect(refused).toContain('{"error":"message trop long","code":"message-too-long"}')
    expect(await texts()).toEqual(['court'])
  })

  it('answers a body too large before its end', async () => {
    const { socket, answer } = open('Transfer-Encoding: chunked\r\n')
    const piece = Buffer.alloc(MAX_REQUEST_BYTES + 1, 'x')
    socket.write(Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]))
    expect(await Promise.race([answer, pause(3000)])).toMatch(/^HTTP\/1\.1 413 /)
    socket.destroy()
  })

  it('has room for the longest message, every character of it escaped', async () => {
    const text = 'É'.repeat(MAX_MASKED_LENGTH)
    const body = JSON.stringify({ text }).replaceAll('É', '\\u00c9')
    expect(body.length).toBeGreaterThan(MAX_MASKED_LENGTH * 6)
    const url = `http://127.0.0.1:${port}/channels/${channelId}/messages`
    const answer = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer tok' }, body })
    expect(answer.ok).toBe(true)
    expect(await texts()).toEqual([text])
  })

  it('reads all the gateway lets through', () => {
    const gateway = readFileSync(join(import.meta.dirname, '..', 'deploy', 'gateway', 'server.mjs'), 'utf8')
    expect(gateway).toContain('const MAX_BODY = 1024 * 1024\n')
    expect(MAX_REQUEST_BYTES).toBe(1024 * 1024)
  })

  it('a caller who leaves mid-body rejects nothing: a rejection nobody catches stops the workbench', async () => {
    const rejected: unknown[] = []
    const note = (reason: unknown): void => { rejected.push(reason) }
    process.on('unhandledRejection', note)
    try {
      const { socket } = open('Content-Length: 1000\r\n')
      socket.write('{"text":')
      await pause()
      socket.destroy()
      await pause(100)
    } finally { process.off('unhandledRejection', note) }
    expect(rejected).toEqual([])
    expect(await texts()).toEqual([])
  })
})
