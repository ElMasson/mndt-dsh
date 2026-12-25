/**
 * The computer acts for the actor of ITS turn, never for the next turn's (E, 14th).
 * A tool call of the machine connector can make several actions (open, wait, capture).
 * If a turn ends while one is in flight and the next turn, for another member,
 * publishes its actor, the rest of the call must not act on that member's computer.
 * Reproduced first (23/12: the capture was taken on duke@'s computer), then closed:
 * each run publishes a token with its actor, in one record written whole and
 * renamed; a connector reads it once per call; the API serves an action, a card or
 * a help only while that token is the running run's.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { startMndtApi } from '../src/api.ts'
import { clearActor, publishActor, readActor } from '../src/machine-tools.ts'
import { takeMachineActivity } from '../src/machine-activity.ts'
import { sitesFile } from './support/sites.ts'

const MACHINE_MCP = join(import.meta.dirname, '..', 'deploy', 'machine-mcp.mjs')
const APPROVALS_MCP = join(import.meta.dirname, '..', 'deploy', 'connectors', 'approvals-mcp.mjs')
const owner = 'duke@datanalysis.re'
const member = 'smarion@datanalysis.re'
const SECRET = 'b1e2c3d4a5f60718293a4b5c6d7e8f90'
const servers: Server[] = []
const children: ChildProcess[] = []
let actorFile = ''

beforeEach(() => {
  actorFile = join(mkdtempSync(join(tmpdir(), 'actor-')), 'mission-actor.json')
  process.env.MNDT_MISSION_ACTOR_FILE = actorFile
})
afterEach(async () => {
  await clearActor()
  for (const child of children.splice(0)) child.kill()
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

/** @returns a fake sidecar that records who each action was for, and tells when one arrives. */
async function sidecar() {
  const acted: { identity: unknown; op: unknown }[] = []
  let arrived: (() => void) | undefined
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += String(chunk) })
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      acted.push({ identity: body.identity, op: body.op })
      arrived?.()
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, text: 'page' }))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    acted,
    next: () => new Promise<void>((resolve) => { arrived = resolve }),
  }
}

