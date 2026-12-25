/**
 * What a run did on its actor's computer, served by reader: the actor reads it
 * whole, with its last capture; anyone else when and which kind, nothing more.
 * Kept apart from the turns and the messages: no other surface can serve it.
 */
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { chmod, mkdir, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStore, runsOf, WorkbenchService } from '../src/core/index.ts'
import type { Message, ServedMachineEntry } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { CAPTURE_DAYS, captureDays, capturesFolder, MAX_MACHINE_ACTIVITY, keepCapture, MAX_CAPTURE_BYTES, noteMachineAction, ownFolder, purgeCaptures, readCapture, takeMachineActivity } from '../src/machine-activity.ts'
import { clearActor, publishActor, readActor } from '../src/machine-tools.ts'
import { TaskScheduler } from '../src/task-runs.ts'
import { TurnScheduler } from '../src/turns.ts'
import type { TurnEngine, TurnInput, TurnOutput } from '../src/turns.ts'
import { sitesFile } from './support/sites.ts'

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
      const body = (raw === '' ? {} : JSON.parse(raw)) as { op?: string; kind?: string }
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
  const inputs: TurnInput[] = []
  const engine: TurnEngine = {
    run: async (input: TurnInput): Promise<TurnOutput> => {
      inputs.push(input)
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
    machines: { baseUrl: await sidecar(), token: 'tok', sitesFile: sitesFile('*.example.org') },
    capturesDir: capturesFolder(dataDir),
  })
  const call = (method: string, path: string, who: string, body?: unknown) =>
    handler({ method, path, authorization: `Bearer ${who}`, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  // As the machine connector does: with the token of the run published when the call started.
  act = async (operation) => {
    // A text typed or a command: refused by the API since 25/12 (lot 1a), but the turns
    // before it hold such entries, still served by reader. Noted as that API noted them.
    const { kind, op } = operation as { kind: 'browser' | 'terminal'; op?: string }
    if (kind === 'terminal' || op === 'fill') {
      noteMachineAction((await readActor())?.missionId ?? '', kind, operation as Record<string, unknown>, {}, new Date().toISOString())
      return undefined
    }
    const token = (await readActor())?.token
    return handler({
      method: 'POST', path: '/me/machine/act', authorization: `Bearer ${actor}`, body: JSON.stringify(operation),
      ...(token === undefined ? {} : { headers: { 'x-mndt-run-token': token } }),
    })
  }
  const agent = await service.createAgent({ handle: 'nav', name: 'Nav', provider: 'p', model: 'm', eurPerMonth: 5 }, owner)
  const channel = await service.createChannel({ title: 'Equipe', members: [actor, viewer], agents: [agent.id] }, owner)
  const posted = (await call('POST', `/channels/${channel.id}/messages`, actor, { text: '@nav va voir' })).body as { message: Message }
  await turns.settled()
  const read = async (who: string): Promise<{ raw: string; message: Message; activity: readonly ServedMachineEntry[] }> => {
    const body = (await call('GET', `/channels/${channel.id}/messages`, who)).body as { messages: Message[] }
    const message = body.messages.find(m => m.id === posted.message.id) as Message
    return { raw: JSON.stringify(body), message, activity: message.turns?.[0]?.machineActivity ?? [] }
  }
  const poll = (since: string, who: string) =>
    handler({ method: 'GET', path: `/channels/${channel.id}/messages`, query: { since }, authorization: `Bearer ${who}` })
  const search = (q: string, who: string) => handler({ method: 'GET', path: '/search', query: { q }, authorization: `Bearer ${who}` })
  return { service, search, dataDir, call, channel, agent, read, poll, inputs, engine, turns, ask: async (text: string) => { await call('POST', `/channels/${channel.id}/messages`, actor, { text }); await turns.settled() } }
}

const BROWSE = [
  { kind: 'browser', op: 'goto', url: 'https://clients.example.org/dossier/orange?jeton=SECRET' },
  { kind: 'browser', op: 'fill', selector: '#pw', text: 'MOT-DE-PASSE' },
  { kind: 'terminal', command: 'cat SECRET-FILE' },
  { kind: 'browser', op: 'screenshot' },
]

describe('a run\'s machine activity, by reader', () => {
  it('the actor reads it whole: the page without its query, the title, the command, the last capture; never the text typed', async () => {
    const b = await bench(BROWSE)
    const { activity, raw, message } = await b.read(actor)
    const turn = message.turns?.[0]
    expect(activity.map(entry => entry.kind)).toEqual(['page', 'type', 'command'])
    expect(activity[0]).toMatchObject({ url: 'https://clients.example.org/dossier/orange', title: 'Dossier SECRET-ORANGE' })
    // The program alone, never its arguments.
    expect(activity[2]).toMatchObject({ command: 'cat', imageUrl: `/channels/${b.channel.id}/messages/${message.id}/turns/${turn?.id ?? ''}/capture` })
    expect(raw).not.toMatch(/MOT-DE-PASSE|jeton|SECRET-FILE|"capture":/)
    expect(JSON.stringify(await b.service.snapshot())).not.toMatch(/MOT-DE-PASSE|jeton|SECRET-FILE/)
    const capture = await b.call('GET', activity[2]?.imageUrl ?? '', actor)
    expect(capture).toMatchObject({ status: 200, file: { contentType: 'image/png', private: true } })
    expect(capture.file?.data.toString()).toBe('a capture')
  })

  it('a viewer of the channel, and its owner, read when and which kinds only, and get no capture', async () => {
    const b = await bench(BROWSE)
    const imageUrl = (await b.read(actor)).activity[2]?.imageUrl ?? ''
    for (const who of [viewer, owner]) {
      const { activity, raw } = await b.read(who)
      expect(activity.map(entry => Object.keys(entry).sort())).toEqual([['at', 'kind'], ['at', 'kind'], ['at', 'kind']])
      expect(activity.map(entry => entry.kind)).toEqual(['page', 'type', 'command'])
      expect(raw).not.toMatch(/clients\.example|dossier|SECRET|imageUrl|capture|"cat"/)
      expect(await b.call('GET', imageUrl, who)).toMatchObject({ status: 404, body: { code: 'no-capture' } })
    }
  })

  it('the cursor\'s page and a deletion serve it by reader too; a deleted message\'s capture is gone, for its actor as well', async () => {
    const b = await bench(BROWSE)
    const { activity, message } = await b.read(actor)
    const since = new Date(0).toISOString()
    const poll = async (who: string) => JSON.stringify((await b.poll(since, who)).body)
    expect(await poll(actor)).toMatch(/dossier.*imageUrl/)
    expect(await poll(viewer)).toContain('machineActivity')
    expect(await poll(viewer)).not.toMatch(/clients\.example|dossier|imageUrl/)
    expect(await readdir(capturesFolder(b.dataDir))).toHaveLength(1)
    await b.call('POST', `/channels/${b.channel.id}/messages/${message.id}/delete`, actor)
    expect(await readdir(capturesFolder(b.dataDir))).toEqual([])
    expect((await b.call('GET', activity[2]?.imageUrl ?? '', actor)).status).toBe(404)
    expect((await b.service.snapshot()).machineActivity).toEqual({})
  })

  it('a turn that did nothing on a computer carries no activity; one that failed to keep its capture is served without it', async () => {
    expect((await (await bench([])).read(actor)).message.turns?.[0]).not.toHaveProperty('machineActivity')
    const { message, activity } = await (await bench(BROWSE, true)).read(actor)
    expect(message.turns?.[0]?.status).toBe('done')
    expect(activity.map(entry => entry.kind)).toEqual(['page', 'type', 'command'])
    expect(JSON.stringify(activity)).not.toContain('imageUrl')
  })
})

describe('no other surface serves it', () => {
  it('neither a turn nor a message carries it in the state; every other route, for the viewer and the owner, and the next turn\'s prompt, say nothing of it', async () => {
    const b = await bench(BROWSE)
    const snapshot = await b.service.snapshot()
    expect(Object.keys(snapshot.machineActivity ?? {})).toHaveLength(1)
    expect(JSON.stringify(snapshot.messages)).not.toMatch(/machineActivity|clients\.example|SECRET/)
    const paths = ['/state', '/events', '/journal', '/search', '/channels', `/channels/${b.channel.id}`, '/agents', '/missions', '/briefs', '/approvals',
      '/schedules', '/me', '/org', '/automations', '/memory', '/members', '/mandates', '/machines', '/machines/members', '/me/machine', '/health']
    for (const who of [viewer, owner]) {
      for (const path of paths) {
        const answer = await b.call('GET', path, who)
        expect([path, /clients\.example|dossier|SECRET|imageUrl/.test(JSON.stringify(answer.body ?? ''))]).toEqual([path, false])
      }
      for (const q of ['orange', 'clients.example', 'cat']) {
        expect(JSON.stringify((await b.search(q, who)).body)).not.toMatch(/clients\.example|dossier|SECRET/)
      }
    }
    await b.ask('@nav et maintenant ?')
    expect(b.inputs.at(-1)?.prompt).toContain('@nav va voir')
    expect(b.inputs.at(-1)?.prompt).not.toMatch(/clients\.example|dossier\/orange|SECRET|machineActivity/)
  })

  it('the run a step\'s tools name is its turn, for every step of a coordinated one', async () => {
    const b = await bench([{ kind: 'browser', op: 'goto', url: 'https://clients.example.org/dossier' }])
    const second = await b.service.createAgent({ handle: 'deux', name: 'Deux', provider: 'p', model: 'autre', eurPerMonth: 5 }, owner)
    await b.call('POST', `/channels/${b.channel.id}/agents`, owner, { add: [second.id] })
    await b.call('POST', `/channels/${b.channel.id}/coordination`, owner, { mode: 'author-verifier', author: b.agent.id, verifier: second.id })
    b.inputs.length = 0
    await b.ask('@nav rédige')
    const turn = ((await b.service.messages(b.channel.id)) as readonly Message[]).flatMap(message => message.turns ?? []).at(-1)
    expect(b.inputs.length).toBeGreaterThan(1)
    expect(new Set(b.inputs.map(input => input.runId))).toEqual(new Set([turn?.id]))
    expect((await b.service.snapshot()).machineActivity?.[turn?.id ?? '']?.entries.length).toBe(b.inputs.length)
  })

  it('a scheduled run\'s shows on its message, by reader too, its capture included', async () => {
    const b = await bench(BROWSE)
    let clock = new Date()
    const tasks = new TaskScheduler({
      service: b.service, engine: b.engine, prices: { 'p/*': { input: 0, output: 0 } }, dataDir: b.dataDir, timeZone: 'Indian/Reunion',
      warn: () => undefined, now: () => clock,
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: actor, role: 'operator' }] }) },
    })
    const card = await b.service.requestApproval({
      kind: 'propose_schedule', title: 'Tâche', requestedBy: actor, channelId: b.channel.id, requestedByAgent: { id: b.agent.id, handle: 'nav' },
      scheduleProposal: {
        title: 'Veille', instructions: 'Va voir.', cadence: { every: 'day', at: '08:00' }, agentId: b.agent.id,
        destination: { kind: 'channel', channelId: b.channel.id }, eurPerRun: 0.4,
      },
    })
    await b.service.approveScheduleProposal(card.id, owner)
    const next = new Date(Date.now() + 36 * 3_600_000)
    clock = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate(), 4, 2))
    await tasks.tick()
    await tasks.settled()
    const ranOf = async (who: string) => {
      const body = (await b.call('GET', `/channels/${b.channel.id}/messages`, who)).body as { messages: Message[] }
      return body.messages.find(message => message.mission?.kind === 'scheduled')?.mission?.machineActivity ?? []
    }
    const own = await ranOf(actor)
    expect(own.map(entry => entry.kind)).toEqual(['page', 'type', 'command'])
    expect((await b.call('GET', own[2]?.imageUrl ?? '', actor)).status).toBe(200)
    for (const who of [viewer, owner]) {
      expect((await ranOf(who)).map(entry => Object.keys(entry).sort())).toEqual([['at', 'kind'], ['at', 'kind'], ['at', 'kind']])
      expect((await b.call('GET', own[2]?.imageUrl ?? '', who)).status).toBe(404)
    }
    // Whose computer it was, with the activity and only with it.
    const missionOf = async () => ((await b.call('GET', `/channels/${b.channel.id}/messages`, viewer)).body as { messages: Message[] }).messages
      .find(message => message.mission?.kind === 'scheduled')
    expect((await missionOf())?.mission).toMatchObject({ actor, machineActivity: expect.any(Array) })
    // Forgotten: neither any more; and nothing of it was stored on the message.
    expect((await b.service.snapshot()).messages?.find(message => message.mission?.kind === 'scheduled')?.mission).not.toHaveProperty('actor')
    expect(await b.service.purgeMachineActivity(new Date(Date.now() + 8 * 24 * 3_600_000).toISOString())).toBe(2)
    expect((await missionOf())?.mission).not.toHaveProperty('actor')
    expect((await missionOf())?.mission).not.toHaveProperty('machineActivity')
  })

  it('an activity of 8 days is forgotten, one of 6 is kept; both counted', async () => {
    const service = new WorkbenchService({ store: new MemoryStore() })
    const ago = (days: number) => new Date(Date.now() - days * 24 * 3_600_000).toISOString()
    for (const days of [8, 6]) {
      await service.recordMachineActivity(`run_${days}`, { actor, channelId: 'chn_1', entries: [{ at: ago(9), kind: 'page' }, { at: ago(days), kind: 'click' }] })
    }
    expect(await service.purgeMachineActivity(ago(7))).toBe(1)
    expect(Object.keys((await service.snapshot()).machineActivity ?? {})).toEqual(['run_6'])
    expect(await service.purgeMachineActivity(ago(7))).toBe(0)
  })

  it('a message shows its turns\' runs and the task\'s run it reports, never a mission\'s: what its deletion drops', () => {
    const message = (fields: object): Message => ({ id: 'm', channelId: 'c', ...fields }) as unknown as Message
    expect(runsOf(message({ turns: [{ id: 'trn_1' }, { id: 'trn_2' }] }))).toEqual(['trn_1', 'trn_2'])
    expect(runsOf(message({ mission: { id: 'run_1', kind: 'scheduled' } }))).toEqual(['run_1'])
    expect(runsOf(message({ mission: { id: 'msn_1', kind: 'briefing' } }))).toEqual([])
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

  it('a command is its program alone: no argument, no assignment, no path', () => {
    for (const command of ['git clone https://u:SECRET@h/x', 'TOKEN=SECRET curl h', '/home/user/SECRET/x', 'python3', '  npm  run x', '"SECRET" x', '']) {
      noteMachineAction('run-cmd', 'terminal', { command }, {}, 'a')
    }
    const { entries } = takeMachineActivity('run-cmd')
    expect(entries.map(entry => entry.command)).toEqual(['git', undefined, undefined, 'python3', 'npm', undefined, undefined])
  })

  it('a page on a name without a dot is not kept, nor its title', () => {
    noteMachineAction('run-int', 'browser', { op: 'goto' }, { url: 'http://intranet/paie', title: 'Paie' }, 'a')
    expect(takeMachineActivity('run-int').entries).toEqual([{ at: 'a', kind: 'page' }])
  })

  it('a capture is a new file of its owner\'s alone, never through a link, never over another, never too large; the folder\'s mode is set again', async () => {
    const folder = join(mkdtempSync(join(tmpdir(), 'keep-')), 'machine-captures')
    await mkdir(folder, { mode: 0o755 })
    await chmod(folder, 0o755)
    await keepCapture(folder, 'trn_old', PNG, new Date())
    expect((await stat(folder)).mode & 0o777).toBe(0o700)
    const past = new Date(Date.now() - CAPTURE_DAYS * 24 * 3_600_000 - 60_000)
    await utimes(join(folder, 'trn_old.png'), past, past)
    await writeFile(join(folder, 'other.txt'), 'kept')
    expect(await keepCapture(folder, 'trn_new', PNG, new Date())).toBe(1)
    expect((await readdir(folder)).sort()).toEqual(['other.txt', 'trn_new.png'])
    expect((await stat(join(folder, 'trn_new.png'))).mode & 0o777).toBe(0o600)
    await expect(keepCapture(folder, 'trn_new', PNG, new Date())).rejects.toThrow('EEXIST')
    const outside = join(mkdtempSync(join(tmpdir(), 'out-')), 'secret')
    await writeFile(outside, 'secret')
    await symlink(outside, join(folder, 'trn_link.png'))
    await expect(keepCapture(folder, 'trn_link', PNG, new Date())).rejects.toThrow('EEXIST')
    expect(await readCapture(folder, 'trn_link')).toBeUndefined()
    await expect(keepCapture(folder, 'trn_big', Buffer.alloc(MAX_CAPTURE_BYTES + 1).toString('base64'), new Date())).rejects.toThrow('largest size')
    await expect(keepCapture(folder, '../x', PNG, new Date())).rejects.toThrow()
    expect(await readCapture(folder, '../other')).toBeUndefined()
    const linked = join(mkdtempSync(join(tmpdir(), 'linked-')), 'machine-captures')
    await symlink(folder, linked)
    await expect(ownFolder(linked)).rejects.toThrow()
  })

  it('a purge meets a capture dropped meanwhile: nothing fails', async () => {
    const folder = join(mkdtempSync(join(tmpdir(), 'race-')), 'machine-captures')
    for (let n = 0; n < 40; n += 1) await keepCapture(folder, `trn_${n}`, PNG, new Date())
    const later = new Date(Date.now() + 8 * 24 * 3_600_000)
    const [first, second] = await Promise.all([purgeCaptures(folder, later, 7), purgeCaptures(folder, later, 7)])
    expect(first + second).toBeGreaterThanOrEqual(40)
    expect(await readdir(folder)).toEqual([])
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
