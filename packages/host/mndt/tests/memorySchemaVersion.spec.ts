/**
 * The schema version a build reads: found from where the module runs, src/memory in
 * the tests or lib/ once bundled (a level less). A fixed '../..' read beside the
 * package in the image and the host failed to load (the tenth jump's rehearsal).
 */
import { mkdtempSync, readdirSync } from 'node:fs'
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
})
