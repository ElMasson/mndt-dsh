#!/usr/bin/env node
/**
 * A small desktop, for one person.
 *
 * Xvfb gives a real screen, Chromium renders in it, and this server turns four
 * verbs into xdotool commands: screenshot, click, type, key. It is the
 * computer-use counterpart of the browser agent.
 */
import { createServer } from 'node:http'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const PORT = Number(process.env.DESKTOP_PORT ?? 9224)
const TOKEN = process.env.DESKTOP_TOKEN ?? ''
const DISPLAY = process.env.DISPLAY ?? ':99'
const PROXY = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? ''

/** @param args - xdotool arguments. @returns nothing, throws on failure. */
async function xdo(...args) {
  await run('xdotool', args, { env: { ...process.env, DISPLAY } })
}

/**
 * Run one command.
 * @param body - parsed request.
 * @returns result object.
 */
async function command(body) {
  const op = String(body.op ?? '')
  if (op === 'screenshot') {
    const target = `/tmp/desktop-${Date.now()}.png`
    await run('import', ['-display', DISPLAY, '-window', 'root', target])
    const { stdout } = await run('base64', ['-w', '0', target])
    await run('rm', ['-f', target])
    return { ok: true, png: stdout.trim() }
  }
  if (op === 'click') {
    const x = Number(body.x ?? 0)
    const y = Number(body.y ?? 0)
    await xdo('mousemove', String(Math.round(x)), String(Math.round(y)), 'click', '1')
    return { ok: true }
  }
  if (op === 'type') {
    await xdo('type', '--delay', '40', String(body.text ?? ''))
    return { ok: true }
  }
  if (op === 'key') {
    await xdo('key', String(body.key ?? 'Return'))
    return { ok: true }
  }
  if (op === 'open') {
    const url = String(body.url ?? '').trim()
    if (!/^https?:\/\//.test(url)) throw new Error('url must start with http:// or https://')
    // Spawned directly, never through a shell: the address is one argument, never parsed.
    const args = ['--no-sandbox', '--kiosk', '--window-size=1280,800', ...(PROXY === '' ? [] : [`--proxy-server=${PROXY}`]), url]
    spawn('chromium', args, { env: { ...process.env, DISPLAY }, detached: true, stdio: 'ignore' }).unref()
    return { ok: true }
  }
  throw new Error(`unknown op ${op}`)
}

/**
 * The largest request read, in bytes. The API's own bound is 1 MiB and the machine service
 * writes a letter outside ASCII as an escape, up to three times longer: 4 MiB holds both.
 */
const MAX_REQUEST_BYTES = 4 * 1024 * 1024

/**
 * Read a request's body: its bytes whole, decoded once, so a letter split between two chunks stays itself.
 * @param req - incoming request.
 * @returns the text; undefined when it is too large (the rest is read and dropped, so the
 * caller gets its answer); null when the caller left before its end: nothing is to be run.
 */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) {
        chunks.length = 0
        resolve(undefined)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', () => { resolve(null) })
    req.on('close', () => { resolve(null) })
  })
}

const server = createServer((req, res) => {
  const reply = (status, body) => {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
    res.end(payload)
  }
  if (TOKEN !== '' && req.headers['x-agent-token'] !== TOKEN) {
    reply(403, { error: 'an agent token is required' })
    return
  }
  if (req.method === 'GET' && req.url === '/health') {
    reply(200, { ok: true })
    return
  }
  if (req.method !== 'POST') {
    reply(404, { error: 'unknown path' })
    return
  }
  void (async () => {
    const raw = await readBody(req)
    if (raw === null) return
    if (raw === undefined) {
      reply(413, { error: 'the action is too large' })
      return
    }
    try {
      reply(200, await command(JSON.parse(raw === '' ? '{}' : raw)))
    } catch (error) {
      // Its own words go to stderr; the caller reads one sentence.
      process.stderr.write(`desktop-agent: an action failed: ${error instanceof Error ? error.message : String(error)}\n`)
      reply(400, { error: 'the action failed' })
    }
  })()
})

// The loopback unless told: a capture desktop, reached over the front network, says DESKTOP_HOST=0.0.0.0.
server.listen(PORT, process.env.DESKTOP_HOST ?? '127.0.0.1', () => {
  console.log(`desktop agent: listening on ${PORT}, display ${DISPLAY}`)
})
