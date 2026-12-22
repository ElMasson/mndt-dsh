/**
 * A turn's trace (contract « traces », 23/12): kept one file per turn, never in
 * state.json; each step carries its origins, and is served to a reader only when
 * every origin is readable by them now. One test per reading rule, each failing
 * when the rule is broken.
 */
import { lstat, mkdtemp, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import type { Message, PriceGrid, TurnMemory } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { TurnScheduler } from '../src/turns.ts'
import type { TurnInput, TurnOutput } from '../src/turns.ts'
import { MASKED } from '../src/connections/mask.ts'
import {
  purgeTraces, readTrace, REASONING_CHARS, servedTrace, TRACE_MAX_BYTES, TRACE_MAX_STEPS, tracesFolder, TurnTrace, writeTrace,
} from '../src/traces.ts'
import type { StoredStep, StoredTrace, TraceAccess, TraceOrigin } from '../src/traces.ts'

const actor = 'duke@datanalysis.re'
const member = 'smarion@datanalysis.re'
const other = 'jadmin@datanalysis.re'
const CHANNEL = 'chn_a'
const at = '2026-12-23T08:00:00.000Z'

const folders: string[] = []
afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }) })
const scratch = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), 'mndt-traces-'))
  folders.push(folder)
  return folder
}

/** A trace of one step per origin given, each with that origin alone. */
function traceOf(...origins: TraceOrigin[][]): StoredTrace {
  return {
    v: 1, turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at, finishedAt: at,
    steps: origins.map((list, index): StoredStep => ({ id: `s${index + 1}`, part: 'answer', type: 'reasoning', at, origins: list, text: `texte ${index + 1}` })),
  }
}

/** The rights of a reader: member of the channels given, of that role, reading those notes. */
function accessOf(reader: string, options: Partial<Omit<TraceAccess, 'reader'>> & { channels?: string[]; deleted?: string[] } = {}): TraceAccess {
  const channels = options.channels ?? [CHANNEL]
  return {
    reader,
    role: options.role,
    member: options.member ?? (id => channels.includes(id)),
    messageKept: options.messageKept ?? ((_channel, id) => !(options.deleted ?? []).includes(id)),
    notes: options.notes ?? new Map(),
    ...(options.label === undefined ? {} : { label: options.label }),
  }
}

const turn = { id: 'trn_1', status: 'done', startedAt: at, finishedAt: at }

/**
 * @param api - the API under test. @returns a caller as a person: the path's query split off, the body as JSON.
 */
