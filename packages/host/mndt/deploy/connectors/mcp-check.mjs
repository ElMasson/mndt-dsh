#!/usr/bin/env node
/**
 * Check one mounted connector the way the workbench runs it, without a model.
 *
 *   node mcp-check.mjs [--discover] [--refuse <tool>] [--call <tool>] [--actor <email> --actor-file <path>] -- <command...>
 *
 * Starts the command (the connector's own `sh -lc` row, proxy included), sends
 * initialize then tools/list, and prints the visible tool names. --refuse asks
 * for a tool the proxy must refuse: the call is answered by the proxy and never
 * reaches the server. --call makes one real read and prints only its size or
 * its error, never its content. --actor writes the person a turn would act for
 * into --actor-file first (Office 365 in application mode reads that mailbox).
 *
 * --discover first sends the newer protocol's probe (server/discover), as the
 * engine's MCP client does at every start, and prints how long the connector
 * took to answer it. Unanswered within 2 s (MCP_CHECK_DISCOVER_MS) it fails:
 * the engine would wait its whole request timeout (60 s) before the classic
 * handshake, so the connector's tools would arrive a minute after each start.
 * The check itself never waits more than those 2 s for it.
 *
 * Nothing secret is printed: the env file is sourced by the command itself.
 * Exit 0 when every step passed, 1 otherwise.
 */
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const argv = process.argv.slice(2)
const separator = argv.indexOf('--')
const options = separator < 0 ? [] : argv.slice(0, separator)
const command = separator < 0 ? argv : argv.slice(separator + 1)
/** @param name - option name. @returns its value, or ''. */
const option = (name) => {
  const at = options.indexOf(name)
  return at < 0 ? '' : (options[at + 1] ?? '')
}
// Every option is known, or the check does not run: an option ignored in
// silence (an older copy of this file did so with --discover) passes for a
// check that was never made. Code 2, the option named, nothing started.
const WITH_VALUE = ['--refuse', '--call', '--actor', '--actor-file']
const FLAGS = ['--discover']
for (let at = 0; at < options.length; at += 1) {
  const name = options[at]
  if (WITH_VALUE.includes(name)) {
    if (at + 1 >= options.length) {
      process.stderr.write(`mcp-check: option ${name} needs a value: nothing was sent\n`)
      process.exit(2)
    }
    at += 1
  } else if (!FLAGS.includes(name)) {
    process.stderr.write(`mcp-check: unknown option ${String(name).slice(0, 64)}: nothing was sent\n`)
    process.exit(2)
  }
}
const refuse = option('--refuse')
const call = option('--call')
const actor = option('--actor')
const actorFile = option('--actor-file')
const discover = options.includes('--discover')
const discoverMs = Number(process.env.MCP_CHECK_DISCOVER_MS ?? 2000)
const timeoutMs = Number(process.env.MCP_CHECK_TIMEOUT_MS ?? 90_000)

if (command.length === 0) {
  process.stderr.write('usage: mcp-check.mjs [--discover] [--refuse <tool>] [--call <tool>] [--actor <email> --actor-file <f>] -- <command...>\n')
  process.exit(2)
}
// --discover is a read-only probe on its own: it refuses, itself, to be
// combined with a real tools/call (--refuse, --call) or with writing a file
// (--actor, --actor-file), so the guarantee never rests on the caller.
const mixed = ['--refuse', '--call', '--actor', '--actor-file'].filter(name => options.includes(name))
if (discover && mixed.length > 0) {
  process.stderr.write(`mcp-check: --discover runs alone, without ${mixed.join(', ')}: nothing was sent\n`)
  process.exit(2)
}
if (actor !== '' && actorFile !== '') writeFileSync(actorFile, JSON.stringify({ actor }), { mode: 0o600 })

const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
let stderr = ''
child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-2000) })
const pending = new Map()
createInterface({ input: child.stdout }).on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  const resolve = pending.get(message?.id)
  if (resolve !== undefined) { pending.delete(message.id); resolve(message) }
})
let ended = false
child.on('exit', () => {
  ended = true
  for (const resolve of pending.values()) resolve({ error: { message: 'the connector exited' } })
  pending.clear()
})

