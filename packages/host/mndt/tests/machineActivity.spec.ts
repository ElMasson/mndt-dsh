/**
 * What a turn did on its actor's computer, served by reader: the actor reads it
 * whole, with its last capture; anyone else the kind of each action and the host.
 */
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { readdir, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { MachineActivityEntry, Message } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { CAPTURE_DAYS, captureDays, capturesFolder, MAX_MACHINE_ACTIVITY, keepCapture, noteMachineAction, purgeCaptures, readCapture, takeMachineActivity } from '../src/machine-activity.ts'
import { clearActor, publishActor } from '../src/machine-tools.ts'
import { TurnScheduler } from '../src/turns.ts'
import type { TurnEngine, TurnInput, TurnOutput } from '../src/turns.ts'

const owner = 'duke@datanalysis.re'
const actor = 'smarion@datanalysis.re'
const viewer = 'jdoe@datanalysis.re'
const PNG = Buffer.from('a capture').toString('base64')
const servers: Server[] = []

beforeEach(() => { process.env.MNDT_MISSION_ACTOR_FILE = join(mkdtempSync(join(tmpdir(), 'actor-')), 'mission-actor.json') })
afterEach(async () => {
  await clearActor()
  for (const server of servers.splice(0)) server.close()
})

/** @returns the address of a fake machine service: a page on goto, a capture on screenshot, an output on a command. */
async function sidecar(): Promise<string> {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += String(chunk) })
    request.on('end', () => {
      const body = JSON.parse(raw) as { op?: string; kind?: string }
      const page = { ok: true, url: 'https://clients.example.org/dossier/orange?jeton=SECRET#x', title: 'Dossier SECRET-ORANGE' }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body.kind === 'terminal' ? { ok: true, exitCode: 0, stdout: 'x' } : body.op === 'screenshot' ? { ...page, png: PNG } : page))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

