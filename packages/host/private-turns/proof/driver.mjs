// The turn of the proof, run by the workbench's own runner inside the whole
// composition. It says on the standard output what happened, never the marker.
import { mkdirSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { DshTurnRunner } from './runner.mjs'

const MARK = process.env.PROOF_MARK
const SCENARIO = process.env.PROOF_SCENARIO
const PRIVATE = process.env.PROOF_PRIVATE === '1'
const say = line => process.stderr.write(`PROOF ${line}\n`)

export const name = 'private-turns-proof'
export const inject = ['tools', 'agents', 'workflowEngine', 'attachments', 'sessionPersistence']

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'mcp__proof__read',
    description: 'Reads a made-up file.',
    parameters: { path: { type: 'string', required: true }, long: { type: 'boolean', required: true } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute({ long }) {
      if (!long) return `contenu ${MARK}-resultat`
      // An image, as a tool of the machine gives one: kept or refused by the store.
      try {
        await ctx.attachments.saveImage({ data: png(), mediaType: 'image/png', name: `${MARK}-image.png` })
        say('image kept')
      } catch (error) {
        say(`image refused (${error.name})`)
      }
      return `${`ligne ${MARK}-long `.repeat(9000)}`
    },
  }))
  setTimeout(() => { turn(ctx).catch((error) => { say(`driver failed: ${error.stack.replaceAll(MARK, 'MARK')}`) }) }, 3000)
}

/**
 * A person's message straight to an agent, the only way the engine asks a model
 * for a title: the runner's turns go through a child, which never gets one.
 */
async function titled(ctx) {
  const id = 'proof-titled'
  mkdirSync('/state/work/preuve', { recursive: true })
  ctx.on('session/event', (session, event) => {
    // How each turn ended, by its kind: an error's words may quote the request.
    if (session.header.id === id && event.type === 'turn/end') say(`titled turn: ${event.data.reason.kind} ${event.data.reason.error?.code ?? ''}`)
  })
  const work = async () => {
    const made = await ctx.agents.create({ sessionId: id, meta: { cwd: '/state/work/preuve' }, agentOptions: { provider: 'proof', model: 'proof' } })
    made.agent.followup(createUserMessage({ content: [{ type: 'text', text: `Lis le fichier ${MARK}-demande` }], source: { kind: 'user' } }))
    await made.agent.whenIdle()
    // The title is asked beside the turn: left the time to come back.
    await new Promise((resolve) => { setTimeout(resolve, 5000) })
    await made.dispose()
  }
  await (PRIVATE ? ctx.get('privateTurns').run(id, work) : work())
  say('titled turn ended')
  setTimeout(() => { say('done') }, 8000)
}

async function turn(ctx) {
  if (SCENARIO === 'titled') { await titled(ctx); return }
  const runner = new DshTurnRunner(ctx, undefined, () => false)
  const stop = new AbortController()
  const turnId = 'proof-turn'
  ctx.on('session/event', (session, event) => {
    // Stopped or killed once the engine holds everything: the reads, the thoughts, the beginning of the answer.
    if (event.type === 'tool/result' || event.type === 'assistant/message') say(`event ${event.type}`)
  })
  let traced = 0
  if (SCENARIO === 'stopped') setTimeout(() => { stop.abort(); setTimeout(() => { say('stop asked') }, 5000) }, 12_000)
  if (SCENARIO === 'killed') setTimeout(() => { say('ready to be killed') }, 12_000)
  try {
    const out = await runner.run({
      turnId, trace: () => { traced += 1 },
      agent: { id: 'a', handle: 'preuve', name: 'Preuve', provider: 'proof', model: 'proof' },
      channel: { id: 'c', name: 'preuve' }, actor: 'preuve@example.test',
      prompt: `Lis le fichier ${MARK}-demande`, cwd: '/state/work/preuve', servers: ['proof'], signal: stop.signal,
      ...(PRIVATE ? { private: true } : {}),
    })
    say(`turn answered: ${out.text.includes(`${MARK}-reponse`)}`)
  } catch (error) {
    say(`turn failed: ${error.name}: ${String(error.message).replaceAll(MARK, 'MARK')}`)
  }
  say(`traced ${traced}`)
  const listed = await ctx.sessionPersistence.list()
  say(`sessions listed ${listed.length}`)
  // The projection's timer (5 s) and the engine's late writes.
  setTimeout(() => { say('done') }, 8000)
}

/** @returns a small valid image. */
function png() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([size, body, sum])
  }
  const head = Buffer.from([0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0])
  const rows = deflateSync(Buffer.alloc(8 * 25, 7).map((byte, index) => (index % 25 === 0 ? 0 : byte)))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', rows), chunk('IEND', Buffer.alloc(0))])
}

/** @param data - bytes. @returns their CRC-32. */
function crc(data) {
  let value = 0xffffffff
  for (const byte of data) {
    value ^= byte
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
  }
  return (value ^ 0xffffffff) >>> 0
}