function callerOf(api: ReturnType<typeof createMndtApi>) {
  return async (who: string, method: string, path: string, body?: unknown) => {
    const [bare, search] = path.split('?')
    const query = Object.fromEntries(new URLSearchParams(search ?? ''))
    const answer = await api({
      method, path: bare ?? path, ...(search === undefined ? {} : { query }),
      authorization: `Bearer ${who}`, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: answer.status, body: answer.body as Record<string, unknown> }
  }
}
/** @returns which steps the reader sees (true) or not (false). */
const seen = (trace: StoredTrace, access: TraceAccess): boolean[] =>
  servedTrace(trace, turn, access).steps.map(step => !('masked' in step))

describe('the reading rules, each with the rights of the moment', () => {
  it('a connector of the space: a member of the turn\'s channel now, never someone who left it', () => {
    const trace = traceOf([{ kind: 'connector', server: 'dolibarr', account: 'space' }])
    expect(seen(trace, accessOf(member))).toEqual([true])
    expect(seen(trace, accessOf(member, { channels: [] }))).toEqual([false])
  })

  it('a personal connection: its person alone, not another member, not the owner', () => {
    const trace = traceOf([{ kind: 'connector', server: 'qonto', account: { person: actor } }])
    expect(seen(trace, accessOf(actor))).toEqual([true])
    expect(seen(trace, accessOf(member, { role: 'admin' }))).toEqual([false])
    expect(seen(trace, accessOf(other, { role: 'owner' }))).toEqual([false])
  })

  it('« Mon ordinateur »: its person alone', () => {
    const trace = traceOf([{ kind: 'machine', person: actor }])
    expect(seen(trace, accessOf(actor))).toEqual([true])
    expect(seen(trace, accessOf(member))).toEqual([false])
  })

  it('a channel: its members now', () => {
    const trace = traceOf([{ kind: 'channel', channelId: 'chn_b' }])
    expect(seen(trace, accessOf(member, { channels: [CHANNEL, 'chn_b'] }))).toEqual([true])
    expect(seen(trace, accessOf(member, { channels: [CHANNEL] }))).toEqual([false])
  })

  it('a message of the history: hidden once it is deleted, for every reader', () => {
    const trace = traceOf([{ kind: 'message', channelId: CHANNEL, messageId: 'msg_1' }])
    expect(seen(trace, accessOf(member))).toEqual([true])
    expect(seen(trace, accessOf(member, { deleted: ['msg_1'] }))).toEqual([false])
    expect(seen(trace, accessOf(actor, { deleted: ['msg_1'] }))).toEqual([false])
  })

  it('a note: readable now through the base; erased or moved (absent from the base\'s answer), masked for all, its author too', () => {
    const trace: StoredTrace = { ...traceOf(), steps: [{ id: 's1', part: 'answer', type: 'memory', at, origins: [{ kind: 'memory', noteId: 'mem_1' }] }] }
    const notes = new Map([['mem_1', { kind: 'fact', scope: 'group', text: 'texte actuel' }]])
    const shown = servedTrace(trace, turn, accessOf(member, { notes })).steps[0] as Record<string, unknown>
    expect(shown.note).toEqual({ kind: 'fact', scope: 'group', text: 'texte actuel' })
    expect(seen(trace, accessOf(member))).toEqual([false])
    expect(seen(trace, accessOf(actor))).toEqual([false])
  })

  it('an unknown origin: the turn\'s actor alone', () => {
    const trace = traceOf([{ kind: 'actor' }])
    expect(seen(trace, accessOf(actor))).toEqual([true])
    expect(seen(trace, accessOf(member, { role: 'owner' }))).toEqual([false])
  })

  it('a role asked: the reader\'s at least equal; lower or none, masked', () => {
    const trace = traceOf([{ kind: 'channel', channelId: CHANNEL, minRole: 'operator' }])
    expect(seen(trace, accessOf(member, { role: 'operator' }))).toEqual([true])
    expect(seen(trace, accessOf(member, { role: 'admin' }))).toEqual([true])
    expect(seen(trace, accessOf(member, { role: 'viewer' }))).toEqual([false])
    expect(seen(trace, accessOf(member, { role: undefined }))).toEqual([false])
  })

  it('every origin of a step, never one: a step that read a note and a channel needs both', () => {
    const trace = traceOf([{ kind: 'channel', channelId: CHANNEL }, { kind: 'memory', noteId: 'mem_1' }])
    const notes = new Map([['mem_1', { kind: 'fact', scope: 'group', text: 't' }]])
    expect(seen(trace, accessOf(member, { notes }))).toEqual([true])
    expect(seen(trace, accessOf(member))).toEqual([false])
    expect(seen(trace, accessOf(member, { notes, channels: [] }))).toEqual([false])
  })

  it('a masked step keeps no label, no tool, no text: only its place', () => {
    const trace: StoredTrace = { ...traceOf(), steps: [{ id: 's1', part: 'answer', type: 'tool-call', at, durationMs: 12, origins: [{ kind: 'actor' }], server: 'qonto', tool: 'list_transactions', arguments: '{"a":1}', result: 'secret' }] }
    const step = servedTrace(trace, turn, accessOf(member)).steps[0]
    expect(step).toEqual({ id: 's1', part: 'answer', type: 'tool-call', at, durationMs: 12, masked: true, code: 'step-restricted' })
  })

  it('a step whose masking failed: masked for every reader, its actor too', () => {
    const trace: StoredTrace = { ...traceOf(), steps: [{ id: 's1', part: 'answer', type: 'reasoning', at, origins: [], secretCheck: 'failed' }] }
    expect(servedTrace(trace, turn, accessOf(actor)).steps[0]).toMatchObject({ masked: true, code: 'step-unchecked' })
  })

  it('the labels are the core\'s, in French, never an engine\'s name', () => {
    const trace: StoredTrace = {
      ...traceOf(), steps: [
        { id: 's1', part: 'answer', type: 'reasoning', at, origins: [], text: 'x' },
        { id: 's2', part: 'answer', type: 'tool-call', at, origins: [], server: 'qonto', tool: 'list_transactions', arguments: '{}', result: 'r' },
        { id: 's3', part: 'answer', type: 'compaction', at, origins: [] },
        { id: 's4', part: 'answer', type: 'subagent', at, origins: [] },
      ],
    }
    const steps = servedTrace(trace, turn, accessOf(actor, { label: server => (server === 'qonto' ? 'Qonto' : undefined) })).steps as readonly Record<string, unknown>[]
    expect(steps.map(step => step.label)).toEqual(['Réflexion', 'Qonto : list_transactions', 'Contexte résumé', 'Sous-agent'])
    expect(JSON.stringify(steps)).not.toMatch(/mcp__|dsh|deepseek|DeepSeek/)
  })

  it('no trace kept: said, and said expired when its count is in the state and its days are past', () => {
    expect(servedTrace(undefined, { ...turn }, accessOf(actor))).toMatchObject({ kept: false, code: 'trace-none', steps: [] })
    expect(servedTrace(undefined, { ...turn, finishedAt: '2026-10-01T00:00:00.000Z', traceSteps: 3 }, accessOf(actor), new Date(at)))
      .toMatchObject({ kept: false, code: 'trace-expired' })
  })
})

describe('the capture: origins inherited, secrets masked, bounds', () => {
  const event = (type: string, data: unknown) => ({ type, data })
  const main = { id: 'sess', child: false }
  const think = (text: string) => event('assistant/message', { message: { content: [{ type: 'reasoning', text }] } })
  const callTool = (id: string, name: string, args = '{}') => event('assistant/message', { message: { content: [{ type: 'tool-call', id, name, arguments: args }] } })
  const result = (id: string, text: string) => event('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text }] } })

  it('a reasoning after a personal connection\'s result carries it: the other members do not read it', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [])
    trace.read([{ kind: 'channel', channelId: CHANNEL }])
    const listen = trace.listener('answer', ['qonto', 'dolibarr'])
    listen(think('je commence'), main)
    listen(callTool('c1', 'mcp__qonto__list_transactions'), main)
    listen(result('c1', '12 transactions'), main)
    listen(think('la banque dit 12'), main)
    const kept = trace.finish(at)
    expect(seen(kept, accessOf(member))).toEqual([true, false, false])
    expect(seen(kept, accessOf(actor))).toEqual([true, true, true])
  })

  it('a tool call after a restricted read is masked for its arguments too, its own connector being the space\'s', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [])
    const listen = trace.listener('answer', ['qonto', 'dolibarr'])
    listen(callTool('c1', 'mcp__qonto__list_transactions'), main)
    listen(result('c1', 'solde 1 200'), main)
    listen(callTool('c2', 'mcp__dolibarr__search', '{"q":"solde 1 200"}'), main)
    listen(result('c2', 'ok'), main)
    expect(seen(trace.finish(at), accessOf(member))).toEqual([false, false])
  })

  it('a note read by the prompt: its text never kept, and every later step masked once it is erased or moved', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [])
    trace.notes(['mem_1'], 'answer')
    const listen = trace.listener('answer', ['dolibarr'])
    listen(think('la note dit que le client paie à 60 jours'), main)
    listen(callTool('c1', 'mcp__dolibarr__search', '{"q":"60 jours"}'), main)
    listen(result('c1', 'ok'), main)
    const kept = trace.finish(at)
    expect(JSON.stringify(kept)).not.toContain('texte de la note')
    const notes = new Map([['mem_1', { kind: 'fact', scope: 'group', text: 'texte de la note' }]])
    expect(seen(kept, accessOf(member, { notes }))).toEqual([true, true, true])
    expect(seen(kept, accessOf(member))).toEqual([false, false, false])
    expect(seen(kept, accessOf(actor))).toEqual([false, false, false])
  })

  it('a message of the history deleted: the steps after it no longer show it', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [])
    trace.read([{ kind: 'message', channelId: CHANNEL, messageId: 'msg_old' }])
    trace.listener('answer', [])(think('le message d’avant disait…'), main)
    const kept = trace.finish(at)
    expect(seen(kept, accessOf(member))).toEqual([true])
    expect(seen(kept, accessOf(member, { deleted: ['msg_old'] }))).toEqual([false])
  })

  it('a tool of a server the call was not given: its actor alone', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [])
    const listen = trace.listener('answer', ['dolibarr'])
    listen(callTool('c1', 'mcp__swing__search'), main)
    expect(seen(trace.finish(at), accessOf(member))).toEqual([false])
  })

  it('the actor\'s own key masked in the reasoning, the arguments and the result, before anything is kept', () => {
    const key = 'qk_Zz9yXw8VuT7sR6qP5oN4mL3kJ2iH1gF0'
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [key])
    const listen = trace.listener('answer', ['qonto'])
    listen(think(`la clé ${key}`), main)
    listen(callTool('c1', 'mcp__qonto__list_transactions', JSON.stringify({ key })), main)
    listen(result('c1', `echo ${key}`), main)
    const kept = JSON.stringify(trace.finish(at))
    expect(kept).not.toContain(key)
    expect(kept).toContain(MASKED)
  })

  it('the keys unread: no content kept at all, every step masked for every reader', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, undefined)
    const listen = trace.listener('answer', ['qonto'])
    listen(think('un secret peut-être'), main)
    listen(callTool('c1', 'mcp__qonto__list_transactions', '{"x":1}'), main)
    listen(result('c1', 'résultat'), main)
    const kept = trace.finish(at)
    expect(JSON.stringify(kept)).not.toMatch(/secret peut-être|résultat|"x"/)
    expect(servedTrace(kept, turn, accessOf(actor)).steps.every(step => 'masked' in step && step.code === 'step-unchecked')).toBe(true)
  })

  it('bounded: 200 steps then « steps », a long reasoning cut and said', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [])
    const listen = trace.listener('answer', [])
    listen(think('x'.repeat(REASONING_CHARS + 50)), main)
    for (let index = 0; index < TRACE_MAX_STEPS + 10; index += 1) listen(think(`pensée ${index}`), main)
    const kept = trace.finish(at)
    expect(kept.steps).toHaveLength(TRACE_MAX_STEPS)
    expect(kept.truncated).toBe('steps')
    expect(kept.steps[0]).toMatchObject({ textTruncated: true })
    expect(kept.steps[0]?.text).toHaveLength(REASONING_CHARS)
  })

  it('bounded: 256 KiB a turn, then « bytes »', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [])
    const listen = trace.listener('answer', [])
    for (let index = 0; index < 60; index += 1) listen(think(`${index} ${'y'.repeat(7000)}`), main)
    const kept = trace.finish(at)
    expect(kept.truncated).toBe('bytes')
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(TRACE_MAX_BYTES)
  })

  it('a sub-agent\'s steps run under its step, which carries everything seen before it', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [])
    trace.read([{ kind: 'actor' }])
    const listen = trace.listener('answer', [])
    listen(think('fils'), { id: 'child', child: true })
    const kept = trace.finish(at)
    expect(kept.steps.map(step => [step.type, step.parent])).toEqual([['subagent', undefined], ['reasoning', 's1']])
    expect(seen(kept, accessOf(member))).toEqual([false, false])
  })

  it('a running tool call is the current step; served masked when restricted', () => {
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [], () => new Date(at))
    trace.listener('answer', ['qonto'])(callTool('c1', 'mcp__qonto__list_transactions'), main)
    const live = trace.snapshot()
    const later = new Date(Date.parse(at) + 3000)
    expect(servedTrace(live, { ...turn, status: 'running' }, accessOf(actor), later).current).toMatchObject({ type: 'tool-call', sinceMs: 3000, code: 'tool' })
    expect(servedTrace(live, { ...turn, status: 'running' }, accessOf(member), later).current).toEqual({ type: 'tool-call', sinceMs: 3000, masked: true, code: 'step-restricted' })
  })
})

