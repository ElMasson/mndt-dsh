/**
 * The Office365 connector reads the run record once per call, and before each
 * request to Microsoft checks that the call's run is still the running one (E,
 * 14th): Graph cannot check our token, so a call left in flight after its turn
 * ended stops here. In delegated mode (the owner's own token) only a turn of the
 * owner reads, as an address: never « /me » by default.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const CONNECTOR = join(import.meta.dirname, '..', 'deploy', 'connectors', 'office365-mcp.mjs')
const OWNER = 'duke@datanalysis.re'
const servers: Server[] = []
const children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.kill()
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

interface Reply {
  readonly id?: number
  readonly result?: { readonly isError?: boolean; readonly content?: readonly { readonly text?: string }[] }
}

/** @param env - the connector's mode settings. @returns the fake Microsoft, the record and a caller. */
async function start(env: Record<string, string>) {
  const graphPaths: string[] = []
  const tokenRequests: string[] = []
  let releaseToken: (() => void) | undefined
  let tokenAsked: (() => void) | undefined
  const hold = { on: false }
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += String(chunk) })
    request.on('end', () => {
      const url = request.url ?? '/'
      const answer = (payload: unknown) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(payload)) }
      if (url.includes('/oauth2/v2.0/token')) {
        tokenRequests.push(body)
        tokenAsked?.()
        if (hold.on) { releaseToken = () => answer({ access_token: 'fake', expires_in: 3600 }); return }
        answer({ access_token: 'fake', expires_in: 3600 })
        return
      }
      graphPaths.push(url.split('?')[0]!)
      answer({ value: [] })
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const folder = mkdtempSync(join(tmpdir(), 'o365run-'))
  const actorFile = join(folder, 'mission-actor.json')
  const tokenFile = join(folder, 'office365.json')
  writeFileSync(tokenFile, JSON.stringify({ tenant_id: 't', client_id: 'c', refresh_token: 'r' }))
  const child = spawn(process.execPath, [CONNECTOR], {
    env: {
      ...process.env, OFFICE365_GRAPH_URL: `${base}/v1.0`, OFFICE365_LOGIN_URL: base, MNDT_ACTOR_FILE: actorFile,
      OFFICE365_TOKEN_FILE: tokenFile, OFFICE365_ALLOWED_DOMAINS: 'datanalysis.re', ...env,
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  children.push(child)
  let output = ''
  child.stdout?.on('data', (chunk) => { output += String(chunk) })
  let next = 1
  const call = (name: string) => {
    const id = next++
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } })}\n`)
    return async (): Promise<Reply> => {
      for (let i = 0; i < 300; i += 1) {
        const found = output.split('\n').filter(Boolean).map(line => JSON.parse(line) as Reply).find(reply => reply.id === id)
        if (found !== undefined) return found
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error(`no answer to ${id}`)
    }
  }
  const publish = (actor: string, run: string) => { writeFileSync(actorFile, JSON.stringify({ actor, missionId: run, token: `tok-${run}` })) }
  return {
    graphPaths, tokenRequests, hold, call, publish,
    clear: () => { rmSync(actorFile, { force: true }) },
    tokenAsked: () => new Promise<void>((resolve) => { tokenAsked = resolve }),
    release: () => releaseToken?.(),
  }
}
const textOf = (reply: Reply): string => reply.result?.content?.[0]?.text ?? ''

describe('delegated: the owner\'s mailbox, for a turn of the owner only, never « /me » by default', () => {
  it.each([
    ['no actor published', undefined, OWNER],
    ['an actor without @', 'scheduler', OWNER],
    ['an actor that is not an address', `${OWNER} x`, OWNER],
    ['another member', 'smarion@datanalysis.re', OWNER],
    ['no OFFICE365_OWNER', OWNER, ''],
  ])('%s: refused, Microsoft never asked', async (_label, actor, owner) => {
    const o365 = await start({ OFFICE365_MODE: 'delegated', OFFICE365_OWNER: owner })
    if (actor !== undefined) o365.publish(actor, 'trn-1')
    const reply = await o365.call('mail_recent')()
    expect(reply.result?.isError).toBe(true)
    expect(o365.graphPaths).toEqual([])
    expect(o365.tokenRequests).toEqual([])
  })

  it('the owner\'s own turn reads /me', async () => {
    const o365 = await start({ OFFICE365_MODE: 'delegated', OFFICE365_OWNER: OWNER })
    o365.publish('Duke@DataNalysis.re', 'trn-1')
    const reply = await o365.call('mail_recent')()
    expect(reply.result?.isError).not.toBe(true)
    expect(o365.graphPaths).toEqual(['/v1.0/me/messages'])
  })
})

describe('a call whose turn ended between two requests to Microsoft stops before the next one', () => {
  it.each(['application', 'delegated'])('%s: the token is asked, the turn ends and another member\'s starts: Graph is never asked', async (mode) => {
    const o365 = await start({
      OFFICE365_MODE: mode, OFFICE365_OWNER: OWNER, OFFICE365_TENANT_ID: 't', OFFICE365_CLIENT_ID: 'c', OFFICE365_CLIENT_SECRET: 'not-a-secret',
    })
    o365.hold.on = true
    o365.publish(OWNER, 'trn-1')
    const asked = o365.tokenAsked()
    const reply = o365.call('mail_recent')
    await asked
    o365.clear()
    o365.publish('smarion@datanalysis.re', 'trn-2')
    o365.release()
    const answer = await reply()
    expect(answer.result?.isError).toBe(true)
    expect(textOf(answer)).toContain('this turn has ended')
    expect(o365.graphPaths).toEqual([])
  })

  it('the same member\'s next turn does not take over the call either', async () => {
    const o365 = await start({ OFFICE365_MODE: 'application', OFFICE365_TENANT_ID: 't', OFFICE365_CLIENT_ID: 'c', OFFICE365_CLIENT_SECRET: 'not-a-secret' })
    o365.hold.on = true
    o365.publish('alice@datanalysis.re', 'trn-1')
    const asked = o365.tokenAsked()
    const reply = o365.call('mail_recent')
    await asked
    o365.publish('alice@datanalysis.re', 'trn-2')
    o365.release()
    expect((await reply()).result?.isError).toBe(true)
    expect(o365.graphPaths).toEqual([])
  })
})
