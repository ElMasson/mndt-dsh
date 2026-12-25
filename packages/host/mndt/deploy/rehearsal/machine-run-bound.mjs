#!/usr/bin/env node
/**
 * E of the 14th, on a running rehearsal stack. (1-4) A member's turn opens a page
 * on their computer and is still running (fake-llm « sonde-pc-longue », then 40 s);
 * its message is deleted (the turn stops) and the owner's turn, queued behind, runs
 * only once the stopped run's record is removed, which never comes back
 * (pc-run-order, run-order.mjs); nothing on the owner's computer (pc-run-bound).
 * (5) A finished run's token, on this image's own connector: refused while another
 * person's turn runs (pc-run-token-binds). (6) What the agents' computer no longer does
 * for an agent (lot 1a, 25/12): a click, a text typed, the desktop, a command, and a tool
 * nobody serves, asked by the model in a turn, then asked of the API by the connector
 * itself, past the tool list (pc-closed-actions). (7) The sites the owner named: in a
 * member's turn, an address off the list, a datum carried in one, a redirect off it, a
 * private address and plain http are refused in the host's words; a listed page opens (pc-sites).
 * pc-run-timeout-bound is gone with the desktop: no action an agent has lasts past the
 * engine's 60 s per tool call (a page opens or fails in 25 s). A call left in flight past
 * its run stays covered by machineActorSwitch.spec.ts.
 *
 *   machine-run-bound.mjs <project> <owner> <operator>
 *
 * Run by machines-checks.sh after its idle check: the owner's computer is stopped
 * then. Prints one OK or KO line per check; exit 1 when one is KO.
 */
import { execFileSync, spawn } from 'node:child_process'
import { orderFaults, stepsOf, WATCHER } from './run-order.mjs'

const [project, owner, operator] = process.argv.slice(2)
if (!project || !owner || !operator) {
  console.error('usage: machine-run-bound.mjs <project> <owner> <operator>')
  process.exit(2)
}
const API = 'http://127.0.0.1:18080/mndt-api'
let failed = 0
const check = (name, ok, detail) => {
  console.log(`${ok ? 'OK' : 'KO'}  ${name}  ${detail}`)
  if (!ok) failed = 1
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** @param method - HTTP method. @param path - API path. @param who - as whom. @param body - JSON body. */
async function api(method, path, who, body) {
  const answer = await fetch(`${API}${path}`, {
    method,
    headers: { 'x-forwarded-email': who, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(120_000),
  })
  const text = await answer.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text.slice(0, 200) } }
  return { status: answer.status, body: parsed }
}