describe('the store: one file per turn, under /state/traces only', () => {
  it('written whole, folders 700 and file 600, nothing left beside it', async () => {
    const folder = join(await scratch(), 'traces')
    await writeTrace(folder, traceOf([]))
    expect(((await lstat(folder)).mode & 0o777).toString(8)).toBe('700')
    expect(((await lstat(join(folder, CHANNEL))).mode & 0o777).toString(8)).toBe('700')
    expect(((await lstat(join(folder, CHANNEL, 'trn_1.json'))).mode & 0o777).toString(8)).toBe('600')
    expect(await readdir(join(folder, CHANNEL))).toEqual(['trn_1.json'])
    expect((await readTrace(folder, CHANNEL, 'trn_1'))?.turnId).toBe('trn_1')
  })

  it('an id that is not one makes no path: refused on write, nothing read', async () => {
    const root = await scratch()
    const folder = join(root, 'traces')
    await expect(writeTrace(folder, { ...traceOf([]), channelId: '../etc' })).rejects.toThrow()
    await expect(writeTrace(folder, { ...traceOf([]), turnId: 'a/b' })).rejects.toThrow()
    await writeFile(join(root, 'outside.json'), '{}')
    expect(await readTrace(folder, '..', 'outside')).toBeUndefined()
  })

  it('never read through a link', async () => {
    const root = await scratch()
    const folder = join(root, 'traces')
    await mkdir(join(folder, CHANNEL), { recursive: true })
    await writeFile(join(root, 'elsewhere.json'), JSON.stringify(traceOf([])))
    await symlink(join(root, 'elsewhere.json'), join(folder, CHANNEL, 'trn_1.json'))
    expect(await readTrace(folder, CHANNEL, 'trn_1')).toBeUndefined()
  })

  it('the purge counts before and after, drops past 30 days only, and touches nothing outside its folder', async () => {
    const root = await scratch()
    const folder = join(root, 'traces')
    await writeTrace(folder, traceOf([]))
    await writeTrace(folder, { ...traceOf([]), turnId: 'trn_old' })
    const old = new Date('2026-10-01T00:00:00.000Z')
    await utimes(join(folder, CHANNEL, 'trn_old.json'), old, old)
    // Outside, old too, and reached through a link: never dropped.
    await mkdir(join(root, 'other'))
    await writeFile(join(root, 'other', 'x.json'), '{}')
    await utimes(join(root, 'other', 'x.json'), old, old)
    await symlink(join(root, 'other'), join(folder, 'chn_link'))
    expect(await purgeTraces(folder, new Date(at))).toEqual({ before: 2, after: 1, dropped: 1 })
    expect(await readdir(join(folder, CHANNEL))).toEqual(['trn_1.json'])
    expect(await readdir(join(root, 'other'))).toEqual(['x.json'])
  })
})

