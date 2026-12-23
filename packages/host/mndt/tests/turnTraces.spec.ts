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
import { MemoryStore, servedMessage, WorkbenchService } from '../src/core/index.ts'
import type { Message, PriceGrid, TurnMemory } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'
import { TurnScheduler, TurnStopped } from '../src/turns.ts'
import type { TurnInput, TurnOutput } from '../src/turns.ts'
import { MASKED } from '../src/connections/mask.ts'
import {
  connectorOrigin, hiddenCounts, purgeTraces, readTrace, reasoningKinds, REFLECTION_CHARS, servedTrace,
  TRACE_MAX_BYTES, TRACE_MAX_STEPS, tracesFolder, TurnTrace, writeTrace,
} from '../src/traces.ts'
import { knownSecrets } from '../src/gateway.ts'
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

/** The space's own accounts in these tests: Dolibarr alone, mounted for the space. */
const spaceServer = (server: string): boolean => server === 'dolibarr'
/** @returns a turn's trace in channel A, for the actor, Dolibarr being the space's. */
const traceFor = (known: readonly string[] | undefined, now: () => Date = () => new Date()): TurnTrace =>
  new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, known, now, spaceServer)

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

  it('a masked step keeps its id, « masked » and its code only: no part, type, time, duration, label, tool nor text', () => {
    const trace: StoredTrace = { ...traceOf(), steps: [{ id: 's1', part: 'answer', type: 'tool-call', at, durationMs: 12, origins: [{ kind: 'actor' }], server: 'qonto', tool: 'list_transactions', arguments: '{"a":1}', result: 'secret' }] }
    const step = servedTrace(trace, turn, accessOf(member)).steps[0]
    expect(step).toEqual({ id: 's1', masked: true, code: 'step-restricted' })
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
        { id: 's4', part: 'answer', type: 'call', at, origins: [] },
        { id: 's5', part: 'verifier', type: 'call', at, origins: [] },
        { id: 's6', part: 'revision', type: 'call', at, origins: [] },
        { id: 's7', part: 'answer', type: 'subagent', parent: 's4', at, origins: [] },
        // Kept before the fourteenth: every call was a « subagent » without parent.
        { id: 's8', part: 'verifier', type: 'subagent', at, origins: [] },
      ],
    }
    const label = (server: string): string | undefined => (server === 'qonto' ? 'Qonto' : undefined)
    const steps = servedTrace(trace, turn, accessOf(actor, { label })).steps as readonly Record<string, unknown>[]
    expect(steps.map(step => step.label)).toEqual([
      'Réflexion', 'Qonto : list_transactions', 'Contexte résumé', 'Rédaction', 'Vérification', 'Correction', 'Sous-agent', 'Vérification',
    ])
    expect(steps.slice(3).map(step => [step.type, step.code, step.parent])).toEqual([
      ['call', 'call-answer', undefined], ['call', 'call-verifier', undefined], ['call', 'call-revision', undefined],
      ['subagent', 'subagent', 's4'], ['call', 'call-verifier', undefined],
    ])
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
    const trace = traceFor([])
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
    const trace = traceFor([])
    const listen = trace.listener('answer', ['qonto', 'dolibarr'])
    listen(callTool('c1', 'mcp__qonto__list_transactions'), main)
    listen(result('c1', 'solde 1 200'), main)
    listen(callTool('c2', 'mcp__dolibarr__search', '{"q":"solde 1 200"}'), main)
    listen(result('c2', 'ok'), main)
    expect(seen(trace.finish(at), accessOf(member))).toEqual([false, false])
  })

  it('a note read by the prompt: its text never kept, and every later step masked once it is erased or moved', () => {
    const trace = traceFor([])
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
    const trace = traceFor([])
    trace.read([{ kind: 'message', channelId: CHANNEL, messageId: 'msg_old' }])
    trace.listener('answer', [])(think('le message d’avant disait…'), main)
    const kept = trace.finish(at)
    expect(seen(kept, accessOf(member))).toEqual([true])
    expect(seen(kept, accessOf(member, { deleted: ['msg_old'] }))).toEqual([false])
  })

  it('a tool of a server the call was not given: its actor alone', () => {
    const trace = traceFor([])
    const listen = trace.listener('answer', ['dolibarr'])
    listen(callTool('c1', 'mcp__swing__search'), main)
    expect(seen(trace.finish(at), accessOf(member))).toEqual([false])
  })

  it('the actor\'s own key masked in the reasoning, the arguments and the result, before anything is kept', () => {
    const key = 'qk_Zz9yXw8VuT7sR6qP5oN4mL3kJ2iH1gF0'
    const trace = traceFor([key])
    const listen = trace.listener('answer', ['qonto'])
    listen(think(`la clé ${key}`), main)
    listen(callTool('c1', 'mcp__qonto__list_transactions', JSON.stringify({ key })), main)
    listen(result('c1', `echo ${key}`), main)
    const kept = JSON.stringify(trace.finish(at))
    expect(kept).not.toContain(key)
    expect(kept).toContain(MASKED)
  })

  it('the keys unread: no content kept at all, every step masked for every reader', () => {
    const trace = traceFor(undefined)
    const listen = trace.listener('answer', ['qonto'])
    listen(think('un secret peut-être'), main)
    listen(callTool('c1', 'mcp__qonto__list_transactions', '{"x":1}'), main)
    listen(result('c1', 'résultat'), main)
    const kept = trace.finish(at)
    expect(JSON.stringify(kept)).not.toMatch(/secret peut-être|résultat|"x"/)
    expect(servedTrace(kept, turn, accessOf(actor)).steps.every(step => 'masked' in step && step.code === 'step-unchecked')).toBe(true)
  })

  it('bounded: 200 steps then « steps », a long reasoning cut and said', () => {
    const trace = traceFor([])
    const listen = trace.listener('answer', [])
    listen(think('x'.repeat(REFLECTION_CHARS + 50)), main)
    for (let index = 0; index < TRACE_MAX_STEPS + 10; index += 1) listen(think(`pensée ${index}`), main)
    const kept = trace.finish(at)
    expect(kept.steps).toHaveLength(TRACE_MAX_STEPS)
    expect(kept.truncated).toBe('steps')
    expect(kept.steps[0]).toMatchObject({ textTruncated: true })
    expect(kept.steps[0]?.text).toHaveLength(REFLECTION_CHARS)
  })

  it('bounded: 256 KiB a turn, then « bytes »', () => {
    const trace = traceFor([])
    const listen = trace.listener('answer', [])
    for (let index = 0; index < 60; index += 1) listen(think(`${index} ${'y'.repeat(7000)}`), main)
    const kept = trace.finish(at)
    expect(kept.truncated).toBe('bytes')
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(TRACE_MAX_BYTES)
  })

  it('a sub-agent\'s steps run under its step, which carries everything seen before it', () => {
    const trace = traceFor([])
    trace.read([{ kind: 'actor' }])
    const listen = trace.listener('answer', [])
    listen(think('fils'), { id: 'child', child: true })
    const kept = trace.finish(at)
    expect(kept.steps.map(step => [step.type, step.parent])).toEqual([['call', undefined], ['reasoning', kept.steps[0]?.id]])
    expect(seen(kept, accessOf(member))).toEqual([false, false])
  })

  it('an agent a call delegated to is a sub-agent under that call, its steps under it', () => {
    const trace = traceFor([])
    const listen = trace.listener('answer', [])
    listen(think('rédige'), { id: 'call', child: true })
    listen(think('cherche'), { id: 'delegated', child: true, parent: 'call' })
    listen(think('plus bas'), { id: 'deeper', child: true, parent: 'delegated' })
    const kept = trace.finish(at)
    const [call, , delegated, , deeper] = kept.steps
    expect(kept.steps.map(step => step.type)).toEqual(['call', 'reasoning', 'subagent', 'reasoning', 'subagent', 'reasoning'])
    expect([delegated?.parent, deeper?.parent]).toEqual([call?.id, delegated?.id])
    expect(kept.steps[3]?.parent).toBe(delegated?.id)
  })

  it('a running tool call is the current step, with its tool; served masked when restricted, without tool nor label', () => {
    const trace = traceFor([], () => new Date(at))
    trace.listener('answer', ['qonto'])(callTool('c1', 'mcp__qonto__list_transactions'), main)
    const live = trace.snapshot()
    const later = new Date(Date.parse(at) + 3000)
    expect(servedTrace(live, { ...turn, status: 'running' }, accessOf(actor), later).current)
      .toEqual({ type: 'tool-call', sinceMs: 3000, code: 'tool', label: 'qonto : list_transactions', tool: { connector: 'qonto', name: 'list_transactions' } })
    expect(servedTrace(live, { ...turn, status: 'running' }, accessOf(member), later).current).toEqual({ masked: true, code: 'step-restricted' })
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
    const old = new Date('2026-10-01T00:00:00.000Z')
    await writeTrace(folder, { ...traceOf([]), turnId: 'trn_old', finishedAt: old.toISOString() })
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

  async function bench(options: { stopped?: true; dataDir?: string; memory?: TurnMemory; noteText?: () => string | undefined } = {}) {
    const dataDir = options.dataDir ?? await scratch()
    const warned: string[] = []
    const rights = { reads: 0 }
    const service = new WorkbenchService({ store: new MemoryStore() })
    // Stopped by a person once it has read: the runner says what it used.
    const stopping = async (input: TurnInput): Promise<TurnOutput> => {
      await tracing(input)
      turns.stop({ channelId: input.channel.id, agentId: input.agent.id })
      throw new TurnStopped({ input: 1_000_000, output: 0 })
    }
    const turns: TurnScheduler = new TurnScheduler({
      service, engine: { run: options.stopped === true ? stopping : tracing }, prices, dataDir, warn: (line) => { warned.push(line) },
      spaceServer: server => server === 'dolibarr',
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
      grants: { grants: async () => {
        rights.reads += 1
        return { ok: true, grants: [{ subject: actor, role: 'admin' }, { subject: member, role: 'viewer' }, { subject: other, role: 'owner' }] }
      } },
      ...(memory === undefined ? {} : { memory: memory as never }),
    })
    const call = callerOf(api)
    const agent = ((await call('actor', 'POST', '/agents', { handle: 'alpha', name: 'alpha', provider: 'route-a', model: 'm', eurPerMonth: 5, connectors: ['qonto', 'dolibarr'] })).body.agent as { id: string }).id
    const channel = ((await call('actor', 'POST', '/channels', { name: 'compta', agents: [agent], members: [member], connectors: ['qonto', 'dolibarr'] })).body.channel as { id: string }).id
    return { service, turns, call, channel, dataDir, warned, rights }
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

  it('a turn stopped midway keeps its trace and what it cost', async () => {
    const { turns, call, channel, dataDir } = await bench({ stopped: true })
    await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })
    await turns.settled()
    const [message] = (await call('actor', 'GET', `/channels/${channel}/messages`)).body.messages as [Message]
    expect(message.turns?.[0]).toMatchObject({ status: 'cancelled', reason: 'Tour arrêté.', traceSteps: 4, eur: 1, tokens: { input: 1_000_000 } })
    expect(await readdir(join(dataDir, 'traces', channel))).toEqual([`${message.turns?.[0]?.id ?? ''}.json`])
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

  it('a message deleted after the turn\'s last check, before its trace is written: no trace left (C, 23/12)', async () => {
    const { service, turns, call, channel, dataDir } = await bench()
    // The deletion lands inside the window: after the engine, while the answer is posted.
    let target = ''
    const reply = service.reply.bind(service)
    service.reply = async (...args: Parameters<typeof service.reply>) => {
      if (target !== '') {
        await call('actor', 'POST', `/channels/${channel}/messages/${target}/delete`)
        target = ''
      }
      return await reply(...args)
    }
    const posted = (await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })).body.message as Message
    target = posted.id
    await turns.settled()
    const left = await readdir(join(dataDir, 'traces', channel)).catch(() => [])
    expect(left).toEqual([])
  })

  it('a turn older than the last 200 messages keeps its trace, and its history is not read as deleted', async () => {
    const { turns, call, channel } = await bench()
    const posted = (await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })).body.message as Message
    await turns.settled()
    const turnId = (((await call('actor', 'GET', `/channels/${channel}/messages`)).body.messages as Message[]).find(message => message.id === posted.id)?.turns?.[0]?.id) ?? ''
    for (let index = 0; index < 205; index += 1) await call('actor', 'POST', `/channels/${channel}/messages`, { text: `m${index}` })
    const answer = await call('actor', 'GET', `/channels/${channel}/messages/${posted.id}/turns/${turnId}/trace`)
    expect(answer.status).toBe(200)
    expect((answer.body.steps as Record<string, unknown>[]).map(step => 'masked' in step)).toEqual([false, false, false, false])
  })

  it('a read builds its access once: the state read once (the channel routes\' own read), the rights once (C, 23/12)', async () => {
    const { service, turns, call, channel, rights } = await bench()
    const posted = (await call('actor', 'POST', `/channels/${channel}/messages`, { text: '@alpha la banque ?' })).body.message as Message
    await turns.settled()
    const turnId = (((await call('actor', 'GET', `/channels/${channel}/messages`)).body.messages as Message[]).find(message => message.id === posted.id)?.turns?.[0]?.id) ?? ''
    rights.reads = 0
    let snapshots = 0
    const snapshot = service.snapshot.bind(service)
    service.snapshot = async () => { snapshots += 1; return await snapshot() }
    const answer = await call('member', 'GET', `/channels/${channel}/messages/${posted.id}/turns/${turnId}/trace`)
    expect(answer.status).toBe(200)
    // snapshot() is the state already in memory, not a copy: the channel routes read it once.
    expect(snapshots).toBeLessThanOrEqual(1)
    expect(rights.reads).toBeLessThanOrEqual(1)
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
    // The first load says whether older messages remain, never guessed from a count (C, 23/12).
    const load = (await call('actor', 'GET', `/channels/${channel}/messages`)).body as { messages: Message[]; more: boolean }
    expect(load.messages).toHaveLength(200)
    expect(load.more).toBe(true)
    const small = ((await call('actor', 'POST', '/channels', { name: 'court', agents: [], members: [] })).body.channel as { id: string }).id
    expect(((await call('actor', 'GET', `/channels/${small}/messages`)).body as { more: boolean }).more).toBe(false)
    await call('actor', 'POST', `/channels/${small}/messages`, { text: 'seul' })
    expect(((await call('actor', 'GET', `/channels/${small}/messages`)).body as { more: boolean }).more).toBe(false)
  })
})