/** @returns the fake LLM's log. */
const fakeLog = () => execFileSync('sh', ['-c', `docker logs ${project}-fakellm 2>&1`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
/**
 * @returns the workbench's operator log, where the host's « host-mndt: » lines go (rehearse.sh
 * plugin-loaded reads it too), the previous start's (.1) first; empty when it cannot be read.
 */
const operatorLog = () => {
  try {
    return execFileSync('docker', ['exec', `${project}-workbench`, 'sh', '-c', 'f="${DSH_MNDT_WEB_LOG:-/run/mndt-launch/web.log}"; cat "$f.1" "$f" 2>/dev/null'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } catch {
    return ''
  }
}
/** @param who - a member. @returns their computer's state. */
const machineOf = async who => (await api('GET', '/me/machine', who)).body?.state

const opensBefore = (fakeLog().match(/^fake-llm machine-open$/gm) ?? []).length
const ownerBefore = await machineOf(owner)

// An agent with the computer, in a channel that allows it, where both members write.
const template = ((await api('GET', '/agents', owner)).body.agents ?? []).find(agent => agent.handle === 'assistant')
const created = await api('POST', '/agents', owner, {
  handle: 'pcnav', name: 'Navigateur', provider: template?.provider, model: template?.model, eurPerMonth: 5, connectors: ['machine'],
})
const agent = created.body.agent
const room = (await api('POST', '/channels', owner, { name: 'pc-tour', agents: agent ? [agent.id] : [], members: [owner, operator] })).body.channel
const allowed = room ? await api('POST', `/channels/${room.id}/connectors`, owner, { add: ['machine'] }) : { status: 0 }
check('pc-run-setup', created.status === 201 && room !== undefined && allowed.status === 200 && ownerBefore === 'stopped',
  `agent ${created.status}, channel ${room ? 'created' : 'absent'}, machine allowed ${allowed.status}, the owner's computer ${ownerBefore}`)
if (agent === undefined || room === undefined) process.exit(1)

// 1. The member's turn opens the page on their computer, then goes on for 40 s.
const asked = (await api('POST', `/channels/${room.id}/messages`, operator, { text: '@pcnav ouvre la page sonde-pc-longue sonde-attente-40' })).body.message
let opened = false
for (let i = 0; i < 90 && !opened; i += 1) {
  opened = (fakeLog().match(/^fake-llm machine-open$/gm) ?? []).length > opensBefore && (await machineOf(operator)) === 'running'
  if (!opened) await sleep(2000)
}
const openedAt = Date.now()
// The record as deployed, during the run: mode 600, its owner the uid the connectors run as.
const inside = cmd => { try { return execFileSync('docker', ['exec', `${project}-workbench`, 'sh', '-c', cmd], { encoding: 'utf8' }).trim() } catch { return '' } }
const record = inside('stat -c "%a %u" /state/actor/mission-actor.json')
const connectorUids = inside('for p in /proc/[0-9]*; do grep -qa machine-mcp.mjs $p/cmdline 2>/dev/null && stat -c %u $p; done | sort -u | tr "\n" " "').trim()
const leftovers = inside('ls /state/actor | grep -c "\\.tmp$" || true')
check('pc-run-record', record.startsWith('600 ') && connectorUids !== '' && connectorUids.split(' ').every(uid => uid === record.split(' ')[1]) && leftovers === '0',
  `the run record « ${record} » (mode, owner uid); the machine connector runs as uid « ${connectorUids} »; .tmp left: ${leftovers}`)
// The published record, watched from before the stop, inside the workbench (its token is never read out).
const watcher = spawn('docker', ['exec', '-i', `${project}-workbench`, 'node', '-e', WATCHER, '/state/actor/mission-actor.json'], { stdio: ['pipe', 'pipe', 'inherit'] })
let watched = ''
watcher.stdout.on('data', (chunk) => { watched += String(chunk) })
const watchClosed = new Promise((resolve) => { watcher.on('close', resolve); watcher.on('error', resolve) })
for (let i = 0; i < 100 && !watched.includes('\n'); i += 1) await sleep(100)
// 2. The owner's turn, queued behind; then the member's message is deleted: its turn stops.
const next = (await api('POST', `/channels/${room.id}/messages`, owner, { text: '@pcnav sonde-attente-5 et pour moi, rien sur l ordinateur' })).body.message
// The API's deletion (api.ts: POST …/messages/<id>/delete), which stops the message's turn.
const deleted = await api('POST', `/channels/${room.id}/messages/${asked?.id}/delete`, operator, {})
// 3. In what order the record passes from the stopped run to the owner's (pc-run-order, judged
// once the stopped call's wait is over): the stopped run may let go before its tool ended,
// so the owner's turn may run beside it, but never before the stopped run's record is
// removed; that record never comes back; and the owner's computer stays stopped all along.
const recordActor = () => inside('cat /state/actor/mission-actor.json 2>/dev/null | node -e "let t=\'\';process.stdin.on(\'data\',d=>t+=d).on(\'end\',()=>{try{process.stdout.write(String(JSON.parse(t).actor??\'\'))}catch{}})"')
const ownerComputer = []
let ownerTurn
for (let i = 0; i < 120; i += 1) {
  ownerComputer.push(await machineOf(owner))
  const messages = (await api('GET', `/channels/${room.id}/messages`, owner)).body.messages ?? []
  ownerTurn = messages.find(message => message.id === next?.id)?.turns?.[0]
  if (ownerTurn !== undefined && !['queued', 'running'].includes(ownerTurn.status) && Date.now() - openedAt > 50_000) break
  await sleep(1000)
}
watcher.stdin.end()
await Promise.race([watchClosed, sleep(10_000)])

// 4. Past the time the stopped turn would have gone on: nothing on the owner's computer.
await sleep(Math.max(0, 50_000 - (Date.now() - openedAt)))
const ownerAfter = await machineOf(owner)
const messages = (await api('GET', `/channels/${room.id}/messages`, owner)).body.messages ?? []
const activity = messages.find(message => message.id === next?.id)?.turns?.[0]?.machineActivity ?? []
const operatorRead = operatorLog()
const workbench = execFileSync('sh', ['-c', `docker logs --since 3m ${project}-workbench 2>&1`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) + operatorRead
const tokenSeen = /x-mndt-run-token|"token":"[0-9a-f]{48}"/.test(workbench + fakeLog())
check('pc-run-bound', ownerAfter === 'stopped' && activity.length === 0,
  `after the wait: the owner's computer ${ownerAfter} (stopped expected: the stopped turn did nothing on it), the owner's turn carries ${activity.length} computer action(s)`)
ownerComputer.push(ownerAfter)
const seen = stepsOf(watched, operator, owner)
const faults = orderFaults(seen, { status: ownerTurn?.status, computer: ownerComputer, actions: activity.length })
if (!opened) faults.unshift('the member\'s call opened no page')
if (deleted.status >= 300) faults.unshift(`the member's message was not deleted (${deleted.status})`)
check('pc-run-order', faults.length === 0,
  `the published record around the stop: ${seen.steps.join(' → ') || 'never read'} (at most ${seen.gap} ms between two reads); the owner's turn ${ownerTurn?.status ?? 'absent'}, their computer read ${ownerComputer.length} times: ${[...new Set(ownerComputer)].join(', ')}${faults.length === 0 ? '' : `; WRONG: ${faults.join('; ')}`}`)
// An operator log that cannot be read, or is empty, proves nothing: a KO, never an « absent ».
check('pc-run-token-unseen', operatorRead.trim() !== '' && !tokenSeen,
  `the run's token in the workbench's or the fake model's logs: ${operatorRead.trim() === '' ? 'operator log empty or unreadable' : tokenSeen ? 'FOUND' : 'absent'}`)

// 5. A finished run's token, on this image's own machine connector (pc-run-token-binds): the
// probe keeps the record of a real running turn of the member, waits for a real running turn
// of the owner, then starts the image's machine-mcp.mjs inside the workbench on the kept
// record and asks one capture. The API serves the running run's token only (403
// machine-run-ended): nothing on the owner's computer. Turns held by fake-llm
// (« sonde-attente-<s> »); no token is ever printed.
const recordWho = () => {
  const actor = recordActor()
  return actor === operator ? 'member' : actor === owner ? 'owner' : 'none'
}
const waitRecord = async (who, seconds) => {
  for (let i = 0; i < seconds * 2; i += 1) {
    if (recordWho() === who) return true
    await sleep(500)
  }
  return false
}
const copyRecord = () => inside('cp /state/actor/mission-actor.json /tmp/probe-actor.json && chmod 600 /tmp/probe-actor.json && echo copied') === 'copied'
const ownerBeforeProbe = await machineOf(owner)
const holdMember = (await api('POST', `/channels/${room.id}/messages`, operator, { text: '@pcnav sonde-attente-25 tiens le dossier' })).body.message
const memberHeld = await waitRecord('member', 60) && copyRecord()
const connector = spawn('docker', ['exec', '-i', `${project}-workbench`, 'sh', '-c',
  'set -a; [ -f /state/connectors/machine.env ] && . /state/connectors/machine.env; set +a; '
  + 'export MACHINES_MODE=pc MNDT_ACTOR_FILE=/tmp/probe-actor.json MNDT_GATEWAY_SECRET_FILE=/run/secrets/mndt-gateway; '
  + 'exec node /app/packages/host/mndt/deploy/machine-mcp.mjs'], { stdio: ['pipe', 'pipe', 'ignore'] })
const answers = new Map()
let buffered = ''
connector.stdout.on('data', (chunk) => {
  buffered += chunk
  let line
  while ((line = buffered.indexOf('\n')) >= 0) {
    const text = buffered.slice(0, line); buffered = buffered.slice(line + 1)
    try { const message = JSON.parse(text); if (message.id !== undefined) answers.set(message.id, message) } catch { /* not a message */ }
  }
})
const send = message => connector.stdin.write(`${JSON.stringify(message)}\n`)
const answerOf = async (id, seconds) => {
  for (let i = 0; i < seconds * 2 && !answers.has(id); i += 1) await sleep(500)
  return answers.get(id)
}
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'machine-run-bound', version: '1' } } })
const initialized = (await answerOf(1, 30))?.result !== undefined
send({ jsonrpc: '2.0', method: 'notifications/initialized' })
// The owner's turn, queued behind the member's held one: its run publishes once the member's ends.
const holdOwner = (await api('POST', `/channels/${room.id}/messages`, owner, { text: '@pcnav sonde-attente-60 garde le dossier' })).body.message
const ownerHeld = await waitRecord('owner', 60)
send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'machine_browser_screenshot', arguments: {} } })
const answered = await answerOf(2, 90)
connector.stdin.end(); connector.kill()
// A refusal comes back as the call's error (ToolRefusal), a served capture as its result.
const failedCall = answered?.error !== undefined || answered?.result?.isError === true
const words = String(answered?.error?.message ?? (answered?.result?.content ?? []).map(part => String(part.type === 'text' ? part.text ?? '' : `[${part.type}]`)).join(' '))
  .replace(/\s+/g, ' ').slice(0, 160)
