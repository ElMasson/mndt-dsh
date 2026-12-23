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
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { isIPv6 } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'

const SUBPROTOCOL = 'mndt-pc.v1'
const PATH = '/pc-link'
const MAX_FIRST_FRAME = 4 * 1024
const MAX_FRAME = 256 * 1024
/** The host's frame wraps a PC's, as a JSON string. */
const MAX_HOST_FRAME = 2 * MAX_FRAME + 1024
/** PCs proven to the host, and connections that proved nothing yet: a stranger never takes a PC's place. */
const MAX_PCS = Number(process.env.RELAY_MAX_PCS ?? 200)
const MAX_UNPROVEN = Number(process.env.RELAY_MAX_UNPROVEN ?? 64)
/** Connections that wait with one PC's pass: side by side, none pushes another out. */
const MAX_PER_PASS = 3
/** How long a pass is worth something (as in src/pc/protocol.ts), and what two clocks may differ by. */
const PASS_S = 7 * 86_400
const CLOCK_S = 3600
/** Openings a minute that ended without a proof, from one network, with a pass or without. */
const MAX_OPENINGS_PER_MINUTE = 10
/** How long a connection may stay without a word. */
const HELLO_MS = Number(process.env.RELAY_HELLO_MS ?? 5000)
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
const TOKEN = readToken()
const EXPECTED = digest(`Bearer ${TOKEN}`)
const say = line => { process.stdout.write(`pc-relay: ${line}\n`) }

/** The host's connection, one at a time. */
let host
let numbered = 0
/**
 * A connection is « new » until the host says more: « pairing » (it asked for a
 * code, the host counts those), then « proven ». `from` is what its openings are
 * counted by, `pass` the PC it comes back as.
 * @type {Map<number, { socket: WebSocket, stage: 'new' | 'pairing' | 'proven', address: string, from: string, pass: string | undefined, at: number, alive: boolean, silent: NodeJS.Timeout | undefined }>}
 */
const pcs = new Map()
/** @type {Map<string, number[]>} openings of the last minute not proven, by network, or by pass and network. */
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
  return networkOf(last || (request.socket.remoteAddress ?? ''))
}

/** @returns an address as one network: whole in IPv4, its /64 in IPv6, which one line holds entire. */
function networkOf(address) {
  const plain = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase()
  if (!isIPv6(plain)) return plain
  // Written one way only: « :: » filled, an IPv4 end as two groups.
  const written = new URL(`http://[${plain}]`).hostname.slice(1, -1)
  const [head, tail] = written.split('::').map(side => (side === '' ? [] : side.split(':')))
  const groups = tail === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
  if (groups.slice(0, 5).every(group => group === '0') && groups[5] === 'ffff') {
    return groups.slice(6).flatMap(group => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join('.')
  }
  return `${groups.slice(0, 4).join(':')}::/64`
}

/**
 * A linked PC comes back with the pass the host gave it: strangers who fill the
 * waiting places, or share its network, do not keep it out. It opens nothing
 * else: the host still asks for the proof, and says when the PC was cut.
 * @returns the PC named by a pass this relay's host made less than its time ago, or undefined.
 */
function passOf(request) {
  const read = /^(([A-Za-z0-9_-]{22})\.(\d{10}))\.([A-Za-z0-9_-]{43})$/.exec(String(request.headers['x-mndt-pass'] ?? ''))
  if (read === null) return undefined
  const [, claims, id, until, proof] = read
  const expected = createHmac('sha256', TOKEN).update(`mndt-pc-pass/1\n${claims}`).digest('base64url')
  if (!timingSafeEqual(digest(proof), digest(expected))) return undefined
  // Past, or further than any pass goes: a clock moved. Its PC comes in as a stranger does, and gets a new one.
  const left = Number(until) - Date.now() / 1000
  return left > 0 && left <= PASS_S + CLOCK_S ? id : undefined
}

/** @returns whether too many connections were opened so in the last minute, without a proof. */
function tooMany(from, at) {
  const recent = (openings.get(from) ?? []).filter(when => when > at - 60_000)
  if (recent.length >= MAX_OPENINGS_PER_MINUTE) return true
  openings.set(from, [...recent, at])
  return false
}

/** An opening that led to a proof is not counted: a whole office comes back from one address. */
function giveBack(entry) {
  const kept = [...openings.get(entry.from) ?? []]
  const index = kept.indexOf(entry.at)
  if (index !== -1) kept.splice(index, 1)
  if (kept.length === 0) openings.delete(entry.from)
  else openings.set(entry.from, kept)
}

const proven = () => [...pcs.values()].filter(entry => entry.stage === 'proven').length
const waitingWith = pass => [...pcs.values()].filter(entry => entry.stage === 'new' && entry.pass === pass).length

/** End a connection from here, and tell the host. */
function end(id, code) {
  drop(id, code)
  toHost({ k: 'close', c: id })
}

/** One more stranger to wait for: the oldest of the network that holds the most places gives its own up. */
function makeRoom() {
  const strangers = [...pcs].filter(([, entry]) => entry.stage === 'new' && entry.pass === undefined)
  if (strangers.length < MAX_UNPROVEN) return
  const held = new Map()
  for (const [, { from }] of strangers) held.set(from, (held.get(from) ?? 0) + 1)
  const most = Math.max(...held.values())
  end(strangers.find(([, { from }]) => held.get(from) === most)[0], TOO_MANY)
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
  // Nothing is held open while there is no one to prove anything to.
  if (host?.readyState !== WebSocket.OPEN) { refuse(socket, 503, 'Service Unavailable'); return }
  const address = addressOf(request)
  const at = performance.now()
  // Its places taken or its openings spent, by a thief maybe: the PC still comes in as a stranger does.
  const named = passOf(request)
  const pass = named !== undefined && waitingWith(named) < MAX_PER_PASS && !tooMany(`${named} ${address}`, at) ? named : undefined
  if (pass === undefined && (proven() >= MAX_PCS || tooMany(address, at))) { refuse(socket, 429, 'Too Many Requests'); return }
  publicSockets.handleUpgrade(request, socket, head, (pc) => {
    pc.on('error', () => { pc.terminate() })
    if (host?.readyState !== WebSocket.OPEN) { pc.close(NO_HOST); return }
    if (pass === undefined) makeRoom()
    numbered += 1
    const id = numbered
    const entry = {
      socket: pc, stage: 'new', address, from: pass === undefined ? address : `${pass} ${address}`, pass, at, alive: true,
      silent: setTimeout(() => { end(id, PROTOCOL) }, HELLO_MS),
    }
    pcs.set(id, entry)
    toHost({ k: 'open', c: id, a: address, p: pass })
    pc.on('pong', () => { entry.alive = true })
    pc.on('message', (data, binary) => {
      if (!pcs.has(id)) return
      entry.alive = true
      clearTimeout(entry.silent)
      if (binary || data.length > (entry.stage === 'proven' ? MAX_FRAME : MAX_FIRST_FRAME)) { end(id, PROTOCOL); return }
      toHost({ k: 'data', c: id, d: data.toString('utf8') })
    })
    pc.on('close', () => { clearTimeout(entry.silent); if (pcs.delete(id)) toHost({ k: 'close', c: id }) })
  })
})