/** @param operations - what the turn does on the computer. @returns the API, its channel and the message whose turn did it. */
async function bench(operations: readonly Record<string, unknown>[], blocked = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'captures-'))
  // A file where the captures' folder should be: none can be kept.
  if (blocked) await writeFile(capturesFolder(dataDir), 'x')
  const service = new WorkbenchService({ store: new MemoryStore() })
  let act: (body: unknown) => Promise<unknown> = async () => undefined
  const engine: TurnEngine = {
    run: async (input: TurnInput): Promise<TurnOutput> => {
      // As the runner does: the actor published for the turn's tools.
      await publishActor(input.actor, input.runId ?? input.turnId)
      for (const operation of operations) await act(operation)
      await clearActor()
      return { text: 'fait', tokens: { input: 1, output: 1 } }
    },
  }
  const turns = new TurnScheduler({ service, engine, prices: { 'p/*': { input: 0, output: 0 } }, dataDir })
  const people = [owner, actor, viewer]
  const handler = createMndtApi({
    service, turns, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { tokens: Object.fromEntries(people.map(user => [user, { user }])) },
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: actor, role: 'operator' }, { subject: viewer, role: 'viewer' }] }) },
    machines: { baseUrl: await sidecar(), token: 'tok' },
    capturesDir: capturesFolder(dataDir),
  })
  const call = (method: string, path: string, who: string, body?: unknown) =>
    handler({ method, path, authorization: `Bearer ${who}`, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  act = operation => call('POST', '/me/machine/act', actor, operation)
  const agent = await service.createAgent({ handle: 'nav', name: 'Nav', provider: 'p', model: 'm', eurPerMonth: 5 }, owner)
  const channel = await service.createChannel({ title: 'Equipe', members: [actor, viewer], agents: [agent.id] }, owner)
  const posted = (await call('POST', `/channels/${channel.id}/messages`, actor, { text: '@nav va voir' })).body as { message: Message }
  await turns.settled()
  const read = async (who: string): Promise<{ raw: string; message: Message; activity: readonly MachineActivityEntry[] }> => {
    const body = (await call('GET', `/channels/${channel.id}/messages`, who)).body as { messages: Message[] }
    const message = body.messages.find(m => m.id === posted.message.id) as Message
    return { raw: JSON.stringify(body), message, activity: message.turns?.[0]?.machineActivity ?? [] }
  }
  const poll = (since: string, who: string) =>
    handler({ method: 'GET', path: `/channels/${channel.id}/messages`, query: { since }, authorization: `Bearer ${who}` })
  return { service, dataDir, call, channel, read, poll }
}

const BROWSE = [
  { kind: 'browser', op: 'goto', url: 'https://clients.example.org/dossier/orange?jeton=SECRET' },
  { kind: 'browser', op: 'fill', selector: '#pw', text: 'MOT-DE-PASSE' },
  { kind: 'terminal', command: 'cat SECRET-FILE' },
  { kind: 'browser', op: 'screenshot' },
]

describe('a turn\'s machine activity, by reader', () => {
  it('the actor reads it whole: the page without its query, the title, the command, the last capture; never the text typed', async () => {
    const b = await bench(BROWSE)
    const { activity, raw, message } = await b.read(actor)
    const turn = message.turns?.[0]
    expect(activity.map(entry => entry.kind)).toEqual(['page', 'type', 'command'])
    expect(activity[0]).toMatchObject({ url: 'https://clients.example.org/dossier/orange', host: 'clients.example.org', title: 'Dossier SECRET-ORANGE' })
    expect(activity[2]).toMatchObject({ command: 'cat SECRET-FILE', imageUrl: `/channels/${b.channel.id}/messages/${message.id}/turns/${turn?.id ?? ''}/capture` })
    expect(raw).not.toMatch(/MOT-DE-PASSE|jeton|"capture":/)
    const capture = await b.call('GET', activity[2]?.imageUrl ?? '', actor)
    expect(capture).toMatchObject({ status: 200, file: { contentType: 'image/png', private: true } })
    expect(capture.file?.data.toString()).toBe('a capture')
  })

  it('a viewer of the channel, and its owner, read the kinds and the host only, and get no capture', async () => {
    const b = await bench(BROWSE)
    const imageUrl = (await b.read(actor)).activity[2]?.imageUrl ?? ''
    for (const who of [viewer, owner]) {
      const { activity, raw } = await b.read(who)
      expect(activity.map(({ at: _at, ...entry }) => entry)).toEqual([{ kind: 'page', host: 'clients.example.org' }, { kind: 'type', host: 'clients.example.org' }, { kind: 'command' }])
      expect(raw).not.toMatch(/dossier|SECRET|imageUrl|capture/)
      expect(await b.call('GET', imageUrl, who)).toMatchObject({ status: 404, body: { code: 'no-capture' } })
    }
  })

  it('the cursor\'s page and a deletion serve it by reader too; a deleted message\'s capture is gone, for its actor as well', async () => {
    const b = await bench(BROWSE)
    const { activity, message } = await b.read(actor)
    const since = new Date(0).toISOString()
    const poll = async (who: string) => JSON.stringify((await b.poll(since, who)).body)
    expect(await poll(actor)).toMatch(/dossier.*imageUrl/)
    expect(await poll(viewer)).toContain('clients.example.org')
    expect(await poll(viewer)).not.toMatch(/dossier|imageUrl/)
    expect(await readdir(capturesFolder(b.dataDir))).toHaveLength(1)
    await b.call('POST', `/channels/${b.channel.id}/messages/${message.id}/delete`, actor)
    expect(await readdir(capturesFolder(b.dataDir))).toEqual([])
    expect((await b.call('GET', activity[2]?.imageUrl ?? '', actor)).status).toBe(404)
  })

  it('a turn that did nothing on a computer carries no activity; one that failed to keep its capture is served without it', async () => {
    expect((await (await bench([])).read(actor)).message.turns?.[0]).not.toHaveProperty('machineActivity')
    const { message, activity } = await (await bench(BROWSE, true)).read(actor)
    expect(message.turns?.[0]?.status).toBe('done')
    expect(activity.map(entry => entry.kind)).toEqual(['page', 'type', 'command'])
    expect(JSON.stringify(activity)).not.toContain('imageUrl')
  })
})

describe('the record of a run', () => {
  const page = (n: number) => ({ url: `https://example.org/${n}`, title: `t${n}` })

  it(`keeps the last ${MAX_MACHINE_ACTIVITY} entries, and is taken once`, () => {
    for (let n = 0; n < MAX_MACHINE_ACTIVITY + 5; n += 1) noteMachineAction('run-max', 'browser', { op: 'goto' }, page(n), `t${n}`)
    const { entries } = takeMachineActivity('run-max')
    expect(entries).toHaveLength(MAX_MACHINE_ACTIVITY)
    expect(entries[0]?.url).toBe('https://example.org/5')
    expect(takeMachineActivity('run-max').entries).toEqual([])
  })

  it('reading adds a page only when it changed; one capture per turn, the last', () => {
    noteMachineAction('run-read', 'browser', { op: 'goto' }, page(1), 'a')
    noteMachineAction('run-read', 'browser', { op: 'screenshot' }, { ...page(1), png: 'one' }, 'b')
    noteMachineAction('run-read', 'browser', { op: 'text' }, page(2), 'c')
    noteMachineAction('run-read', 'browser', { op: 'screenshot' }, { ...page(2), png: 'two' }, 'd')
    const { entries, png } = takeMachineActivity('run-read')
    expect(entries.map(entry => [entry.url, entry.capture])).toEqual([['https://example.org/1', undefined], ['https://example.org/2', true]])
    expect(png).toBe('two')
  })

  it('runs that never settle hold a few captures only, the oldest dropped', () => {
    for (let n = 0; n < 12; n += 1) {
      noteMachineAction(`run-held-${n}`, 'browser', { op: 'goto' }, page(n), 'a')
      noteMachineAction(`run-held-${n}`, 'browser', { op: 'screenshot' }, { ...page(n), png: `p${n}` }, 'b')
    }
    const held = Array.from({ length: 12 }, (_, n) => takeMachineActivity(`run-held-${n}`))
    expect(held.filter(run => run.png !== undefined)).toHaveLength(8)
    expect(held[0]?.entries.some(entry => entry.capture === true)).toBe(false)
    expect(held[11]?.png).toBe('p11')
  })

  it('a capture is written owner-only, dropped past its retention, and never named outside its folder', async () => {
    const folder = join(mkdtempSync(join(tmpdir(), 'keep-')), 'machine-captures')
    await keepCapture(folder, 'trn_old', PNG, new Date())
    const past = new Date(Date.now() - CAPTURE_DAYS * 24 * 3_600_000 - 60_000)
    await utimes(join(folder, 'trn_old.png'), past, past)
    await writeFile(join(folder, 'other.txt'), 'kept')
    expect(await keepCapture(folder, 'trn_new', PNG, new Date())).toBe(1)
    expect((await readdir(folder)).sort()).toEqual(['other.txt', 'trn_new.png'])
    expect((await stat(join(folder, 'trn_new.png'))).mode & 0o777).toBe(0o600)
    await expect(keepCapture(folder, '../x', PNG, new Date())).rejects.toThrow()
    expect(await readCapture(folder, '../other')).toBeUndefined()
  })

  it('kept 7 days, or what the space sets, 30 at most; a space with no computer left drops them too', async () => {
    const lines: string[] = []
    const days = (raw?: string) => captureDays(raw, (line) => { lines.push(line) })
    expect([days(), days(''), days('1'), days('30')]).toEqual([7, 7, 1, 30])
    expect(lines).toEqual([])
    expect([days('31'), days('0'), days('2.5'), days('toujours')]).toEqual([7, 7, 7, 7])
    expect(lines).toHaveLength(4)
    const folder = join(mkdtempSync(join(tmpdir(), 'purge-')), 'machine-captures')
    expect(await purgeCaptures(folder, new Date(), 7)).toBe(0)
    await keepCapture(folder, 'trn_a', PNG, new Date(), 30)
    const later = new Date(Date.now() + 8 * 24 * 3_600_000)
    expect(await purgeCaptures(folder, later, 30)).toBe(0)
    expect(await purgeCaptures(folder, later, 7)).toBe(1)
    expect(await readCapture(folder, 'trn_a')).toBeUndefined()
  })
})
