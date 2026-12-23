#!/usr/bin/env node
/**
 * The relay between the members' PCs and the space's host. Two doors:
 *
 * - PUBLIC_PORT, reached through the edge router on `/pc-link` alone: the PCs,
 *   each opening its own connection. Nothing is asked of them here: the host
 *   proves who each one is.
 * - HOST_PORT, on the inside network only: the host's one connection, by a token.
 *
 * It keeps no state, holds no key of the space and calls no one: it numbers the
 * PCs' connections and carries text frames. It can cut or read what passes, never
 * make nor change it (both ends sign). It logs events, never an address nor a
 * frame.
 *
 *   RELAY_TOKEN_FILE=/run/secrets/token PUBLIC_PORT=8080 HOST_PORT=8081 node server.mjs
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'

const SUBPROTOCOL = 'mndt-pc.v1'
const PATH = '/pc-link'
const MAX_FIRST_FRAME = 4 * 1024
const MAX_FRAME = 256 * 1024
/** The host's frame wraps a PC's, as a JSON string. */
const MAX_HOST_FRAME = 2 * MAX_FRAME + 1024
const MAX_PCS = 200
const MAX_OPENINGS_PER_MINUTE = 10
const BEAT_MS = Number(process.env.RELAY_BEAT_MS ?? 25_000)
/** What may wait to be written to one end before it is taken for stuck. */
const MAX_BUFFERED = 4 * 1024 * 1024
const NO_HOST = 4503
const TOO_MANY = 4429
const PROTOCOL = 4400

/** @returns the token the host presents. The relay does not start without one. */
function readToken() {
  const path = process.env.RELAY_TOKEN_FILE ?? ''
  let token = ''
  try { token = readFileSync(path, 'utf8').trim() } catch { /* said below */ }
  if (token.length < 32) {
    process.stderr.write('pc-relay: RELAY_TOKEN_FILE gives no token of 32 characters: not started\n')
    process.exit(2)
  }
  return token
}

const digest = text => createHash('sha256').update(text).digest()
const EXPECTED = digest(`Bearer ${readToken()}`)
const say = line => { process.stdout.write(`pc-relay: ${line}\n`) }

/** The host's connection, one at a time. */
let host
let numbered = 0
/** @type {Map<number, { socket: WebSocket, limit: number, alive: boolean }>} */
const pcs = new Map()
/** @type {Map<string, number[]>} openings of the last minute, by network address. */
const openings = new Map()

/** Refuse an upgrade with a plain answer. */
function refuse(socket, status, reason) {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
}

/**
 * The PC's address as the edge router saw it: the last one it added. Used to
 * count openings only, never logged.
 */
function addressOf(request) {
  const forwarded = request.headers['x-forwarded-for']
  const last = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded ?? '').split(',').at(-1)?.trim()
  return last || (request.socket.remoteAddress ?? '')
}

/** @returns whether this address opened too many connections in the last minute. */
function tooMany(address) {
  const now = Date.now()
  const recent = (openings.get(address) ?? []).filter(at => at > now - 60_000)
  if (recent.length >= MAX_OPENINGS_PER_MINUTE) return true
  openings.set(address, [...recent, now])
  return false
}

function toHost(frame) {
  if (host?.readyState !== WebSocket.OPEN) return
  if (host.bufferedAmount > MAX_BUFFERED) { host.terminate(); return }
  host.send(JSON.stringify(frame))
}

const publicSockets = new WebSocketServer({
  noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false, clientTracking: false,
  handleProtocols: protocols => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
})
const hostSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_HOST_FRAME, perMessageDeflate: false, clientTracking: false })

const notFound = (_request, response) => { response.writeHead(404, { 'content-length': '0' }).end() }
const publicDoor = createServer({ maxHeaderSize: 8 * 1024, headersTimeout: 10_000 }, notFound)
const hostDoor = createServer({ maxHeaderSize: 8 * 1024 }, (request, response) => {
  if (request.method === 'GET' && request.url === '/health') { response.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return }
  notFound(request, response)
})

