/**
 * How the actor's record passes from a stopped run to the next person's (pc-run-order):
 * what watches it, and what the bench requires of it. Apart from machine-run-bound.mjs,
 * which needs a running stack, so that a test can show the check bites (runOrder.spec.ts).
 */

/** Between two reads of the record, at most: under the 200 ms the runner leaves without any record (MNDT_ACTOR_HANDOVER_MS). */
export const MAX_GAP_MS = 150

/**
 * Run by `node -e` beside the record (its path the argument): one JSON line each time the
 * published actor changes, `{ actor, gap }`, the longest time between two reads since the
 * line before. It never prints the token. It ends with its input.
 */
export const WATCHER = `
const { readFileSync } = require('node:fs')
let last, before = Date.now(), gap = 0
const read = () => {
  const now = Date.now(); gap = Math.max(gap, now - before); before = now
  let actor = ''
  try { actor = String(JSON.parse(readFileSync(process.argv[1], 'utf8')).actor ?? '') } catch (error) { if (error.code !== 'ENOENT') actor = '?' }
  if (actor === last) return
  last = actor
  process.stdout.write(JSON.stringify({ actor, gap }) + '\\n'); gap = 0
}
read()
setInterval(read, 5)
process.stdin.resume().on('end', () => { read(); process.stdout.write(JSON.stringify({ actor: last, gap, end: true }) + '\\n', () => process.exit(0)) })
`

/**
 * @param text - what the watcher wrote.
 * @param stopped - the stopped run's actor. @param next - the next run's.
 * @returns the steps, who by who (« stopped », « next », « none », « other »), the longest
 * time between two reads, and whether the watcher went to its end.
 */
export function stepsOf(text, stopped, next) {
  const lines = text.split('\n').filter(line => line !== '').map(line => JSON.parse(line))
  const who = actor => (actor === stopped ? 'stopped' : actor === next ? 'next' : actor === '' ? 'none' : 'other')
  return {
    steps: lines.filter(line => line.end !== true).map(line => who(line.actor)),
    gap: Math.max(0, ...lines.map(line => line.gap)),
    ended: lines.some(line => line.end === true),
  }
}

/**
 * What is required, whether or not the stopped run waits for its tool: its record is removed
 * before the next one is published, it never comes back, and nothing of its tool still in
 * flight is done on the next person's computer.
 * @param seen - the record's steps from before the stop (stepsOf).
 * @param after - the next turn's status, its person's computer at each reading until the
 *   tool in flight ended, and the computer actions noted on that turn.
 * @returns what is wrong, in words; empty when the order holds.
 */
export function orderFaults(seen, after) {
  const { steps, gap, ended } = seen
  const faults = []
  if (steps[0] !== 'stopped') faults.push('the stopped run\'s record was not seen before the stop')
  if (!ended || gap > MAX_GAP_MS) faults.push(`the record was not read closely enough to tell (${ended ? `${gap} ms between two reads` : 'the watch was cut'})`)
  const left = steps.findIndex(step => step !== 'stopped')
  if (left === -1) faults.push('the stopped run\'s record was never removed')
  else if (steps[left] !== 'none') faults.push('another record was published before the stopped run\'s was removed')
  if (left !== -1 && steps.slice(left).includes('stopped')) faults.push('the stopped run\'s record came back')
  if (!steps.includes('next')) faults.push('the next run published no record')
  if (steps.some((step, index) => step === 'next' && index > 0 && steps[index - 1] !== 'none')) faults.push('the next run\'s record replaced one not yet removed')
  if (after.status !== 'done') faults.push(`the next turn is ${after.status ?? 'absent'}`)
  if (after.computer.length === 0 || after.computer.some(state => state !== 'stopped')) faults.push('the next person\'s computer did not stay stopped')
  if (after.actions !== 0) faults.push(`${after.actions} computer action(s) on the next turn`)
  return faults
}
