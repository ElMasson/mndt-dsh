/**
 * The way back to the 13th (deploy/rollback-fourteenth.mjs, review C of the 14th): with the
 * services stopped, the two fields the 13th would serve as they are (a card's askedFrom, a
 * turn's traceReasoningKinds) leave state.json, after a backup; nothing else moves.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const script = join(import.meta.dirname, '..', 'deploy', 'rollback-fourteenth.mjs')
const at = '2026-12-23T10:00:00.000Z'
const state = {
  version: 1,
  channels: [{ id: 'ch_team', name: 'finances' }],
  approvals: [
    { id: 'apr_1', kind: 'propose_memory', title: 'Mémoire : x', state: 'pending', channelId: 'ch_lane', askedFrom: { channelId: 'ch_team', messageId: 'msg_1' } },
    { id: 'apr_2', kind: 'propose_context', title: 'Contexte', state: 'approved', channelId: 'ch_team' },
  ],
  messages: [
    { id: 'msg_1', channelId: 'ch_team', text: 'q', createdAt: at, turns: [{ id: 'trn_1', status: 'done', traceSteps: 4, traceReasoningKinds: ['plain', 'council'] }] },
    { id: 'msg_2', channelId: 'ch_team', text: 'r', createdAt: at, turns: [{ id: 'trn_2', status: 'done', traceSteps: 1 }] },
    { id: 'msg_3', channelId: 'ch_team', text: 's', createdAt: at },
  ],
  events: [{ action: 'approval.requested', subject: 'apr_1' }],
}

function dirWith(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'rollback14-'))
  writeFileSync(join(dir, 'state.json'), `${JSON.stringify(content, null, 2)}\n`)
  chmodSync(join(dir, 'state.json'), 0o600)
  return dir
}
const run = (dir: string, ...args: string[]): string =>
  execFileSync('node', [script, dir, ...args], { encoding: 'utf8', env: { ...process.env, MNDT_ROLLBACK_QUIET_MS: '0' } })
const dockerless = spawnSync('docker', ['image', 'inspect', 'node:22-bookworm-slim'], { stdio: 'ignore' }).status !== 0

describe('rollback-fourteenth.mjs', () => {
  it('counts only by default: state.json untouched, no backup', () => {
    const dir = dirWith(state)
    const before = readFileSync(join(dir, 'state.json'), 'utf8')
    expect(run(dir)).toContain('1 card(s) with askedFrom, 1 turn(s) with traceReasoningKinds')
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).toBe(before)
    expect(readdirSync(dir)).toEqual(['state.json'])
  })

  it('--apply: the backup holds the file as it was; state.json loses the two fields and nothing else, same mode', () => {
    const dir = dirWith(state)
    const before = readFileSync(join(dir, 'state.json'), 'utf8')
    const said = run(dir, '--apply')
    expect(said).not.toContain('ch_team')
    const backups = readdirSync(dir).filter(name => name.startsWith('state.json.before-rollback-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dir, backups[0] as string), 'utf8')).toBe(before)
    expect((statSync(join(dir, backups[0] as string)).mode & 0o777).toString(8)).toBe('600')
    const after = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as typeof state
    expect((statSync(join(dir, 'state.json')).mode & 0o777).toString(8)).toBe('600')
    expect(JSON.stringify(after)).not.toContain('askedFrom')
    expect(JSON.stringify(after)).not.toContain('traceReasoningKinds')
    // The rest, exactly as it was.
    const { askedFrom: _a, ...firstCard } = state.approvals[0] as (typeof state.approvals)[0] & { askedFrom?: unknown }
    const { traceReasoningKinds: _k, ...firstTurn } = state.messages[0]?.turns?.[0] as { traceReasoningKinds?: unknown }
    expect(after).toEqual({
      ...state,
      approvals: [firstCard, state.approvals[1]],
      messages: [{ ...state.messages[0], turns: [firstTurn] }, state.messages[1], state.messages[2]],
    })
    // Twice: nothing more to remove, nothing written, no second backup.
    expect(run(dir, '--apply')).toContain('nothing to remove')
    expect(readdirSync(dir).filter(name => name.startsWith('state.json.before-rollback-'))).toHaveLength(1)
  })

  it('refuses when state.json changes under it (a workbench still writing): nothing written, no backup, no temporary file', async () => {
    const dir = dirWith(state)
    const file = join(dir, 'state.json')
    // A writer as a running workbench is: the whole file, again and again, for 2 s.
    const writer = spawn('node', ['-e', `
      const fs = require('node:fs'); const end = Date.now() + 2000; let i = 0
      const tick = () => { if (Date.now() > end) return; const s = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8')); s.tick = i++
        fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(s, null, 2) + '\\n'); setTimeout(tick, 50) }; tick()`])
    const refused = spawnSync('node', [script, dir, '--apply'], { encoding: 'utf8', env: { ...process.env, MNDT_ROLLBACK_QUIET_MS: '500' } })
    await new Promise(resolve => writer.on('exit', resolve))
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('changed')
    expect(refused.stderr).toContain('nothing written')
    // The file is the writer's, never this script's: its fields are still there.
    expect(readFileSync(file, 'utf8')).toContain('askedFrom')
    expect(readFileSync(file, 'utf8')).toContain('traceReasoningKinds')
    expect(readdirSync(dir)).toEqual(['state.json'])
  })

  it.skipIf(dockerless)('refuses another uid than state.json\'s owner: nothing written', () => {
    const dir = dirWith(state)
    chmodSync(dir, 0o777)
    chmodSync(join(dir, 'state.json'), 0o666)
    const before = readFileSync(join(dir, 'state.json'), 'utf8')
    const refused = spawnSync('docker', ['run', '--rm', '-u', '4321', '-e', 'MNDT_ROLLBACK_QUIET_MS=0', '-v', `${dir}:/state`, '-v', `${script}:/rollback.mjs:ro`,
      '--entrypoint', 'node', 'node:22-bookworm-slim', '/rollback.mjs', '/state', '--apply'], { encoding: 'utf8' })
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('run as uid 4321, state.json belongs to uid')
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).toBe(before)
    expect(readdirSync(dir)).toEqual(['state.json'])
  })

  it('refuses what is not a workbench state, and writes nothing', () => {
    const dir = dirWith({ version: 1 })
    expect(() => run(dir, '--apply')).toThrow()
    expect(readdirSync(dir)).toEqual(['state.json'])
  })
})
