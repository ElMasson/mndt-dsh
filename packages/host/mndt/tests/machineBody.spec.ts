/**
 * The operations a computer's agents read (deploy/sandbox): a letter split between two
 * chunks stays itself, a body has a bound, and a caller who leaves runs nothing.
 *
 * The real programs, each in a folder of its own with a stand-in for what it drives:
 * playwright-core for the browser, xdotool for the desktop, an agent for pc-call.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SANDBOX = join(import.meta.dirname, '..', 'deploy', 'sandbox')
const MAX = 4 * 1024 * 1024
const pause = (ms = 60): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Stands for playwright-core: what is filled goes to a file. */
const PLAYWRIGHT = `import { writeFileSync } from 'node:fs'
const locator = { first: () => ({ fill: async text => writeFileSync(process.env.SEEN, text) }) }
const page = { isClosed: () => false, url: () => '', locator: () => locator }
export const chromium = { launch: async () => ({ newPage: async () => page }) }
`

let dir: string
let child: ChildProcess | undefined
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mndt-machine-body-')) })
afterEach(() => {
  child?.kill('SIGKILL')
  child = undefined
  rmSync(dir, { recursive: true, force: true })
})
const seen = (): string | undefined => (existsSync(join(dir, 'seen')) ? readFileSync(join(dir, 'seen'), 'utf8') : undefined)

/** @returns a port nobody listens on. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => { server.close(resolve) })
  return port
}

/** Start one agent. @param kind - which. @returns its port, once it listens. */
async function agent(kind: 'browser' | 'desktop'): Promise<number> {
  const port = await freePort()
  copyFileSync(join(SANDBOX, `${kind}-agent.mjs`), join(dir, 'agent.mjs'))
  const module = join(dir, 'node_modules', 'playwright-core')
  mkdirSync(module, { recursive: true })
  writeFileSync(join(module, 'package.json'), '{"name":"playwright-core","type":"module","exports":"./index.js"}')
  writeFileSync(join(module, 'index.js'), PLAYWRIGHT)
  // The last argument is the text typed.
  writeFileSync(join(dir, 'xdotool'), '#!/bin/sh\nfor last; do :; done\nprintf %s "$last" > "$SEEN"\n')
  chmodSync(join(dir, 'xdotool'), 0o755)
  child = spawn(process.execPath, [join(dir, 'agent.mjs')], {
    env: { PATH: `${dir}:${process.env.PATH ?? ''}`, SEEN: join(dir, 'seen'), AGENT_PORT: String(port), DESKTOP_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  await new Promise((resolve) => { child?.stdout?.once('data', resolve) })
  return port
}

/** Open a request by hand, its length undeclared. */
function open(port: number): { socket: Socket; send: (piece: Buffer) => void; answer: Promise<string> } {
  const socket = connect(port, '127.0.0.1')
  socket.setNoDelay(true)
  const parts: Buffer[] = []
  socket.on('data', (part: Buffer) => parts.push(part))
  socket.on('error', () => undefined)
  const answer = new Promise<string>((resolve) => { socket.on('close', () => { resolve(Buffer.concat(parts).toString('utf8')) }) })
  socket.write('POST / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n')
  return { socket, answer, send: (piece) => { socket.write(Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')])) } }
}

/** Send a body in pieces. @returns the answer, whole. */
async function post(port: number, pieces: readonly Buffer[]): Promise<string> {
  const { socket, send, answer } = open(port)
  for (const piece of pieces) {
    send(piece)
    await pause()
  }
  socket.write('0\r\n\r\n')
  return await answer
}

describe.each([
  ['browser', { op: 'fill', selector: '#name' }],
  ['desktop', { op: 'type' }],
] as const)('the %s agent', (kind, operation) => {
  /** An operation of exactly that many bytes, its text short. */
  const sized = (bytes: number): Buffer => {
    const frame = JSON.stringify({ ...operation, text: 'court', pad: '' }).length
    return Buffer.from(JSON.stringify({ ...operation, text: 'court', pad: 'x'.repeat(bytes - frame) }))
  }

  it('types a letter split between two chunks as it was written', async () => {
    const port = await agent(kind)
    const body = Buffer.from(JSON.stringify({ ...operation, text: 'Été à Évry' }))
    const cut = body.indexOf(Buffer.from('É')) + 1
    expect(await post(port, [body.subarray(0, cut), body.subarray(cut)])).toMatch(/^HTTP\/1\.1 200 /)
    expect(seen()).toBe('Été à Évry')
  })

  it('reads an operation of exactly the bound, and refuses one byte more without running it', async () => {
    const port = await agent(kind)
    const over = await post(port, [sized(MAX + 1)])
    expect(over).toMatch(/^HTTP\/1\.1 413 /)
    expect(over).toContain('{"error":"the action is too large"}')
    expect(seen()).toBeUndefined()
    expect(await post(port, [sized(MAX)])).toMatch(/^HTTP\/1\.1 200 /)
    expect(seen()).toBe('court')
  })

  it('runs nothing for a caller who leaves, and serves the next one', async () => {
    const port = await agent(kind)
    const { socket, send } = open(port)
    // Whole as JSON, never ended.
    send(sized(200))
    await pause()
    socket.destroy()
    await pause(150)
    expect(seen()).toBeUndefined()
    expect(await post(port, [sized(200)])).toMatch(/^HTTP\/1\.1 200 /)
  })
})

describe('pc-call', () => {
  /** Run it against a stand-in agent, its stdin in pieces. */
  const call = async (pieces: readonly Buffer[]): Promise<{ said: Record<string, unknown>; code: number | null; received: Buffer[] }> => {
    const received: Buffer[] = []
    const server = createServer((request, response) => {
      const parts: Buffer[] = []
      request.on('data', (part: Buffer) => parts.push(part))
      request.on('end', () => {
        received.push(Buffer.concat(parts))
        response.end('{"ok":true}')
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const program = spawn(process.execPath, [join(SANDBOX, 'pc-call.mjs'), 'browser'], {
      env: { PATH: process.env.PATH ?? '', AGENT_PORT: String((server.address() as AddressInfo).port) }, stdio: ['pipe', 'pipe', 'inherit'],
    })
    child = program
    const out: Buffer[] = []
    program.stdout.on('data', (part: Buffer) => out.push(part))
    const code = new Promise<number | null>((resolve) => { program.on('close', resolve) })
    for (const piece of pieces) {
      program.stdin.write(piece)
      // Long enough for the program to have started, so that each piece is read apart.
      await pause(300)
    }
    program.stdin.end()
    const exit = await code
    server.closeAllConnections()
    server.close()
    return { said: JSON.parse(Buffer.concat(out).toString('utf8')) as Record<string, unknown>, code: exit, received }
  }

  it('passes on a letter split between two chunks as it was written', async () => {
    const body = Buffer.from(JSON.stringify({ op: 'fill', text: 'Été' }))
    const cut = body.indexOf(Buffer.from('É')) + 1
    const { said, code, received } = await call([body.subarray(0, cut), body.subarray(cut)])
    expect(received.map(String)).toEqual([body.toString('utf8')])
    expect([said, code]).toEqual([{ ok: true, status: 200 }, 0])
  })

  it('passes on an operation of exactly the bound, and says one byte more is too large', async () => {
    expect((await call([Buffer.alloc(MAX, 'x')])).received.map(body => body.length)).toEqual([MAX])
    const { said, code, received } = await call([Buffer.alloc(MAX + 1, 'x')])
    expect(received).toEqual([])
    expect([said, code]).toEqual([{ ok: false, error: 'the action is too large', status: 413 }, 1])
  })
})