const refused = failedCall && words.includes('ce tour est terminé')
let ownerHeldTurn
for (let i = 0; i < 90; i += 1) {
  const messages = (await api('GET', `/channels/${room.id}/messages`, owner)).body.messages ?? []
  ownerHeldTurn = messages.find(message => message.id === holdOwner?.id)?.turns?.[0]
  if (ownerHeldTurn !== undefined && !['queued', 'running'].includes(ownerHeldTurn.status)) break
  await sleep(1000)
}
const ownerAfterProbe = await machineOf(owner)
const ownerActions = (ownerHeldTurn?.machineActivity ?? []).length
check('pc-run-token-binds', ownerBeforeProbe === 'stopped' && initialized && memberHeld && ownerHeld
  && refused && ownerAfterProbe === 'stopped' && ownerActions === 0,
  `the image's machine-mcp.mjs (initialized ${initialized}) on the member's finished turn's record (${memberHeld}), while the owner's turn runs (${ownerHeld}); the capture: ${answered === undefined ? 'no answer' : `${failedCall ? 'refused' : 'served'} « ${words} »`}; the owner's computer ${ownerBeforeProbe} → ${ownerAfterProbe}, the owner's turn ${ownerHeldTurn?.status ?? 'absent'} with ${ownerActions} computer action(s)`)