describe('through the API and the scheduler', () => {
  const prices: PriceGrid = { 'route-a/*': { input: 1, output: 2 } }
  const noMissions = { run: async () => ({ title: 't', markdown: 'm', sources: [] }) }

  /** An engine that reasons, reads the actor's Qonto and the space's Dolibarr, then answers. */
  const tracing = async (input: TurnInput): Promise<TurnOutput> => {
    const main = { id: input.turnId, child: false }
    input.trace?.({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'je regarde la banque' }, { type: 'tool-call', id: 'c1', name: 'mcp__dolibarr__search', arguments: '{}' }] } } }, main)
    input.trace?.({ type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'facture 42' }] } } }, main)
    input.trace?.({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c2', name: 'mcp__qonto__list_transactions', arguments: '{}' }] } } }, main)
    input.trace?.({ type: 'tool/result', data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'solde personnel' }] } } }, main)
    input.trace?.({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'raisonnement privé' }] } } }, main)
    return { text: 'voilà' }
  }

  async function bench(options: { dataDir?: string; memory?: TurnMemory; noteText?: () => string | undefined } = {}) {
    const dataDir = options.dataDir ?? await scratch()
    const warned: string[] = []
    const service = new WorkbenchService({ store: new MemoryStore() })
    const turns = new TurnScheduler({
      service, engine: { run: tracing }, prices, dataDir, warn: (line) => { warned.push(line) },
      ...(options.memory === undefined ? {} : { memory: async () => options.memory as TurnMemory }),
    })
    const memory = options.noteText === undefined ? undefined : {
      ready: () => ({ note: async (_reader: unknown, id: string) => {
        const text = options.noteText?.()
        return id === 'mem_1' && text !== undefined ? { id, kind: 'fact', scope: { kind: 'group', id: 'x' }, text, createdBy: actor, createdAt: at } : undefined
      } }),
      readerFor: (identity: string) => ({ actor: identity }),
      status: () => ({ ok: true }),
    }
    const api = createMndtApi({
      service, runner: noMissions, turns, tracesDir: tracesFolder(dataDir),
      identity: { tokens: { actor: { user: actor }, member: { user: member }, other: { user: other } } },
      grants: { grants: async () => ({ ok: true, grants: [{ subject: actor, role: 'admin' }, { subject: member, role: 'viewer' }, { subject: other, role: 'owner' }] }) },
      ...(memory === undefined ? {} : { memory: memory as never }),
    })
    const call = callerOf(api)
    const agent = ((await call('actor', 'POST', '/agents', { handle: 'alpha', name: 'alpha', provider: 'route-a', model: 'm', eurPerMonth: 5, connectors: ['qonto', 'dolibarr'] })).body.agent as { id: string }).id
    const channel = ((await call('actor', 'POST', '/channels', { name: 'compta', agents: [agent], members: [member], connectors: ['qonto', 'dolibarr'] })).body.channel as { id: string }).id
    return { service, turns, call, channel, dataDir, warned }
  }

  it('the trace is a file of its own; the state learns its count only; each reader gets what they may read now', async () => {
    const { service, turns, call, channel, dataDir } = await bench()
    const posted = (await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })).body.message as Message
    await turns.settled()
    const done = ((await call('actor', 'GET', `/channels/${channel}/messages`)).body.messages as Message[]).find(message => message.id === posted.id)
    const turnId = done?.turns?.[0]?.id ?? ''
    expect(done?.turns?.[0]).toMatchObject({ status: 'done', traceSteps: 4 })
    const state = JSON.stringify(await service.snapshot())
    expect(state).not.toMatch(/raisonnement privé|solde personnel|je regarde la banque/)
    const file = await readFile(join(dataDir, 'traces', channel, `${turnId}.json`), 'utf8')
    expect(file).toContain('raisonnement privé')
    const path = `/channels/${channel}/messages/${posted.id}/turns/${turnId}/trace`
    const mine = (await call('actor', 'GET', path)).body as { steps: Record<string, unknown>[] }
    expect(mine.steps.map(step => 'masked' in step)).toEqual([false, false, false, false])
    const theirs = (await call('member', 'GET', path)).body as { steps: Record<string, unknown>[] }
    // The space's Dolibarr and what came before it: theirs; the actor's Qonto and all after it: masked.
    expect(theirs.steps.map(step => 'masked' in step)).toEqual([false, false, true, true])
    expect(JSON.stringify(theirs)).not.toMatch(/solde personnel|raisonnement privé/)
  })

  it('no way round for the owner: not a member, 404; a member removed since, 404', async () => {
    const { turns, call, channel } = await bench()
    const posted = (await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })).body.message as Message
    await turns.settled()
    const turnId = (((await call('actor', 'GET', `/channels/${channel}/messages`)).body.messages as Message[]).find(message => message.id === posted.id)?.turns?.[0]?.id) ?? ''
    const path = `/channels/${channel}/messages/${posted.id}/turns/${turnId}/trace`
    expect((await call('other', 'GET', path)).status).toBe(404)
    await call('actor', 'POST', `/channels/${channel}/members`, { remove: [member] })
    expect((await call('member', 'GET', path)).status).toBe(404)
    expect((await call('actor', 'GET', `/channels/${channel}/messages/${posted.id}/turns/trn_nope/trace`)).body).toMatchObject({ code: 'trace-not-found' })
  })

  it('a note erased after the turn: the memory step and every step after it masked, its text read from the base, never the trace', async () => {
    let text: string | undefined = 'le client paie à 60 jours'
    const { turns, call, channel } = await bench({ memory: { notes: [{ id: 'mem_1', kind: 'fact', scope: 'group', text: 'copie du tour' }] }, noteText: () => text })
    const posted = (await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })).body.message as Message
    await turns.settled()
    const turnId = (((await call('actor', 'GET', `/channels/${channel}/messages`)).body.messages as Message[]).find(message => message.id === posted.id)?.turns?.[0]?.id) ?? ''
    const path = `/channels/${channel}/messages/${posted.id}/turns/${turnId}/trace`
    const before = (await call('member', 'GET', path)).body as { steps: Record<string, unknown>[] }
    expect(before.steps[0]).toMatchObject({ type: 'memory', note: { text: 'le client paie à 60 jours' } })
    expect(before.steps.map(step => 'masked' in step)).toEqual([false, false, false, true, true])
    text = undefined
    const after = (await call('actor', 'GET', path)).body as { steps: Record<string, unknown>[] }
    expect(after.steps.every(step => 'masked' in step)).toBe(true)
  })

  it('a trace that cannot be written never fails the turn: said without content', async () => {
    const root = await scratch()
    // The data root's traces folder is a file: the write fails.
    await writeFile(join(root, 'traces'), 'not a folder')
    const { turns, call, channel, warned } = await bench({ dataDir: root })
    const posted = (await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })).body.message as Message
    await turns.settled()
    const done = ((await call('actor', 'GET', `/channels/${channel}/messages`)).body.messages as Message[]).find(message => message.id === posted.id)
    expect(done?.turns?.[0]?.status).toBe('done')
    expect(done?.turns?.[0]?.traceSteps).toBeUndefined()
    expect(warned.join('\n')).toMatch(/trace of turn .* not kept/)
    expect(warned.join('\n')).not.toMatch(/raisonnement privé|solde personnel/)
  })

  it('a deleted message takes its turns\' traces with it', async () => {
    const { turns, call, channel, dataDir } = await bench()
    const posted = (await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })).body.message as Message
    await turns.settled()
    expect(await readdir(join(dataDir, 'traces', channel))).toHaveLength(1)
    await call('actor', 'POST', `/channels/${channel}/messages/${posted.id}/delete`)
    expect(await readdir(join(dataDir, 'traces', channel))).toHaveLength(0)
  })
})