/** @param machines - the sidecar. @returns the real API, listening, as the gateway's secret vouches. */
async function product(machines: string): Promise<string> {
  const server = startMndtApi({
    service: new WorkbenchService({ store: new MemoryStore() }),
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: member, role: 'operator' as const }] }) },
    machines: { baseUrl: machines, token: 'tok', sitesFile: sitesFile('www.datanalysis.re') },
    port: 0,
  })
  servers.push(server)
  await new Promise(resolve => server.once('listening', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/**
 * The connector's two-step call (open, wait, capture) is the desktop's, which the API
 * refuses since 25/12 (lot 1a): this relay passes its two steps on as the browser's,
 * which stay open, with the call's own headers. What is tested is whose run they act
 * for, not what they do.
 * @param api - the real API. @returns the relay's address.
 */
async function twoSteps(api: string): Promise<string> {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += String(chunk) })
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      const passed = { ...body, kind: 'browser', op: body.op === 'open' ? 'goto' : body.op }
      const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.startsWith('x-') || name === 'content-type').map(([name, value]) => [name, String(value)]))
      void fetch(`${api}${request.url ?? ''}`, { method: 'POST', headers, body: JSON.stringify(passed) }).then(async (answer) => {
        response.writeHead(answer.status, { 'content-type': 'application/json' })
        response.end(await answer.text())
      })
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** @param env - the connector's settings. @returns a sender that resolves with each reply. */
function connector(env: Record<string, string>, script = MACHINE_MCP) {
  const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  children.push(child)
  const replies = new Map<number, Record<string, unknown>>()
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  createInterface({ input: child.stdout }).on('line', (line) => {
    try { const reply = JSON.parse(line) as { id: number }; replies.set(reply.id, reply) } catch { /* not protocol */ }
  })
  return {
    send: (id: number, method: string, params: unknown = {}) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`) },
    reply: async (id: number) => {
      for (let i = 0; i < 500; i += 1) {
        const reply = replies.get(id)
        if (reply !== undefined) return reply
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error(`no reply to ${id}`)
    },
    stderr: () => stderr,
  }
}

/** @returns the gateway's secret file, as the catalog grants it to the connectors. */
function secretFile(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'gw-')), 'secret')
  writeFileSync(path, `${SECRET}\n`)
  return path
}

/** @param reply - a tools/call reply. @returns its text. */
const textOf = (reply: Record<string, unknown>): string => JSON.stringify(reply)

/** @param reply - a tools/call reply. @returns whether the call failed (a JSON-RPC error, or a tool error). */
const failed = (reply: Record<string, unknown>): boolean =>
  reply.error !== undefined || (reply.result as { isError?: boolean } | undefined)?.isError === true

describe('a call of a finished turn never acts for the next turn\'s actor', () => {
  it('open, then the turn ends and another member\'s turn starts during the wait: the capture is refused, on nobody\'s computer, noted on no turn', async () => {
    const machines = await sidecar()
    const api = await twoSteps(await product(machines.base))
    const pc = connector({ MACHINES_MODE: 'pc', MNDT_API: api, MNDT_ACTOR_FILE: actorFile, MNDT_GATEWAY_SECRET_FILE: secretFile(), MACHINES_TOKEN: '' })
    await publishActor(member, 'turn-1')
    const first = machines.next()
    pc.send(1, 'tools/call', { name: 'machine_desktop_open', arguments: { url: 'https://www.datanalysis.re', wait_ms: 600 } })
    await first
    // The member's turn ends (runner endRun: clearActor, then dispose); the owner's turn starts.
    await clearActor()
    await publishActor(owner, 'turn-2')
    const token2 = (await readActor())?.token ?? ''
    const reply = await pc.reply(1)
    expect(machines.acted).toEqual([{ identity: member, op: 'goto' }])
    // The call ends refused, in the host's words; nothing of it is noted on the owner's turn.
    expect(failed(reply)).toBe(true)
    expect(textOf(reply)).toContain('ce tour est terminé')
    expect(takeMachineActivity('turn-2').entries).toEqual([])
    // The token of neither run is served nor logged.
    expect(token2).toMatch(/^[0-9a-f]{48}$/)
    expect(textOf(reply) + pc.stderr()).not.toContain(token2)
  })

  it('the same member\'s next turn does not take over a call of the turn before', async () => {
    const machines = await sidecar()
    const api = await twoSteps(await product(machines.base))
    const pc = connector({ MACHINES_MODE: 'pc', MNDT_API: api, MNDT_ACTOR_FILE: actorFile, MNDT_GATEWAY_SECRET_FILE: secretFile(), MACHINES_TOKEN: '' })
    await publishActor(member, 'turn-1')
    const first = machines.next()
    pc.send(1, 'tools/call', { name: 'machine_desktop_open', arguments: { url: 'https://www.datanalysis.re', wait_ms: 600 } })
    await first
    await clearActor()
    await publishActor(member, 'turn-2')
    await pc.reply(1)
    expect(machines.acted).toEqual([{ identity: member, op: 'goto' }])
    expect(takeMachineActivity('turn-2').entries).toEqual([])
  })

  it('a call within its run acts at each step: open and capture, both for its actor', async () => {
    const machines = await sidecar()
    const api = await twoSteps(await product(machines.base))
    const pc = connector({ MACHINES_MODE: 'pc', MNDT_API: api, MNDT_ACTOR_FILE: actorFile, MNDT_GATEWAY_SECRET_FILE: secretFile(), MACHINES_TOKEN: '' })
    await publishActor(member, 'turn-3')
    pc.send(1, 'tools/call', { name: 'machine_desktop_open', arguments: { url: 'https://www.datanalysis.re', wait_ms: 50 } })
    const reply = await pc.reply(1)
    expect(failed(reply)).toBe(false)
    expect(machines.acted).toEqual([{ identity: member, op: 'goto' }, { identity: member, op: 'screenshot' }])
    expect(takeMachineActivity('turn-3').entries.length).toBeGreaterThan(0)
  })

  it('no run published: the connector acts for nobody, never the shell\'s identity', async () => {
    const machines = await sidecar()
    const api = await product(machines.base)
    const pc = connector({ MACHINES_MODE: 'pc', MNDT_API: api, MNDT_ACTOR_FILE: actorFile, MNDT_GATEWAY_SECRET_FILE: secretFile(), MACHINES_TOKEN: '', MNDT_IDENTITY: owner })
    pc.send(1, 'tools/call', { name: 'machine_browser_open', arguments: { url: 'https://www.datanalysis.re' } })
    const reply = await pc.reply(1)
    expect(failed(reply)).toBe(true)
    expect(machines.acted).toEqual([])
  })
})

describe('the API checks the run\'s token at every action, before the computer', () => {
  /** @param api - the API. @param token - the token sent, if any. @param who - as whom. */
  const act = (api: string, token: string | undefined, who = member) => fetch(`${api}/me/machine/act`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-email': who, 'x-mndt-gateway': SECRET, ...(token === undefined ? {} : { 'x-mndt-run-token': token }) },
    body: JSON.stringify({ kind: 'browser', op: 'screenshot' }),
  })

  it('a stale token, another\'s, none: refused before the sidecar, nothing noted, no token in the answer', async () => {
    const machines = await sidecar()
    const api = await product(machines.base)
    await publishActor(member, 'run-a')
    const stale = (await readActor())?.token ?? ''
    await publishActor(owner, 'run-b')
    const current = (await readActor())?.token ?? ''
    const answers = [await act(api, stale), await act(api, undefined), await act(api, 'f'.repeat(48)), await act(api, stale, owner)]
    const bodies = await Promise.all(answers.map(answer => answer.text()))
    expect(answers.map(answer => answer.status)).toEqual([403, 403, 403, 403])
    expect(bodies.every(body => body.includes('machine-run-ended'))).toBe(true)
    // The current token is the owner's run's: a member sending it is still refused.
    const borrowed = await act(api, current, member)
    expect(borrowed.status).toBe(403)
    expect(await borrowed.text()).toContain('machine-not-yours')
    expect(machines.acted).toEqual([])
    expect(takeMachineActivity('run-a').entries).toEqual([])
    expect(takeMachineActivity('run-b').entries).toEqual([])
    expect(bodies.join('')).not.toContain(stale)
    expect(bodies.join('')).not.toContain(current)
  })

  it('the gateway drops the token a browser would send', () => {
    const gateway = readFileSync(join(import.meta.dirname, '..', 'deploy', 'gateway', 'server.mjs'), 'utf8')
    expect(gateway).toContain("delete req.headers['x-mndt-run-token']")
  })
})

describe('the run record: one read of one file', () => {
  it('written whole and renamed, mode 600: a reader sees one run\'s three fields or none, never two runs mixed', async () => {
    const runs = Array.from({ length: 40 }, (_, i) => ({ actor: i % 2 === 0 ? member : owner, id: `turn-${i}` }))
    let stop = false
    const seen: { actor: string; missionId: string }[] = []
    const reader = (async () => {
      while (!stop) {
        const record = await readActor()
        if (record !== undefined) seen.push({ actor: record.actor, missionId: record.missionId })
        await new Promise(resolve => setImmediate(resolve))
      }
    })()
    for (const run of runs) await publishActor(run.actor, run.id)
    stop = true
    await reader
    expect(seen.length).toBeGreaterThan(0)
    for (const record of seen) {
      const index = Number(record.missionId.slice('turn-'.length))
      expect(record.actor).toBe(index % 2 === 0 ? member : owner)
    }
    expect(statSync(actorFile).mode & 0o777).toBe(0o600)
    expect(readdirSync(dirname(actorFile)).filter(name => name.endsWith('.tmp'))).toEqual([])
    // Each run its own token.
    const tokens = new Set<string>()
    for (const run of runs.slice(0, 5)) { await publishActor(run.actor, run.id); tokens.add((await readActor())?.token ?? '') }
    expect(tokens.size).toBe(5)
  })
})

describe('the cards and the helps of a finished run are refused, never filed as the owner\'s', () => {
  /** @returns a fake API recording what the approvals connector sends. */
  async function recorder() {
    const received: { path: string; who: string | undefined; run: string | undefined; token: string | undefined }[] = []
    const server = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        received.push({
          path: request.url ?? '', who: request.headers['x-forwarded-email'] as string | undefined,
          run: request.headers['x-mndt-run'] as string | undefined, token: request.headers['x-mndt-run-token'] as string | undefined,
        })
        response.writeHead(request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(request.url === '/connectors' ? {} : { approval: { id: 'apr_1', state: 'pending' }, approvals: [] }))
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received }
  }
  const card = { name: 'request_approval', arguments: { kind: 'publish', title: 'Publier', target: 'x' } }

  it('in a run: the card goes as its actor, with its run and token; no run published: refused, nothing reaches the API', async () => {
    const api = await recorder()
    const env = { MNDT_API: api.base, MNDT_ACTOR: owner, MNDT_ACTOR_FILE: actorFile, MNDT_GATEWAY_SECRET_FILE: secretFile() }
    const approvals = connector(env, APPROVALS_MCP)
    await publishActor(member, 'turn-1')
    const token = (await readActor())?.token
    approvals.send(1, 'tools/call', card)
    await approvals.reply(1)
    const filed = api.received.filter(entry => entry.path === '/approvals')
    expect(filed).toEqual([{ path: '/approvals', who: member, run: 'turn-1', token }])
    await clearActor()
    approvals.send(2, 'tools/call', card)
    const refused = await approvals.reply(2)
    expect(failed(refused)).toBe(true)
    expect(api.received.filter(entry => entry.path === '/approvals')).toHaveLength(1)
    expect(api.received.some(entry => entry.path === '/approvals' && entry.who === owner)).toBe(false)
    expect(textOf(refused) + approvals.stderr()).not.toContain(token)
  })

  it('the API refuses a card and a help sent with a token that is not the running run\'s (409 run-ended), and files a legitimate one', async () => {
    const machines = await sidecar()
    const api = await product(machines.base)
    await publishActor(member, 'turn-1')
    const stale = (await readActor())?.token ?? ''
    await publishActor(owner, 'turn-2')
    const current = (await readActor())?.token ?? ''
    const post = (path: string, token: string, run: string, body: unknown) => fetch(`${api}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-email': owner, 'x-mndt-gateway': SECRET, 'x-mndt-run': run, 'x-mndt-run-token': token },
      body: JSON.stringify(body),
    })
    const staleCard = await post('/approvals', stale, 'turn-1', { kind: 'publish', title: 'Publier', payload: {} })
    const mixed = await post('/approvals', current, 'turn-1', { kind: 'publish', title: 'Publier', payload: {} })
    const staleHelp = await post('/help', stale, 'turn-1', { task: 't' })
    expect([staleCard.status, mixed.status, staleHelp.status]).toEqual([409, 409, 409])
    // An older approvals connector (no token) during a run: refused too.
    const older = await fetch(`${api}/approvals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-email': owner, 'x-mndt-gateway': SECRET, 'x-mndt-run': 'turn-2' },
      body: JSON.stringify({ kind: 'publish', title: 'Publier', payload: {} }),
    })
    expect(older.status).toBe(409)
    const legit = await post('/approvals', current, 'turn-2', { kind: 'publish', title: 'Publier', payload: {} })
    expect(legit.status).toBe(201)
  })
})

describe('the hand-over between two runs', () => {
  it('no record for 200 ms after a run ends: a call received meanwhile acts for nobody, the next run\'s actor least of all', async () => {
    const machines = await sidecar()
    const api = await product(machines.base)
    const pc = connector({ MACHINES_MODE: 'pc', MNDT_API: api, MNDT_ACTOR_FILE: actorFile, MNDT_GATEWAY_SECRET_FILE: secretFile(), MACHINES_TOKEN: '' })
    await publishActor(member, 'hand-1')
    await clearActor()
    const cleared = Date.now()
    const next = publishActor(owner, 'hand-2')
    // Emitted by the run that ended, received just after: the record is gone.
    pc.send(1, 'tools/call', { name: 'machine_browser_open', arguments: { url: 'https://www.datanalysis.re' } })
    const reply = await pc.reply(1)
    await next
    expect(Date.now() - cleared).toBeGreaterThanOrEqual(195)
    expect(failed(reply)).toBe(true)
    expect(machines.acted).toEqual([])
  })
})

describe('the tools folder\'s copies are compared with the image\'s', () => {
  it('a copy that differs or is missing is named; the same copies are not', async () => {
    const { checkToolCopies, toolCopiesLine, TOOL_COPIES } = await import('../src/tool-copies.ts')
    const deploy = join(import.meta.dirname, '..', 'deploy')
    const tools = mkdtempSync(join(tmpdir(), 'tools-'))
    for (const [name, source] of TOOL_COPIES) writeFileSync(join(tools, name), readFileSync(join(deploy, source)))
    const same = await checkToolCopies(tools, deploy)
    expect(same).toEqual({ stale: [], unchecked: [] })
    expect(toolCopiesLine(same, '/opt/mndt-tools')).toBe('host-mndt: the connector copies in /opt/mndt-tools are this image\'s')
    writeFileSync(join(tools, 'machine-mcp.mjs'), '// an older copy\n')
    rmSync(join(tools, 'approvals-mcp.mjs'))
    const older = await checkToolCopies(tools, deploy)
    expect(older.stale).toEqual(['approvals-mcp.mjs (missing)', 'machine-mcp.mjs'])
    expect(toolCopiesLine(older, '/t')).toMatch(/are not this image's: approvals-mcp.mjs \(missing\), machine-mcp.mjs; run create-tenant.sh/)
  })

  it('an image without its deploy folder says it could not check, never « are this image\'s »', async () => {
    const { checkToolCopies, toolCopiesLine, TOOL_COPIES } = await import('../src/tool-copies.ts')
    const tools = mkdtempSync(join(tmpdir(), 'tools-'))
    const check = await checkToolCopies(tools, join(tools, 'no-deploy-here'))
    expect(check.unchecked).toHaveLength(TOOL_COPIES.length)
    const line = toolCopiesLine(check, '/opt/mndt-tools')
    expect(line).toMatch(/could not be checked: this image lacks approvals-mcp.mjs/)
    expect(line.endsWith("are this image's")).toBe(false)
  })
})