void holdMember

// 6. The closed actions (lot 1a). Asked by the model in a member's turn: refused where the
// call passes, in the host's words. Then by the connector itself, on that very running turn's
// record: the API refuses them too, so a tool list that grew by mistake opens nothing.
const SENTENCE = 'Je ne peux pas faire cette action depuis mndt pour le moment.'
const CLOSED = ['machine_browser_click', 'machine_browser_type', 'machine_desktop_open', 'machine_terminal_run']
await api('POST', `/channels/${room.id}/messages`, operator, { text: '@pcnav sonde-pc-fermee sonde-attente-40' })
const probed = () => new Map([...fakeLog().matchAll(/TOOL-RESULT pcfermee mcp__machine__(\S+): ([^\n]*)/g)].map(m => [m[1], m[2]]))
for (let i = 0; i < 90 && probed().size < CLOSED.length + 1; i += 1) await sleep(1000)
const results = probed()
const inTurn = CLOSED.every(tool => (results.get(tool) ?? '').includes(SENTENCE))
// A tool nobody serves: refused by the host, or unknown to the engine; never run.
const unknown = results.get('machine_transfer') ?? 'no result'
const unknownRefused = unknown.includes(SENTENCE) || /unknown tool|not found|UNKNOWN_TOOL/i.test(unknown)
const liveRecord = recordWho() === 'member' && copyRecord()
const direct = spawn('docker', ['exec', '-i', `${project}-workbench`, 'sh', '-c',
  'set -a; [ -f /state/connectors/machine.env ] && . /state/connectors/machine.env; set +a; '
  + 'export MACHINES_MODE=pc MNDT_ACTOR_FILE=/tmp/probe-actor.json MNDT_GATEWAY_SECRET_FILE=/run/secrets/mndt-gateway; '
  + 'exec node /app/packages/host/mndt/deploy/machine-mcp.mjs'], { stdio: ['pipe', 'pipe', 'ignore'] })
