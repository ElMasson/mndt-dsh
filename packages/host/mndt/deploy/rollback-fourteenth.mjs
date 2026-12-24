#!/usr/bin/env node
// The way back from the 14th to the 13th (32b163d380), one step before the old image starts:
// the 13th knows nothing of two fields the 14th writes in state.json, and would serve them as
// they are (review C of the 14th):
//   - a card's askedFrom (the channel and the message a personal card was asked from, kept for
//     the host alone: the 14th serves askedIn to its person only, never askedFrom);
//   - a turn's traceReasoningKinds (which reflections its trace holds: the 14th serves a plain
//     yes, never the kinds, so a council's or a peer's hidden reflection is not told).
// This removes both, and nothing else, from state.json.
//
// Run with the services stopped (the guide's step), as the owner of state.json, with the 14th's
// image still on the disk:
//   docker run --rm -u <uid of state.json> -v $L:/state --entrypoint node <14th image> \
//     /app/packages/host/mndt/deploy/rollback-fourteenth.mjs /state            # counts only
//   … rollback-fourteenth.mjs /state --apply                                   # backup, then write
// The backup: state.json.before-rollback-<UTC>, beside it, same mode. The write: a new file then a
// rename, same mode, each flushed to the disk with its folder. Prints counts only, never a value.
//
// It refuses by itself, writing nothing:
//   - run by another uid than state.json's owner (a file it would leave to root, or fail to replace);
//   - when state.json changes under it: its size, date and fingerprint are read at the start, again
//     after a quiet wait (MNDT_ROLLBACK_QUIET_MS, 3 s), and once more just before the rename. A
//     running workbench leaves no sign a container can see (no lock, no pid in /state); one that
//     writes is caught here, one that sits idle is not: the guide's « services arrêtés » stays the
//     first step, and the rehearsal's way back checks the result (update-rollback-fourteenth-fields).
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [dir, flag] = process.argv.slice(2)
if (dir === undefined || (flag !== undefined && flag !== '--apply')) {
  console.error('usage: rollback-fourteenth.mjs <state dir> [--apply]')
  process.exit(2)
}
const path = join(dir, 'state.json')
/** @returns what says the file changed: its size, its date, its fingerprint. */
const fingerprint = () => {
  const info = statSync(path)
  return `${info.size}:${info.mtimeMs}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`
}
const refuse = (why) => {
  console.error(`rollback-fourteenth: ${why}; nothing written`)
  process.exit(1)
}
const owner = statSync(path).uid
if (typeof process.getuid === 'function' && process.getuid() !== owner) {
  refuse(`run as uid ${process.getuid()}, state.json belongs to uid ${owner}: run it with -u ${owner}`)
}
const first = fingerprint()
const text = readFileSync(path, 'utf8')
const state = JSON.parse(text)
if (state === null || typeof state !== 'object' || !Array.isArray(state.approvals) || !Array.isArray(state.messages)) {
  console.error('rollback-fourteenth: state.json is not a workbench state; nothing written')
  process.exit(1)
}

let askedFrom = 0
let kinds = 0
const approvals = state.approvals.map((card) => {
  if (card === null || typeof card !== 'object' || !('askedFrom' in card)) return card
  askedFrom += 1
  const { askedFrom: _kept, ...rest } = card
  return rest
})
const messages = state.messages.map((message) => {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.turns)) return message
  let touched = false
  const turns = message.turns.map((turn) => {
    if (turn === null || typeof turn !== 'object' || !('traceReasoningKinds' in turn)) return turn
    kinds += 1
    touched = true
    const { traceReasoningKinds: _kinds, ...rest } = turn
    return rest
  })
  return touched ? { ...message, turns } : message
})
console.log(`rollback-fourteenth: ${askedFrom} card(s) with askedFrom, ${kinds} turn(s) with traceReasoningKinds`)
if (flag !== '--apply') {
  console.log('rollback-fourteenth: counts only; --apply backs state.json up and writes it without them')
  process.exit(0)
}
if (askedFrom + kinds === 0) {
  console.log('rollback-fourteenth: nothing to remove; state.json left as it is')
  process.exit(0)
}
const quiet = Number(process.env.MNDT_ROLLBACK_QUIET_MS ?? 3000)
await new Promise(resolve => setTimeout(resolve, Number.isFinite(quiet) && quiet >= 0 ? quiet : 3000))
if (fingerprint() !== first || readFileSync(path, 'utf8') !== text) refuse('state.json changed while it was read: is the workbench still running? stop it first')
/** @param file - a file or a folder, flushed to the disk. */
const flush = (file) => {
  const handle = openSync(file, 'r')
  try { fsyncSync(handle) } finally { closeSync(handle) }
}
const mode = statSync(path).mode & 0o777
const backup = `${path}.before-rollback-${new Date().toISOString().replace(/[:.]/g, '-')}`
copyFileSync(path, backup)
chmodSync(backup, mode)
flush(backup)
const next = `${path}.rollback.tmp`
writeFileSync(next, `${JSON.stringify({ ...state, approvals, messages }, null, 2)}\n`, { mode })
chmodSync(next, mode)
flush(next)
flush(dir)
// The last look, just before the file is replaced.
if (fingerprint() !== first) {
  rmSync(next, { force: true })
  rmSync(backup, { force: true })
  flush(dir)
  refuse('state.json changed before it was replaced: is the workbench still running? stop it first')
}
renameSync(next, path)
flush(path)
flush(dir)
console.log(`rollback-fourteenth: backed up as ${backup.slice(dir.length).replace(/^\//, '')}, state.json written without them`)