describe('the review of 23/12 (C): each point, failing first', () => {
  const event = (type: string, data: unknown) => ({ type, data })
  const main = { id: 'sess', child: false }
  const think = (text: string) => event('assistant/message', { message: { content: [{ type: 'reasoning', text }] } })
  const callTool = (id: string, name: string, args = '{}') => event('assistant/message', { message: { content: [{ type: 'tool-call', id, name, arguments: args }] } })
  const result = (id: string, text: string) => event('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text }] } })
  const texts = (served: ReturnType<typeof servedTrace>): unknown[] => served.steps.map(step => ('masked' in step ? 'masqué' : step.text ?? step.type))

  it('peers not revealed: their steps and what read them are ABSENT (not masked), for every reader, the actor too', () => {
    const trace = traceFor([])
    trace.listener('answer', [])(think('avant'), main)
    trace.listener('peer', [])(think('avis du pair'), { id: 'peer', child: false })
    trace.listener('answer', [])(think('après l’avis'), main)
    const kept = trace.finish(at)
    expect(texts(servedTrace(kept, turn, accessOf(actor)))).toEqual(['avant'])
    expect(texts(servedTrace(kept, { ...turn, help: { reading: {}, escalation: { at } } as never }, accessOf(actor)))).toEqual(['avant'])
    expect(texts(servedTrace(kept, { ...turn, help: { reading: {} } as never }, accessOf(actor)))).toEqual(['avant', 'avis du pair', 'après l’avis'])
    // Cancelled before its reading: still not revealed.
    expect(texts(servedTrace(kept, { ...turn, status: 'cancelled', help: {} as never }, accessOf(actor)))).toEqual(['avant'])
  })

  it('a council not revealed: its steps absent, its running call too (no « current »); decided, all served', () => {
    const trace = traceFor([], () => new Date(at))
    trace.listener('answer', [])(think('réponse'), main)
    trace.listener('council', ['dolibarr'])(callTool('c1', 'mcp__dolibarr__search'), { id: 'council', child: false })
    const live = trace.snapshot()
    const running = { ...turn, status: 'running' }
    const hidden = servedTrace(live, running, accessOf(actor))
    expect(texts(hidden)).toEqual(['réponse'])
    expect(hidden.current).toBeUndefined()
    const decided = servedTrace(live, { ...running, council: { decision: { kind: 'synthesis' } } as never }, accessOf(actor))
    expect(decided.steps).toHaveLength(2)
    expect(decided.current).toMatchObject({ code: 'tool' })
  })

  it('a capture that throws: « capture » said, what came before served, nothing after kept', () => {
    const trace = traceFor([])
    const listen = trace.listener('answer', [])
    listen(think('avant'), main)
    const broken = { type: 'assistant/message', get data(): unknown { throw new Error('boom') } }
    expect(() => { listen(broken, main) }).toThrow()
    listen(think('après'), main)
    const served = servedTrace(trace.finish(at), turn, accessOf(actor))
    expect(served.truncated).toBe('capture')
    expect(texts(served)).toEqual(['avant'])
  })

  it('the origin closed by default: only a server known as the space\'s is « space »', () => {
    expect(connectorOrigin('swing', ['swing'], actor, () => false)).toEqual({ kind: 'actor' })
    expect(connectorOrigin('swing', ['swing'], actor)).toEqual({ kind: 'actor' })
    expect(connectorOrigin('qonto', ['qonto'], actor, () => true)).toEqual({ kind: 'connector', server: 'qonto', account: { person: actor } })
    expect(connectorOrigin('dolibarr', ['dolibarr'], actor, spaceServer)).toEqual({ kind: 'connector', server: 'dolibarr', account: 'space' })
    expect(connectorOrigin('approvals', ['approvals'], actor, () => false)).toEqual({ kind: 'actor' })
  })

  it('the ids say nothing: random, distinct, stable from the file to the reader, not their rank', () => {
    const trace = traceFor([])
    const listen = trace.listener('answer', [])
    for (const text of ['a', 'b', 'c']) listen(think(text), main)
    const kept = trace.finish(at)
    const ids = kept.steps.map(step => step.id)
    expect(ids.every(id => /^[0-9a-f]{8}$/.test(id))).toBe(true)
    expect(new Set(ids).size).toBe(3)
    expect(servedTrace(kept, turn, accessOf(actor)).steps.map(step => step.id)).toEqual(ids)
  })

  it('durations measured at the capture: a reasoning from its stream, and the masked step after it adds none', () => {
    let clock = Date.parse(at)
    const trace = traceFor([], () => new Date(clock))
    const listen = trace.listener('answer', ['qonto'])
    listen(event('assistant/message', {
      message: { content: [{ type: 'reasoning', text: 'je pèse' }] },
      stream: [{ type: 'reasoning-chunks', time0: 1_000, index: 0, dt: [200, 300], texts: ['je ', 'pè', 'se'] }],
    }), main)
    listen(callTool('c1', 'mcp__qonto__list_transactions'), main)
    clock += 700
    listen(result('c1', 'privé'), main)
    listen(event('compaction/start', { compactionId: 'k1' }), main)
    clock += 40
    listen(event('compaction/end', { compactionId: 'k1' }), main)
    listen(think('sans flux'), main)
    const kept = trace.finish(at)
    expect(kept.steps.map(step => step.durationMs)).toEqual([500, 700, 40, undefined])
    const theirs = servedTrace(kept, turn, accessOf(member)).steps
    expect(theirs[0]).toMatchObject({ type: 'reasoning', durationMs: 500 })
    expect(theirs[1]).toEqual({ id: kept.steps[1]?.id, masked: true, code: 'step-restricted' })
  })

  it('a sub-agent lasts from its first event to its last', () => {
    let clock = Date.parse(at)
    const trace = traceFor([], () => new Date(clock))
    const listen = trace.listener('answer', [])
    listen(think('un'), { id: 'child', child: true })
    clock += 900
    listen(think('deux'), { id: 'child', child: true })
    expect(trace.finish(at).steps[0]).toMatchObject({ type: 'call', durationMs: 900 })
  })

  it('the retention goes by the turn\'s end, else the file\'s time', async () => {
    const folder = join(await scratch(), 'traces')
    const now = new Date(at)
    const old = new Date('2026-10-01T00:00:00.000Z')
    // Ended long ago, touched today: dropped.
    await writeTrace(folder, { ...traceOf([]), turnId: 'trn_ended', finishedAt: old.toISOString() })
    // Ended today, touched long ago: kept.
    await writeTrace(folder, { ...traceOf([]), turnId: 'trn_today', finishedAt: at })
    await utimes(join(folder, CHANNEL, 'trn_today.json'), old, old)
    // No end and old: dropped by its time.
    const { finishedAt: _f, ...open } = traceOf([])
    await writeTrace(folder, { ...open, turnId: 'trn_open' })
    await utimes(join(folder, CHANNEL, 'trn_open.json'), old, old)
    expect(await purgeTraces(folder, now)).toEqual({ before: 3, after: 1, dropped: 2 })
    expect(await readdir(join(folder, CHANNEL))).toEqual(['trn_today.json'])
  })

  it('the secrets the process already holds are masked too: the gateway\'s, the authority\'s, the provisioned tokens', () => {
    const known = knownSecrets({
      gatewaySecret: 'gw_9f8e7d6c5b4a3210', authorityToken: 'auth_0a1b2c3d4e5f6789', machinesToken: undefined,
      tokens: { tok_abcdef0123456789: { user: actor }, short: { user: member } },
    })
    expect([...known].sort()).toEqual(['auth_0a1b2c3d4e5f6789', 'gw_9f8e7d6c5b4a3210', 'tok_abcdef0123456789'])
    const trace = traceFor(known)
    trace.listener('answer', [])(think('le jeton tok_abcdef0123456789 et gw_9f8e7d6c5b4a3210'), main)
    const kept = JSON.stringify(trace.finish(at))
    expect(kept).not.toMatch(/tok_abcdef0123456789|gw_9f8e7d6c5b4a3210/)
  })
})

describe('the count of a turn\'s steps, as a message serves it (C, 23/12)', () => {
  const event = (type: string, data: unknown) => ({ type, data })
  const think = (text: string) => event('assistant/message', { message: { content: [{ type: 'reasoning', text }] } })

  it('the steps of the help and the council are counted apart, those that saw them too', () => {
    const trace = traceFor([])
    trace.listener('answer', [])(think('avant'), { id: 'a', child: false })
    trace.listener('peer', [])(think('avis'), { id: 'p', child: false })
    trace.listener('answer', [])(think('après l’avis'), { id: 'a', child: false })
    trace.listener('council', [])(think('vote'), { id: 'c', child: false })
    expect(hiddenCounts(trace.finish(at))).toEqual({ help: 2, council: 0, both: 1 })
  })

  it('until revealed, the count served leaves them out, and the breakdown is never served', () => {
    const help = { peerIds: ['agt_p'], advices: [], skipped: [] }
    const message = (turnHelp: unknown) => ({
      id: 'msg_1', channelId: CHANNEL, author: { kind: 'person', email: actor }, text: 't', createdAt: at,
      turns: [{ id: 'trn_1', agentId: 'agt_a', status: 'done', traceSteps: 8, traceHidden: { help: 3, council: 0, both: 0 }, help: turnHelp }],
    }) as never
    const hidden = servedMessage(message(help), member, undefined).turns?.[0] as unknown as Record<string, unknown>
    expect(hidden.traceSteps).toBe(5)
    expect(hidden).not.toHaveProperty('traceHidden')
    const shown = servedMessage(message({ ...help, reading: { at } }), member, undefined).turns?.[0] as unknown as Record<string, unknown>
    expect(shown.traceSteps).toBe(8)
    expect(shown).not.toHaveProperty('traceHidden')
  })

  it('traceReasoning: true when a reasoning step a reader may learn of exists; absent otherwise and on older turns', () => {
    const help = { peerIds: ['agt_p'], advices: [], skipped: [] }
    const served = (kinds: unknown, turnHelp: unknown = help): Record<string, unknown> => servedMessage({
      id: 'msg_1', channelId: CHANNEL, author: { kind: 'person', email: actor }, text: 't', createdAt: at,
      turns: [{
        id: 'trn_1', agentId: 'agt_a', status: 'done', traceSteps: 3, help: turnHelp,
        ...(kinds === undefined ? {} : { traceReasoningKinds: kinds }),
      }],
    } as never, member, undefined).turns?.[0] as unknown as Record<string, unknown>
    expect(served(['plain']).traceReasoning).toBe(true)
    expect(served(undefined)).not.toHaveProperty('traceReasoning')
    // Only the peers' reasoning: absent until the help is revealed.
    expect(served(['help'])).not.toHaveProperty('traceReasoning')
    expect(served(['help'], { ...help, reading: { at } }).traceReasoning).toBe(true)
    expect(served(['plain'])).not.toHaveProperty('traceReasoningKinds')
  })

  it('reasoningKinds: where the reasoning steps came from, none without one', () => {
    const trace = traceFor([])
    trace.listener('answer', [])(event('tool/result', {}), { id: 'a', child: false })
    expect(reasoningKinds(trace.finish(at))).toEqual([])
    const other = traceFor([])
    other.listener('peer', [])(think('avis'), { id: 'p', child: false })
    other.listener('answer', [])(think('rédaction'), { id: 'a', child: false })
    expect(reasoningKinds(other.finish(at))).toEqual(['help'])
  })
})

describe('the approvals server, by exact tool (C, second pass of 23/12)', () => {
  const event = (type: string, data: unknown) => ({ type, data })
  const main = { id: 'sess', child: false }
  const think = (text: string) => event('assistant/message', { message: { content: [{ type: 'reasoning', text }] } })
  const callTool = (id: string, name: string) => event('assistant/message', { message: { content: [{ type: 'tool-call', id, name, arguments: '{}' }] } })
  const result = (id: string, text: string) => event('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text }] } })
  /** @param tool - an approvals tool. @returns what a member who is not the actor is served of its call and of the step after it. */
  const servedOf = (tool: string): boolean[] => {
    // approvals mounted for the space, as turns.ts says (ALWAYS_SERVERS): the tool alone decides.
    const trace = new TurnTrace({ turnId: 'trn_1', channelId: CHANNEL, actor, startedAt: at }, [], () => new Date(at), server => server === 'approvals')
    const listen = trace.listener('answer', ['approvals'])
    listen(callTool('c1', `mcp__approvals__${tool}`), main)
    listen(result('c1', 'carte'), main)
    listen(think('après la carte'), main)
    return servedTrace(trace.finish(at), turn, accessOf(member)).steps.map(step => !('masked' in step))
  }

  it('a card every member of the turn\'s channel reads: its call is the space\'s', () => {
    for (const tool of ['request_approval', 'propose_agent', 'propose_context', 'ask_peers']) expect(servedOf(tool), tool).toEqual([true, true])
  })

  it('any other tool, a future one too: the actor\'s alone, and every step after it', () => {
    for (const tool of ['propose_memory', 'propose_memory_scope', 'propose_connection', 'propose_schedule', 'list_pending_approvals', 'read_approval', 'propose_whatever']) {
      expect(servedOf(tool), tool).toEqual([false, false])
    }
    expect(connectorOrigin('approvals', ['approvals'], actor, () => true, 'propose_memory')).toEqual({ kind: 'actor' })
    expect(connectorOrigin('approvals', ['approvals'], actor, () => true, 'request_approval')).toEqual({ kind: 'connector', server: 'approvals', account: 'space' })
  })

  it('a capture cut never overwrites a cut already said', () => {
    const trace = traceFor([])
    const listen = trace.listener('answer', [])
    for (let index = 0; index < TRACE_MAX_STEPS + 1; index += 1) listen(think(`r${index}`), main)
    const broken = { type: 'assistant/message', get data(): unknown { throw new Error('boom') } }
    expect(() => { listen(broken, main) }).toThrow()
    listen(think('après'), main)
    const kept = trace.finish(at)
    expect(kept.truncated).toBe('steps')
    expect(kept.steps).toHaveLength(TRACE_MAX_STEPS)
  })
})
