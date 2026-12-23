#!/usr/bin/env node
/**
 * E of the 14th, replayed with the real engine on a running rehearsal stack: a
 * member's turn opens a page on their computer and waits before its capture
 * (fake-llm « sonde-pc-longue », 40 s); meanwhile its message is deleted (the turn
 * stops) and the owner's turn, queued behind, runs. The capture of the stopped
 * turn must never be taken on the owner's computer: it stays stopped, and the
 * owner's turn carries no computer activity.
 *
 *   machine-run-bound.mjs <project> <owner> <operator>
 *
 * Run by machines-checks.sh after its idle check: the owner's computer is stopped
 * then. Prints one OK or KO line per check; exit 1 when one is KO.
 */
import { execFileSync } from 'node:child_process'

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
// 2. The owner's turn, queued behind; then the member's message is deleted: its turn stops.
const next = (await api('POST', `/channels/${room.id}/messages`, owner, { text: '@pcnav et pour moi, rien sur l ordinateur' })).body.message
// The API's deletion (api.ts: POST …/messages/<id>/delete), which stops the message's turn.
const deleted = await api('POST', `/channels/${room.id}/messages/${asked?.id}/delete`, operator, {})
// 3. The owner's turn runs during the wait of the stopped call.
let ownerTurn
for (let i = 0; i < 60; i += 1) {
  const messages = (await api('GET', `/channels/${room.id}/messages`, owner)).body.messages ?? []
  ownerTurn = messages.find(message => message.id === next?.id)?.turns?.[0]
  if (ownerTurn !== undefined && !['queued', 'running'].includes(ownerTurn.status)) break
  await sleep(1000)
}
const ownerDoneAfter = Math.round((Date.now() - openedAt) / 1000)
check('pc-run-straddle', opened && deleted.status < 300 && ownerTurn?.status === 'done' && ownerDoneAfter < 38,
  `the member's call opened its page (${opened}), its message deleted (${deleted.status}), the owner's turn ${ownerTurn?.status ?? 'absent'} ${ownerDoneAfter} s after the open, within the 40 s wait: the two turns overlap the call`)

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
// An operator log that cannot be read, or is empty, proves nothing: a KO, never an « absent ».
check('pc-run-token-unseen', operatorRead.trim() !== '' && !tokenSeen,
  `the run's token in the workbench's or the fake model's logs: ${operatorRead.trim() === '' ? 'operator log empty or unreadable' : tokenSeen ? 'FOUND' : 'absent'}`)

// After installation: the connector copies the workbench runs are this image's (create-tenant.sh ran).
const copies = (operatorLog()
  .match(/host-mndt: the connector copies in [^\n]*/g) ?? []).at(-1) ?? ''
check('tool-copies-current', copies.endsWith("are this image's"), `the workbench's last word on its tools folder: « ${copies || 'none'} »`)

await api('POST', '/me/machine/stop', operator, {})
process.exit(failed)
