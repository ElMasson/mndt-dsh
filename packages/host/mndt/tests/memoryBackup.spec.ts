/**
 * The memory's backups (deploy/memory/backup.sh): a complete dump, then the dumps
 * older than MNDT_MEMORY_BACKUP_DAYS rotated out, and no other; a failing dump
 * leaves no partial file and says so. pg_dump is a stand-in here: the rehearsal's
 * memory-backup runs the real one against the tenant's base.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const script = join(import.meta.dirname, '..', 'deploy', 'memory', 'backup.sh')

/** @param days - MNDT_MEMORY_BACKUP_DAYS. @param fails - whether pg_dump fails. @returns the run and its folder. */
function once(days: string | undefined, fails = false, aged: Record<string, number> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mndt-backup-'))
  const backups = join(dir, 'backups')
  const bin = join(dir, 'bin')
  mkdirSync(backups)
  mkdirSync(bin)
  writeFileSync(join(dir, 'super'), 'secret')
  // A stand-in pg_dump: writes the file its -f names, or fails.
  writeFileSync(join(bin, 'pg_dump'), fails ? '#!/bin/sh\nexit 1\n' : '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -f ] && { echo dump > "$2"; exit 0; }; shift; done\nexit 1\n')
  chmodSync(join(bin, 'pg_dump'), 0o755)
  for (const [name, daysAgo] of Object.entries(aged)) {
    writeFileSync(join(backups, name), 'old')
    const at = new Date(Date.now() - daysAgo * 86_400_000 - 3_600_000)
    utimesSync(join(backups, name), at, at)
  }
  const run = spawnSync('sh', [script, '--once'], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH ?? ''}`, MNDT_MEMORY_BACKUP_DIR: backups, MNDT_MEMORY_BACKUP_FILE: join(dir, 'super'), ...(days === undefined ? {} : { MNDT_MEMORY_BACKUP_DAYS: days }) },
  })
  return { run, files: readdirSync(backups).sort(), backups }
}

describe('the memory\'s backups', () => {
  it('a dump written whole, then those older than the days kept rotated out, and only those', () => {
    const { run, files } = once('7', false, { 'mndt-old.dump': 8, 'mndt-recent.dump': 6 })
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('rotated out')
    expect(files.filter(name => name !== 'mndt-recent.dump')).toEqual([expect.stringMatching(/^mndt-\d{4}-\d\d-\d\dT\d{6}Z\.dump$/)])
    expect(files).toContain('mndt-recent.dump')
  })

  it('a dump is read by its owner alone (0600): every row is in it, erased notes too until the rotation', () => {
    const { files, backups } = once('7')
    const dump = files.find(name => /^mndt-\d{4}/.test(name)) ?? ''
    expect(statSync(join(backups, dump)).mode & 0o777).toBe(0o600)
  })

  it('the days: 1 to 30, else 7 (a value out of bounds never keeps a backup longer)', () => {
    expect(once('31', false, { 'mndt-a.dump': 8 }).files.some(name => name === 'mndt-a.dump')).toBe(false)
    expect(once('sept', false, { 'mndt-b.dump': 8 }).files.some(name => name === 'mndt-b.dump')).toBe(false)
    expect(once('30', false, { 'mndt-c.dump': 8 }).files.some(name => name === 'mndt-c.dump')).toBe(true)
    expect(once(undefined, false, { 'mndt-d.dump': 6 }).files.some(name => name === 'mndt-d.dump')).toBe(true)
  })

  it('a dump that fails: said, exit 1, no partial file, nothing rotated out', () => {
    const { run, files, backups } = once('7', true, { 'mndt-old.dump': 8 })
    expect([run.status, run.stderr]).toEqual([1, expect.stringContaining('FAILED')])
    expect(files).toEqual(['mndt-old.dump'])
    expect(existsSync(join(backups, 'x.part'))).toBe(false)
  })
})