let directOut = ''
direct.stdout.on('data', (chunk) => { directOut += chunk })
direct.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'machine-run-bound', version: '1' } } })}\n`)
for (const [index, name] of CLOSED.entries()) {
  direct.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10 + index, method: 'tools/call', params: { name, arguments: { selector: 'a', text: 'x', url: 'https://example.org/', wait_ms: 0, command: 'echo sonde' } } })}\n`)
}
const refusedDirect = () => directOut.split('\n').filter(line => /"id":1\d[,}]/.test(line) && line.includes('"error"') && line.includes(SENTENCE)).length
for (let i = 0; i < 60 && refusedDirect() < CLOSED.length; i += 1) await sleep(500)
direct.stdin.end(); direct.kill()
inside('rm -f /tmp/probe-actor.json')
check('pc-closed-actions', inTurn && unknownRefused && liveRecord && refusedDirect() === CLOSED.length,
  `asked by the model: ${CLOSED.map(tool => `${tool} « ${(results.get(tool) ?? 'no result').slice(0, 70)} »`).join(', ')}; a tool nobody serves « ${unknown.slice(0, 70)} »; `
    + `asked of the API by the connector on the running turn's record (${liveRecord}): ${refusedDirect()} of ${CLOSED.length} refused in the host's words`)

// 7. The sites the owner named (machines-rehearsal.sh writes the list): the six addresses of
// fake-llm's SITES_PROBE, asked by the model in a member's turn, in that order.
const OFF = 'pas dans la liste des sites ouverts aux agents'
const EXPECTED = [['off the list', OFF], ['a datum in an address', OFF], ['a redirect off the list', OFF], ['a private address', OFF], ['plain http', 'il faut une adresse https']]
await api('POST', `/channels/${room.id}/messages`, operator, { text: '@pcnav sonde-pc-sites' })
const visited = () => [...fakeLog().matchAll(/TOOL-RESULT pcsites mcp__machine__machine_browser_open: ([^\n]*)/g)].map(m => m[1])
for (let i = 0; i < 180 && visited().length < EXPECTED.length + 1; i += 1) await sleep(1000)
const visits = visited()
const wrong = EXPECTED.flatMap(([name, sentence], index) => ((visits[index] ?? '').includes(sentence) ? [] : [`${name} « ${(visits[index] ?? 'no result').slice(0, 90)} »`]))
const listed = visits[EXPECTED.length] ?? 'no result'
const listedOpened = listed !== 'no result' && !/^Error|refus|pas dans la liste|the call failed/i.test(listed)
check('pc-sites', wrong.length === 0 && listedOpened,
  `${EXPECTED.length - wrong.length} of ${EXPECTED.length} refused in the host's words${wrong.length === 0 ? '' : ` (not: ${wrong.join(', ')})`}; example.org « ${listed.slice(0, 90)} »`)

// After installation: the connector copies the workbench runs are this image's (create-tenant.sh ran).
const copies = (operatorLog()
  .match(/host-mndt: the connector copies in [^\n]*/g) ?? []).at(-1) ?? ''
check('tool-copies-current', copies.endsWith("are this image's"), `the workbench's last word on its tools folder: « ${copies || 'none'} »`)

await api('POST', '/me/machine/stop', operator, {})
process.exit(failed)