/** The host no longer knows the PC a pass names, or not now: it waits among the strangers, and counts as one. */
function takePass(id, entry) {
  if (entry.stage !== 'new' || entry.pass === undefined) return
  giveBack(entry)
  if (tooMany(entry.address, entry.at)) { end(id, TOO_MANY); return }
  makeRoom()
  entry.pass = undefined
  entry.from = entry.address
}

/** End one PC's connection; one that does not close is cut. */
function drop(id, code) {
  const entry = pcs.get(id)
  if (entry === undefined) return
  pcs.delete(id)
  clearTimeout(entry.silent)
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
      if (frame.k === 'authed') {
        if (proven() >= MAX_PCS) { end(frame.c, TOO_MANY); return }
        entry.stage = 'proven'
        giveBack(entry)
        // The PC is here: what waited before it with the same pass has no more reason to.
        for (const [id, other] of pcs) {
          if (id < frame.c && other.stage === 'new' && other.pass !== undefined && other.pass === entry.pass) end(id, TOO_MANY)
        }
      } else if (frame.k === 'stranger') takePass(frame.c, entry)
      else if (frame.k === 'pairing') entry.stage = 'pairing'
      else if (frame.k === 'close') drop(frame.c, Number.isInteger(frame.code) && (frame.code === 1000 || (frame.code >= 4000 && frame.code <= 4999)) ? frame.code : PROTOCOL)
      else if (frame.k === 'data' && typeof frame.d === 'string') {
        if (entry.socket.bufferedAmount > MAX_BUFFERED) { end(frame.c, TOO_MANY); return }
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
  const since = performance.now() - 60_000
  for (const [address, at] of openings) if (at.every(when => when <= since)) openings.delete(address)
}, BEAT_MS).unref()

const listen = (server, port) => new Promise((resolve) => {
  server.listen(Number(port), process.env.RELAY_BIND ?? '0.0.0.0', () => { resolve(server.address().port) })
})
const [publicPort, hostPort] = [await listen(publicDoor, process.env.PUBLIC_PORT ?? 8080), await listen(hostDoor, process.env.HOST_PORT ?? 8081)]
say(`listening: public ${publicPort}, host ${hostPort}`)
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { process.exit(0) })