publicDoor.on('upgrade', (request, socket, head) => {
  socket.on('error', () => { socket.destroy() })
  // The exact path, with nothing after it: an address is logged by the edge.
  if (request.url !== PATH) { refuse(socket, 404, 'Not Found'); return }
  // A page never opens this connection: the program sends no origin.
  if (request.headers.origin !== undefined) { refuse(socket, 403, 'Forbidden'); return }
  const asked = (request.headers['sec-websocket-protocol'] ?? '').split(',').map(name => name.trim())
  if (!asked.includes(SUBPROTOCOL)) { refuse(socket, 400, 'Bad Request'); return }
  const address = addressOf(request)
  if (tooMany(address) || pcs.size >= MAX_PCS) { refuse(socket, 429, 'Too Many Requests'); return }
  publicSockets.handleUpgrade(request, socket, head, (pc) => {
    pc.on('error', () => { pc.terminate() })
    if (host?.readyState !== WebSocket.OPEN) { pc.close(NO_HOST); return }
    numbered += 1
    const id = numbered
    const entry = { socket: pc, limit: MAX_FIRST_FRAME, alive: true }
    pcs.set(id, entry)
    toHost({ k: 'open', c: id, a: address })
    pc.on('pong', () => { entry.alive = true })
    pc.on('message', (data, binary) => {
      if (!pcs.has(id)) return
      entry.alive = true
      if (binary || data.length > entry.limit) { drop(id, PROTOCOL); toHost({ k: 'close', c: id }); return }
      toHost({ k: 'data', c: id, d: data.toString('utf8') })
    })
    pc.on('close', () => { if (pcs.delete(id)) toHost({ k: 'close', c: id }) })
  })
})

/** End one PC's connection; one that does not close is cut. */
function drop(id, code) {
  const entry = pcs.get(id)
  if (entry === undefined) return
  pcs.delete(id)
  entry.socket.close(code)
  setTimeout(() => { entry.socket.terminate() }, 5000).unref()
}

hostDoor.on('upgrade', (request, socket, head) => {
  socket.on('error', () => { socket.destroy() })
  if (request.url !== '/host' || !timingSafeEqual(digest(request.headers.authorization ?? ''), EXPECTED)) {
    refuse(socket, 401, 'Unauthorized')
    return
  }
  hostSockets.handleUpgrade(request, socket, head, (link) => {
    // A new host replaces the old one: the PCs prove themselves again, to it.
    const before = host
    host = undefined
    for (const id of [...pcs.keys()]) drop(id, NO_HOST)
    before?.terminate()
    host = link
    say('the host is connected')
    let alive = true
    const beat = setInterval(() => {
      if (!alive) { link.terminate(); return }
      alive = false
      link.ping()
    }, BEAT_MS)
    link.on('pong', () => { alive = true })
    link.on('error', () => { link.terminate() })
    link.on('message', (data) => {
      alive = true
      if (host !== link) return
      let frame
      try { frame = JSON.parse(data.toString('utf8')) } catch { return }
      const entry = pcs.get(frame?.c)
      if (entry === undefined) return
      if (frame.k === 'authed') entry.limit = MAX_FRAME
      else if (frame.k === 'close') drop(frame.c, Number.isInteger(frame.code) && (frame.code === 1000 || (frame.code >= 4000 && frame.code <= 4999)) ? frame.code : PROTOCOL)
      else if (frame.k === 'data' && typeof frame.d === 'string') {
        if (entry.socket.bufferedAmount > MAX_BUFFERED) { drop(frame.c, TOO_MANY); toHost({ k: 'close', c: frame.c }); return }
        entry.socket.send(frame.d)
      }
    })
    link.on('close', () => {
      clearInterval(beat)
      if (host !== link) return
      host = undefined
      say('the host is gone')
      for (const id of [...pcs.keys()]) drop(id, NO_HOST)
    })
  })
})

setInterval(() => {
  for (const [id, entry] of pcs) {
    if (!entry.alive) { pcs.delete(id); entry.socket.terminate(); toHost({ k: 'close', c: id }); continue }
    entry.alive = false
    entry.socket.ping()
  }
  const since = Date.now() - 60_000
  for (const [address, at] of openings) if (at.every(when => when <= since)) openings.delete(address)
}, BEAT_MS).unref()

const listen = (server, port) => new Promise((resolve) => {
  server.listen(Number(port), process.env.RELAY_BIND ?? '0.0.0.0', () => { resolve(server.address().port) })
})
const [publicPort, hostPort] = [await listen(publicDoor, process.env.PUBLIC_PORT ?? 8080), await listen(hostDoor, process.env.HOST_PORT ?? 8081)]
say(`listening: public ${publicPort}, host ${hostPort}`)
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { process.exit(0) })