let next = 1
/** @param method - JSON-RPC method. @param params - its params. @returns the answer. */
function request(method, params) {
  const id = next++
  return new Promise((resolve) => {
    if (ended) { resolve({ error: { message: 'the connector exited' } }); return }
    pending.set(id, resolve)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}

/** @param answer - a tools/call answer. @returns its text, joined. */
const textOf = (answer) => (answer.result?.content ?? []).map(part => part?.text ?? '').join(' ')

/** @returns the connector's last stderr lines, never in --discover mode (they can carry a secret). */
const stderrNote = () => {
  if (discover) return '  voir le journal du workbench'
  return stderr.trim() === '' ? '' : `  dernier message du serveur : ${stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`
}
const timer = setTimeout(() => {
  console.log(`echec : pas de reponse en ${Math.round(timeoutMs / 1000)} s`)
  if (stderrNote() !== '') console.log(stderrNote())
  child.kill()
  process.exit(1)
}, timeoutMs)

let ok = true
if (discover) {
  const started = Date.now()
  const answer = await Promise.race([
    request('server/discover', { _meta: {} }),
    new Promise(resolve => { setTimeout(() => { resolve(undefined) }, discoverMs) }),
  ])
  const took = Date.now() - started
  if (answer === undefined) {
    console.log(`sonde server/discover : ECHEC, pas de reponse en ${Math.round(discoverMs / 1000)} s : le moteur attendrait 60 s a chaque demarrage avant de charger les outils de ce connecteur`)
    ok = false
  } else if (answer.error?.message === 'the connector exited') {
    console.log('sonde server/discover : ECHEC, le connecteur s\'est arrete')
    ok = false
  } else {
    console.log(`sonde server/discover : ok, reponse en ${took} ms (${answer.error === undefined ? 'resultat' : `erreur ${answer.error.code ?? ''}`.trim()})`)
  }
}
const init = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mcp-check', version: '1' } })
if (init.error !== undefined || init.result === undefined) {
  console.log(discover ? 'echec : initialize a echoue, voir le journal du workbench' : `echec : initialize : ${init.error?.message ?? 'pas de resultat'}`)
  if (!discover && stderrNote() !== '') console.log(stderrNote())
  process.exit(1)
}
child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
const listed = await request('tools/list', {})
const names = (listed.result?.tools ?? []).map(tool => tool.name).sort()
if (listed.error !== undefined || names.length === 0) {
  console.log(`echec : tools/list : ${listed.error?.message ?? 'aucun outil visible'}`)
  ok = false
} else {
  console.log(`outils visibles (${names.length}) : ${names.join(', ')}`)
}
if (refuse !== '') {
  const answer = await request('tools/call', { name: refuse, arguments: {} })
  const refused = answer.result?.isError === true && textOf(answer).includes('Je ne peux pas faire cette action depuis mndt')
  console.log(refused ? `refus ${refuse} : ok, refuse par le proxy` : `refus ${refuse} : ECHEC, l'appel n'a pas ete refuse`)
  ok &&= refused
}
if (call !== '') {
  const answer = await request('tools/call', { name: call, arguments: {} })
  // Some servers answer a failed upstream call as a normal result whose text is
  // a JSON object with an `error` key (Dolibarr does): that is a failure too,
  // and only its error fields are printed.
  let reported
  try {
    const parsed = JSON.parse(textOf(answer))
    if (parsed !== null && typeof parsed === 'object' && 'error' in parsed) {
      reported = ['error', 'status', 'message', 'details'].map(key => parsed[key]).filter(value => value !== undefined).map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' ')
    }
  } catch { /* not JSON: a plain answer */ }
  if (answer.error !== undefined || answer.result?.isError === true || reported !== undefined) {
    console.log(`appel ${call} : erreur : ${(reported ?? answer.error?.message ?? textOf(answer)).slice(0, 300)}`)
    ok = false
  } else {
    console.log(`appel ${call} : ok (${textOf(answer).length} caracteres recus, non affiches)`)
  }
}
clearTimeout(timer)
child.stdin.end()
child.kill()
process.exit(ok ? 0 : 1)