describe('GET messages?before: the history past the last 200', () => {
  it('the messages strictly before one, in order, with « more »; the same reading as the page', async () => {
    const service = new WorkbenchService({ store: new MemoryStore() })
    const api = createMndtApi({
      service, runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: { tokens: { actor: { user: actor }, out: { user: other } } },
      grants: { grants: async () => ({ ok: true, grants: [{ subject: actor, role: 'admin' }, { subject: other, role: 'owner' }] }) },
    })
    const call = callerOf(api)
    const channel = ((await call('actor', 'POST', '/channels', { name: 'long', agents: [], members: [] })).body.channel as { id: string }).id
    const ids: string[] = []
    for (let index = 0; index < 250; index += 1) ids.push(((await call('actor', 'POST', `/channels/${channel}/messages`, { text: `m${index}` })).body.message as Message).id)
    const page = (await call('actor', 'GET', `/channels/${channel}/messages?before=${ids[60]}&limit=50`)).body as { messages: Message[]; more: boolean }
    expect(page.messages.map(message => message.text)).toEqual(Array.from({ length: 50 }, (_, index) => `m${index + 10}`))
    expect(page.more).toBe(true)
    const first = (await call('actor', 'GET', `/channels/${channel}/messages?before=${ids[5]}`)).body as { messages: Message[]; more: boolean }
    expect(first.messages).toHaveLength(5)
    expect(first.more).toBe(false)
    expect((await call('actor', 'GET', `/channels/${channel}/messages?before=${ids[5]}&limit=0`)).body).toMatchObject({ code: 'bad-limit' })
    expect((await call('actor', 'GET', `/channels/${channel}/messages?before=${ids[5]}&limit=201`)).body).toMatchObject({ code: 'bad-limit' })
    expect((await call('actor', 'GET', `/channels/${channel}/messages?before=${ids[5]}&since=${at}`)).body).toMatchObject({ code: 'bad-cursor' })
    expect((await call('actor', 'GET', `/channels/${channel}/messages?before=msg_none`)).status).toBe(404)
    expect((await call('out', 'GET', `/channels/${channel}/messages?before=${ids[5]}`)).status).toBe(404)
  })
})
