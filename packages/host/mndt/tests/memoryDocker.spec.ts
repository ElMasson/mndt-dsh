/**
 * When the memory base's tests skip (tests/support/memory-db.ts; C on #191): only
 * without any Docker, or on MNDT_SKIP_DOCKER_TESTS=1, said. A Docker whose daemon
 * or image does not answer is an error: the suite fails loudly, never reads green
 * without the row security. A fake docker on the PATH plays each case.
 */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DockerUnanswered, memoryBaseUnavailable } from './support/memory-db.ts'

// Each case spawns a fake docker several times: under the full suite's load, it gets its time.
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 })

/** @param script - the fake docker's body (sh), or undefined for no docker at all. @returns an environment with it alone on the PATH. */
function withDocker(script: string | undefined): NodeJS.ProcessEnv {
  const bin = join(mkdtempSync(join(tmpdir(), 'mndt-fakedocker-')), 'bin')
  mkdirSync(bin)
  if (script !== undefined) {
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\n${script}\n`)
    chmodSync(join(bin, 'docker'), 0o755)
  }
  // sleep stays reachable (the retries' pause).
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(bin, 'sleep'), 0o755)
  return { PATH: bin }
}

describe('the memory base\'s tests skip only without Docker', () => {
  it('no docker at all: skipped, said', () => {
    expect(memoryBaseUnavailable(withDocker(undefined), 2, 0)).toMatch(/^no Docker on this machine: .*SKIPPED, not passed/)
  })

  it('MNDT_SKIP_DOCKER_TESTS=1: skipped, said', () => {
    expect(memoryBaseUnavailable({ ...withDocker('exit 0'), MNDT_SKIP_DOCKER_TESTS: '1' }, 2, 0)).toMatch(/^MNDT_SKIP_DOCKER_TESTS=1: .*SKIPPED/)
  })

  it('a daemon that never answers: an error, never a skip', () => {
    expect(() => memoryBaseUnavailable(withDocker('exit 1'), 3, 0)).toThrow(DockerUnanswered)
  })

  it('the daemon answers, the image is missing: an error, never a skip', () => {
    expect(() => memoryBaseUnavailable(withDocker('[ "$1" = version ] && exit 0; exit 1'), 3, 0)).toThrow(/is not on this machine/)
  })

  it('a daemon slow at first, then answering, the image there: the tests run', () => {
    const counter = join(mkdtempSync(join(tmpdir(), 'mndt-fakedocker-')), 'n')
    writeFileSync(counter, '0')
    const env = withDocker(`read n < ${counter}; n=$((n + 1)); echo $n > ${counter}; [ "$1" = version ] && [ $n -lt 3 ] && exit 1; exit 0`)
    expect(memoryBaseUnavailable(env, 5, 0)).toBeUndefined()
  })
})
