/**
 * The schema version a build reads: found from where the module runs, src/memory in
 * the tests or lib/ once bundled (a level less). A fixed '../..' read beside the
 * package in the image and the host failed to load (the tenth jump's rehearsal).
 */
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SCHEMA_VERSION, schemaVersionFrom } from '../src/memory/team-memory.ts'

const root = join(import.meta.dirname, '..')
const shipped = Math.max(...readdirSync(join(root, 'deploy', 'memory', 'migrations')).filter(name => /^\d{3}-/.test(name)).map(name => Number(name.slice(0, 3))))

describe('the schema version this build reads', () => {
  it('is the last migration shipped, from the sources and from the bundle alike', () => {
    expect(shipped).toBeGreaterThanOrEqual(1)
    expect([schemaVersionFrom(join(root, 'src', 'memory')), schemaVersionFrom(join(root, 'lib')), SCHEMA_VERSION]).toEqual([shipped, shipped, shipped])
  })

  it('is undefined without the migrations: the memory is said unavailable, the host loads', () => {
    expect(schemaVersionFrom(mkdtempSync(join(tmpdir(), 'mndt-noschema-')))).toBeUndefined()
  })

  /** @param migrations - the files of deploy/memory/migrations, or undefined for none. @returns a package root shaped like this one. */
  const packageWith = (migrations: readonly string[] | undefined, name = '@deepseek-ai/dsh-host-mndt'): string => {
    const dir = mkdtempSync(join(tmpdir(), 'mndt-pkg-'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }))
    mkdirSync(join(dir, 'lib'))
    if (migrations !== undefined) {
      mkdirSync(join(dir, 'deploy', 'memory', 'migrations'), { recursive: true })
      for (const file of migrations) writeFileSync(join(dir, 'deploy', 'memory', 'migrations', file), '')
    }
    return dir
  }

  it('is undefined, never 0, with migrations that hold no NNN- file', () => {
    expect(schemaVersionFrom(join(packageWith(['README.md']), 'lib'))).toBeUndefined()
    expect(schemaVersionFrom(join(packageWith(['002-x.sql', '010-y.sql']), 'lib'))).toBe(10)
  })

  it('stops at this package\'s root: migrations above it, or beside another package, are not its own', () => {
    const outer = packageWith(['001-a.sql'], 'some-workspace')
    const inner = join(outer, 'packages', 'mndt')
    mkdirSync(join(inner, 'lib'), { recursive: true })
    writeFileSync(join(inner, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-host-mndt' }))
    expect(schemaVersionFrom(join(inner, 'lib'))).toBeUndefined()
    expect(schemaVersionFrom(join(packageWith(['001-a.sql'], 'another'), 'lib'))).toBeUndefined()
  })
})
