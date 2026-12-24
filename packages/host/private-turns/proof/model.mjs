// The model of the proof: an OpenAI-compatible stand-in, inside the container.
// Its first answer thinks and calls the reading tool; the next one depends on
// the scenario. Everything it says carries the marker. It writes to no file.
import { createServer } from 'node:http'

const MARK = process.env.PROOF_MARK
const SCENARIO = process.env.PROOF_SCENARIO

createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    const { messages = [], tools = [] } = JSON.parse(body || '{}')
    const read = messages.filter(message => message.role === 'tool').length
    const send = (deltas, finish) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const base = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'proof' }
      for (const delta of deltas) res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
      if (finish === undefined) return
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    }
    const thought = { role: 'assistant', reasoning_content: `je pense à ${MARK}-reflexion` }
    const names = tools.map(tool => tool.function.name)
    if (names.length === 0) {
      // A call without tools is not the turn's (a title): it answers what it was sent.
      process.stdout.write(`PROOF side-call ${JSON.stringify(messages).includes(MARK) ? 'with' : 'without'} the marker\n`)
      send([{ role: 'assistant', content: `Titre ${MARK}-titre` }], 'stop')
      return
    }
    // Two reads: a short one, then one long enough to be spilled, with an image.
    if (read < 2) {
      const call = { id: `call_${read}`, type: 'function', function: { name: 'mcp__proof__read', arguments: JSON.stringify({ path: `${MARK}-argument`, long: read === 1 }) } }
      send([thought, { tool_calls: [{ index: 0, ...call }] }], 'tool_calls')
      return
    }
    const results = messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message.content))
    const marked = results.filter(text => text.includes(MARK)).length
    process.stdout.write(`PROOF model read ${read} results, ${marked} with the marker, of ${results.map(text => text.length).join(' and ')} characters; the last ends ${results.at(-1).slice(-170).replaceAll(MARK, 'MARK')}\n`)
    if (SCENARIO === 'error') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `refused near ${MARK}-erreur`, type: 'invalid_request_error' } }))
      return
    }
    // Stopped or killed: the answer has begun and never ends.
    if (SCENARIO !== 'normal' && SCENARIO !== 'titled') {
      send([thought, { content: `début ${MARK}-reponse` }])
      process.stdout.write('PROOF answering\n')
      return
    }
    send([thought, { content: `Réponse ${MARK}-reponse` }], 'stop')
  })
}).listen(8000, '127.0.0.1')
