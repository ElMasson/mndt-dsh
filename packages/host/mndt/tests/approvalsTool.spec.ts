/**
 * A mission may ask a person to decide, and may never decide for them.
 *
 * The tool server is the seam where that rule lives, so it is tested against a
 * fake product API: the decision tool must not even be listed unless the
 * deployment explicitly allows it, and an unknown kind must be refused before
 * any request reaches the API.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

const tool = join(import.meta.dirname, '..', 'deploy', 'connectors', 'approvals-mcp.mjs')

interface Received {
  readonly method: string
  readonly path: string
  readonly body: string
}

interface Message {
  readonly id?: number
  readonly result?: {
    readonly tools?: readonly { readonly name: string }[]
    readonly isError?: boolean
    readonly content?: readonly { readonly text?: string }[]
  }
}

let child: ReturnType<typeof spawn> | undefined
let server: ReturnType<typeof createServer> | undefined

afterEach(() => {
  child?.kill()
  child = undefined
  server?.close()
  server = undefined
})

/**
 * Start a fake product API and the tool server in front of it.
 * @returns the port of the fake API, the requests it received and a caller.
 */
type Harness = { received: Received[]; send: (message: unknown) => void; messages: () => Message[] }
async function start(allowDecide: boolean, memory = false, filed?: string, row?: Record<string, unknown>): Promise<Harness> {
  const received: Received[] = []
  const fake = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += String(chunk) })
    request.on('end', () => {
      received.push({ method: request.method ?? 'GET', path: request.url ?? '/', body })
      response.writeHead(request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' })
      // Whether the space has a memory base (GET /connectors): its cards are offered then alone.
      if ((request.url ?? '') === '/connectors') {
        response.end(JSON.stringify({ memory }))
        return
      }
      if ((request.url ?? '').startsWith('/approvals') && request.method === 'POST' && !request.url?.includes('/decide')) {
        response.end(JSON.stringify({ approval: { id: 'apr_test', kind: 'send-email', title: 'test', state: 'pending' }, ...(filed === undefined ? {} : { filed }) }))
        return
      }
      response.end(JSON.stringify({
        approvals: [row ?? { id: 'apr_test', kind: 'send-email', title: 'test', state: 'pending', requestedBy: 'duke@datanalysis.re' }],
        approval: { id: 'apr_test', state: 'approved' },
      }))
    })
  })
  server = fake
  await new Promise<void>((resolve) => { fake.listen(0, '127.0.0.1', resolve) })
  const port = (fake.address() as AddressInfo).port
  const started = spawn(process.execPath, [tool], {
    env: {
      ...process.env,
      MNDT_API: `http://127.0.0.1:${port}`,
      MNDT_ACTOR: 'duke@datanalysis.re',
      ...(allowDecide ? { MNDT_APPROVALS_ALLOW_DECIDE: '1' } : {}),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  child = started
  let output = ''
  started.stdout?.on('data', (chunk) => { output += String(chunk) })
  started.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`)
  started.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
  // Until the tools are listed (they ask the API for the mounted connectors first), 5 s at most.
  for (let waited = 0; waited < 5000 && !output.includes('"id":2'); waited += 50) await new Promise(resolve => setTimeout(resolve, 50))
  return {
    received,
    send: (message: unknown): void => { started.stdin?.write(`${JSON.stringify(message)}\n`) },
    messages: (): Message[] => output.split('\n').filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line) as Message]
      } catch {
        return []
      }
    }),
  }
}

/** @param harness - the tool server. @param ids - the answers awaited. @returns once each has come (5 s at most). */
async function answered(harness: Harness, ids: readonly number[]): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    if (ids.every(id => harness.messages().some(message => message.id === id))) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

test('does not offer the decision tool to a mission', async () => {
  const harness = await start(false)
  const names = harness.messages().find(message => message.id === 2)?.result?.tools?.map(tool => tool.name) ?? []
  expect(names).toContain('request_approval')
  expect(names).not.toContain('decide_approval')
})

test('sends a request to the API and reports it as pending', async () => {
  const harness = await start(false)
  harness.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'request_approval', arguments: { kind: 'send-email', title: 'Relance', to: 'client@example.com' } } })
  await new Promise(resolve => setTimeout(resolve, 900))
  const answer = harness.messages().find(message => message.id === 3)?.result?.content?.[0]?.text ?? ''
  // The card's id is never given to the model (recette, 22/12: it wrote one to a person).
  expect(answer).not.toContain('apr_')
  expect(answer).toContain('pending approval (send-email): test')
  expect(answer).toContain('nothing was executed')
  const created = harness.received.find(request => request.method === 'POST' && request.path === '/approvals')
  expect(created).toBeDefined()
  expect(created?.body).toContain('send-email')
})

test('refuses an unknown kind before calling the API', async () => {
  const harness = await start(false)
  harness.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'request_approval', arguments: { kind: 'delete-everything', title: 'non' } } })
  await new Promise(resolve => setTimeout(resolve, 700))
  const answer = harness.messages().find(message => message.id === 4)?.result?.content?.[0]?.text ?? ''
  expect(answer).toContain('is not one of')
  expect(harness.received.filter(request => request.method === 'POST').length).toBe(0)
})

test('exposes the decision tool only when the deployment allows it', async () => {
  const harness = await start(true)
  const names = harness.messages().find(message => message.id === 2)?.result?.tools?.map(tool => tool.name) ?? []
  expect(names).toContain('decide_approval')
})

test('asks propose_agent for instructions in three sections, in order: Rôle, Objectif, Ne décide pas', async () => {
  const harness = await start(false)
  const tools = harness.messages().find(message => message.id === 2)?.result?.tools ?? []
  const propose = tools.find(tool => tool.name === 'propose_agent') as { inputSchema?: { properties?: { instructions?: { description?: string } } } } | undefined
  const asked = propose?.inputSchema?.properties?.instructions?.description ?? ''
  const at = ['## Rôle', '## Objectif', '## Ne décide pas'].map(section => asked.indexOf(section))
  expect(at.every(position => position >= 0)).toBe(true)
  expect([...at].sort((a, b) => a - b)).toEqual(at)
})

test('the card tools stay short, and each says what it does not do', async () => {
  // Their schemas go out with every call of every turn: 4 225 characters
  // before 24/11 (45 % of a « bonjour »), 2 782 after; 3 439 with
  // propose_schedule (25/11, +656); 4 258 with propose_memory and
  // propose_memory_scope (03/12, +819, their descriptions cut to one line). The
  // long explanations belong in the server's refusals, not in the schema.
  // Without a memory base: the cards of before, within their budget of before.
  const without = await start(false)
  const plain = (without.messages().find(message => message.id === 2)?.result?.tools ?? []) as { name: string }[]
  expect([plain.length, plain.some(tool => tool.name.startsWith('propose_memory'))]).toEqual([7, false])
  expect(JSON.stringify(plain).length).toBeLessThan(3500)
  child?.kill()
  server?.close()
  // With one: the memory's two cards too, within 4 300 (they stay in the cached prefix).
  const harness = await start(false, true)
  const tools = (harness.messages().find(message => message.id === 2)?.result?.tools ?? []) as { name: string; description?: string }[]
  expect(tools.length).toBe(9)
  expect(JSON.stringify(tools).length).toBeLessThan(4300)
  const said = (name: string): string => tools.find(tool => tool.name === name)?.description ?? ''
  // The safety rules stay, word for word.
  expect(said('request_approval')).toContain('Executes nothing')
  expect(said('propose_agent')).toContain('Creates nothing')
  expect(said('propose_agent')).toContain('owner or admin approves')
  expect(said('propose_context')).toContain('Changes nothing')
  expect(said('propose_context')).toContain('unchanged since baseVersion')
  expect(said('ask_peers')).toContain('end your turn in one sentence')
  expect(said('propose_schedule')).toContain('Runs nothing')
  expect(said('propose_schedule')).toContain('owner or admin approves')
  expect(said('propose_memory')).toContain('Writes nothing')
  expect(said('propose_memory_scope')).toContain('Moves nothing')
  // What a proposed agent leaves to a person: the server does not check it, the schema must say it.
  const instructions = JSON.stringify(tools.find(tool => tool.name === 'propose_agent'))
  for (const word of ['## Ne décide pas', 'sending', 'paying', 'deciding for the team']) expect(instructions).toContain(word)
})

test('no propose_* nor request_approval answer gives the model a card\'s id (C on #215)', async () => {
  const harness = await start(false, true)
  const calls: [string, Record<string, unknown>][] = [
    ['request_approval', { kind: 'send-email', title: 'Relance' }],
    ['propose_agent', { name: 'Relances', handle: 'relances', instructions: 'Rôle\nObjectif\nNe décide pas' }],
    ['propose_context', { text: 'Client : Orange.', baseVersion: 0 }],
    ['propose_schedule', { title: 'Point', instructions: 'Fais le point.', cadence: { kind: 'weekly', weekday: 1, time: '08:00' } }],
    ['propose_memory', { kind: 'fact', text: 'Une note.', scope: 'group' }],
    ['propose_memory_scope', { noteId: 'mem_1', scope: 'company', minRole: 'viewer' }],
  ]
  calls.forEach(([name, args], index) => {
    harness.send({ jsonrpc: '2.0', id: 100 + index, method: 'tools/call', params: { name, arguments: args } })
  })
  await answered(harness, calls.map((_call, index) => 100 + index))
  const answers = calls.map((_call, index) => harness.messages().find(message => message.id === 100 + index)?.result?.content?.[0]?.text ?? '')
  expect(answers.filter(text => text.startsWith('pending approval'))).toHaveLength(calls.length)
  for (const text of answers) expect(text).not.toContain('apr_')
})

test('the tools that need a card\'s id get it, with the rule never to write one nor ask for one (C on #215)', async () => {
  const harness = await start(true)
  const calls: [string, Record<string, unknown>][] = [
    ['list_pending_approvals', {}],
    ['read_approval', { id: 'apr_test' }],
    ['decide_approval', { id: 'apr_test', decision: 'approved' }],
  ]
  calls.forEach(([name, args], index) => {
    harness.send({ jsonrpc: '2.0', id: 200 + index, method: 'tools/call', params: { name, arguments: args } })
  })
  await answered(harness, calls.map((_call, index) => 200 + index))
  const answers = calls.map((_call, index) => harness.messages().find(message => message.id === 200 + index)?.result?.content?.[0]?.text ?? '')
  for (const text of answers) {
    expect(text).toContain('apr_test')
    expect(text).toContain('never write one in your answer, never ask a person for one')
  }
})

test('a memory card\'s answer says where it waits: the person\'s lane, or here (14th D)', async () => {
  const say = async (filed: string | undefined): Promise<string> => {
    const harness = await start(false, true, filed)
    harness.send({ jsonrpc: '2.0', id: 300, method: 'tools/call', params: { name: 'propose_memory', arguments: { kind: 'fact', text: 'Le point du lundi est à 9 h.', scope: 'person' } } })
    await answered(harness, [300])
    const text = harness.messages().find(message => message.id === 300)?.result?.content?.[0]?.text ?? ''
    server?.close()
    return text
  }
  expect(await say('person-lane')).toContain('waits in the person\'s own lane, not in this channel')
  expect(await say('this-channel')).toContain('waits here')
  // An older API says nothing of it: nothing invented.
  const older = await say(undefined)
  expect(older).not.toContain('waits')
  expect(older).toContain('pending approval (propose_memory)')
})

test('a card read by the agent is said in words: no internal code, no channel id (14th D)', async () => {
  const harness = await start(true, true, undefined, {
    id: 'apr_test', kind: 'propose_memory_scope', title: 'Déplacer une note', state: 'pending', requestedBy: 'duke@datanalysis.re',
    refusedBecause: 'note-gone', channelId: 'ch_7f3a9c', messageId: 'msg_91be', memoryProposal: { text: 'Le point du lundi est à 9 h.' },
  })
  harness.send({ jsonrpc: '2.0', id: 400, method: 'tools/call', params: { name: 'read_approval', arguments: { id: 'apr_test' } } })
  harness.send({ jsonrpc: '2.0', id: 401, method: 'tools/call', params: { name: 'list_pending_approvals', arguments: {} } })
  await answered(harness, [400, 401])
  const [read, listed] = [400, 401].map(id => harness.messages().find(message => message.id === id)?.result?.content?.[0]?.text ?? '')
  expect(read).toContain('Ne peut pas être validée : la note visée n’existe plus')
  expect(read).toContain('Sorte : partage d’une note')
  expect(read).toContain('État : en attente')
  for (const text of [read, listed]) {
    for (const word of ['note-gone', 'refusedBecause', 'ch_7f3a9c', 'msg_91be', 'propose_memory_scope']) expect(text).not.toContain(word)
  }
  expect(listed).toContain('partage d’une note')
})
