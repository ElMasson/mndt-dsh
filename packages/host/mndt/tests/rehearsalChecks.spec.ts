import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const checks = fileURLToPath(new URL('../deploy/rehearsal/checks.sh', import.meta.url))

/** @returns the line seed_restart_verdict prints and its exit status. */
function verdict(...args: string[]): { line: string; status: number } {
  try {
    const line = execFileSync('bash', ['-c', '. "$0"; seed_restart_verdict "$@"', checks, ...args], { encoding: 'utf8' })
    return { line: line.trim(), status: 0 }
  } catch (error) {
    const failed = error as { stdout: string; status: number }
    return { line: failed.stdout.trim(), status: failed.status }
  }
}

describe('seed-restart: a verdict on what seed-team.sh changed, that can fail', () => {
  it('KO when the descriptor changed and the workbench was not restarted', () => {
    const answer = verdict('aaa absent', 'bbb absent', 'T1', 'T1')
    expect(answer.status).toBe(1)
    expect(answer.line).toBe('KO  seed-restart   seed-team.sh rewrote approvals but did not restart the workbench')
  })

  it('KO too when only the rendered patch changed', () => {
    expect(verdict('aaa ppp', 'aaa qqq', 'T1', 'T1').status).toBe(1)
  })

  it('OK when the descriptor changed and the workbench was restarted', () => {
    const answer = verdict('aaa ppp', 'bbb ppp', 'T1', 'T2')
    expect(answer.status).toBe(0)
    expect(answer.line).toMatch(/^OK  seed-restart   seed-team.sh restarted the workbench/)
  })

  it('OK when nothing changed and nothing was restarted (an update from 9979d2532e)', () => {
    const answer = verdict('aaa ppp', 'aaa ppp', 'T1', 'T1')
    expect(answer.status).toBe(0)
    expect(answer.line).toMatch(/unchanged by seed-team.sh: no restart needed \(none\)$/)
  })
})

/** @returns the line plugin_loaded_verdict prints on a log holding `log`, and its exit status. */
function loaded(log: string, schema: string): { line: string; status: number } {
  const file = join(mkdtempSync(join(tmpdir(), 'plugin-loaded-')), 'web.log')
  writeFileSync(file, log)
  try {
    const line = execFileSync('bash', ['-c', '. "$0"; plugin_loaded_verdict "$@"', checks, file, schema], { encoding: 'utf8' })
    return { line: line.trim(), status: 0 }
  } catch (error) {
    const failed = error as { stdout: string; status: number }
    return { line: failed.stdout.trim(), status: failed.status }
  }
}

describe('plugin-loaded: the proof that the plugin loaded, that can fail', () => {
  it('passes on the loaded line with the schema the tree ships', () => {
    const answer = loaded('dsh: starting\nhost-mndt: loaded, memory schema 1\n', '1')
    expect(answer.status).toBe(0)
    expect(answer.line).toMatch(/^OK {2}plugin-loaded/)
  })

  it('fails on a failed import, the 502 of the tenth jump', () => {
    const answer = loaded("host-mndt: failed to import: ENOENT: scandir '/app/packages/host/deploy/memory/migrations'\n", '1')
    expect(answer.status).toBe(1)
    expect(answer.line).toMatch(/no loaded line.*1 failed import/)
  })

  it('fails when the plugin finds no schema, or another one', () => {
    expect(loaded('host-mndt: loaded, memory schema none\n', '1').status).toBe(1)
    expect(loaded('host-mndt: loaded, memory schema 2\n', '1').status).toBe(1)
  })

  it('fails on an empty or absent log', () => {
    expect(loaded('', '1').status).toBe(1)
  })
})
