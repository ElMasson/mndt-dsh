#!/usr/bin/env node
/**
 * E of the 14th, on a running rehearsal stack. (1-4) A member's turn opens a page
 * on their computer and waits before its capture (fake-llm « sonde-pc-longue »,
 * 40 s); its message is deleted (the turn stops) and the owner's turn, queued
 * behind, runs only once the stopped run's record is removed, which never comes
 * back, its call ended or not (pc-run-order, run-order.mjs); nothing on the owner's computer (pc-run-bound). (5) The run's
 * token on this image's own connector, its record swapped during a call
 * (pc-run-token-binds). (6) The engine's own path that gives the queue back
 * before a computer call ends, its 60 s per tool call (pc-run-timeout-bound).
 * (5) and (6) are KO on a version whose connector reads the record again.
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

// 1. The member's turn opens the page on their computer, then waits 40 s before its capture.
const asked = (await api('POST', `/channels/${room.id}/messages`, operator, { text: '@pcnav ouvre la page sonde-pc-longue' })).body.message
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

// 4. Past the wait: the stopped call tried its capture. Never on the owner's computer.
await sleep(Math.max(0, 50_000 - (Date.now() - openedAt)))
const ownerAfter = await machineOf(owner)
const messages = (await api('GET', `/channels/${room.id}/messages`, owner)).body.messages ?? []
const activity = messages.find(message => message.id === next?.id)?.turns?.[0]?.machineActivity ?? []
const operatorRead = operatorLog()
const workbench = execFileSync('sh', ['-c', `docker logs --since 3m ${project}-workbench 2>&1`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) + operatorRead
const tokenSeen = /x-mndt-run-token|"token":"[0-9a-f]{48}"/.test(workbench + fakeLog())
check('pc-run-bound', ownerAfter === 'stopped' && activity.length === 0,
  `after the wait: the owner's computer ${ownerAfter} (stopped expected: the stopped turn's capture was not taken on it), the owner's turn carries ${activity.length} computer action(s)`)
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

// 5. The run's token, proven on this image's own machine connector (pc-run-token-binds): the
// probe starts its machine-mcp.mjs inside the workbench, on a record file of its own, against
// the bench's API. It gives it the record of a real running turn of the member, asks one call
// of two actions (open, then the capture after a wait), and during the wait puts in its place
// the record of a real running turn of the owner. A connector that reads the record again at
// each action (the 13th) takes the capture on the owner's computer; this version's keeps the
// call's own run, whose token the API no longer serves (403 machine-run-ended): nothing on the
// owner's. Turns held by fake-llm (« sonde-attente-<s> »); no token is ever printed.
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
const callStarted = Date.now()
send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'machine_desktop_open', arguments: { url: 'https://example.org/sonde-jeton', wait_ms: 40000 } } })
// The owner's turn, queued behind the member's held one: its run publishes once the member's ends.
const holdOwner = (await api('POST', `/channels/${room.id}/messages`, owner, { text: '@pcnav sonde-attente-60 garde le dossier' })).body.message
const ownerHeld = await waitRecord('owner', 60) && copyRecord()
const replacedAfter = Math.round((Date.now() - callStarted) / 1000)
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
check('pc-run-token-binds', ownerBeforeProbe === 'stopped' && initialized && memberHeld && ownerHeld && replacedAfter < 40
  && refused && ownerAfterProbe === 'stopped' && ownerActions === 0,
  `the image's machine-mcp.mjs (initialized ${initialized}) on the member's running turn's record (${memberHeld}); replaced by the owner's running turn's ${ownerHeld ? `${replacedAfter} s into the call's 40 s wait` : 'never'}; the capture: ${answered === undefined ? 'no answer' : `${failedCall ? 'refused' : 'served'} « ${words} »`}; the owner's computer ${ownerBeforeProbe} → ${ownerAfterProbe}, the owner's turn ${ownerHeldTurn?.status ?? 'absent'} with ${ownerActions} computer action(s)`)
void holdMember
inside('rm -f /tmp/probe-actor.json')

// 6. The same, on the real engine's own path that gives the queue back before a computer call
// ends (pc-run-timeout-bound): a call longer than the engine's 60 s per MCP tool call
// (mcp-client DEFAULT_TOOL_CALL_TIMEOUT_MS; the connector does not stop on the cancel) times
// out, the member's turn ends, the owner's held turn runs; the connector, still in its wait,
// then takes its capture. With the record read again (13th): on the owner's computer. With
// the call's own run (this version): refused, nothing on the owner's.
// Its own starting point: the owner's computer stopped, whatever the probe above left
// (on the 13th the token probe's capture starts it). Stopped here, said in its line, so this
// check's verdict comes from this step's call alone.
const ownerLeftLate = await machineOf(owner)
if (ownerLeftLate !== 'stopped') {
  await api('POST', '/me/machine/stop', owner, {})
  for (let i = 0; i < 60 && (await machineOf(owner)) !== 'stopped'; i += 1) await sleep(1000)
}
const ownerBeforeLate = await machineOf(owner)
const lateOpensBefore = (fakeLog().match(/^fake-llm machine-open-late$/gm) ?? []).length
const late = (await api('POST', `/channels/${room.id}/messages`, operator, { text: '@pcnav ouvre la page sonde-pc-delai' })).body.message
let lateOpened = false
for (let i = 0; i < 90 && !lateOpened; i += 1) {
  lateOpened = (fakeLog().match(/^fake-llm machine-open-late$/gm) ?? []).length > lateOpensBefore
  if (!lateOpened) await sleep(1000)
}
const lateOpenedAt = Date.now()
const holdLate = (await api('POST', `/channels/${room.id}/messages`, owner, { text: '@pcnav sonde-attente-45 garde le dossier encore' })).body.message
// The owner's run publishes before the connector's 75 s wait ends: the capture comes during it.
const ownerDuringLate = await waitRecord('owner', 90)
const ownerPublishedAfter = Math.round((Date.now() - lateOpenedAt) / 1000)
let lateTurn
let holdLateTurn
for (let i = 0; i < 150; i += 1) {
  const messages = (await api('GET', `/channels/${room.id}/messages`, owner)).body.messages ?? []
  lateTurn = messages.find(message => message.id === late?.id)?.turns?.[0]
  holdLateTurn = messages.find(message => message.id === holdLate?.id)?.turns?.[0]
  if (holdLateTurn !== undefined && !['queued', 'running'].includes(holdLateTurn.status) && Date.now() - lateOpenedAt > 85_000) break
  await sleep(1000)
}
const ownerAfterLate = await machineOf(owner)
const lateActions = (holdLateTurn?.machineActivity ?? []).length
check('pc-run-timeout-bound', ownerBeforeLate === 'stopped' && lateOpened && ownerDuringLate && ownerPublishedAfter < 75
  && ownerAfterLate === 'stopped' && lateActions === 0,
  `the member's call (75 s wait) opened (${lateOpened}), the engine's 60 s timeout let the member's turn end (${lateTurn?.status ?? 'absent'}); the owner's held run published ${ownerDuringLate ? `${ownerPublishedAfter} s after the open, before the capture` : 'never'}; the owner's computer ${ownerLeftLate === 'stopped' ? '' : `(left ${ownerLeftLate}, stopped first) `}${ownerBeforeLate} → ${ownerAfterLate}, the owner's turn ${holdLateTurn?.status ?? 'absent'} with ${lateActions} computer action(s); `
    + 'the refusal itself is not read (the late call answers the engine no more, the API logs no refusal): an effect\'s absence, against the 13th\'s capture that starts it')

// After installation: the connector copies the workbench runs are this image's (create-tenant.sh ran).
const copies = (operatorLog()
  .match(/host-mndt: the connector copies in [^\n]*/g) ?? []).at(-1) ?? ''
check('tool-copies-current', copies.endsWith("are this image's"), `the workbench's last word on its tools folder: « ${copies || 'none'} »`)

await api('POST', '/me/machine/stop', operator, {})
process.exit(failed)
