/**
 * A memory base for the tests: the production image (pinned by digest, as
 * create-tenant.sh renders it), its role script, three passwords. Started and
 * removed by the test itself, under a name of its own (mndt-memtest-*), on
 * Docker's default bridge, with no port published on the host. Without Docker
 * (CI), the tests that need it are skipped, and say so: never counted green.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'

const deploy = join(import.meta.dirname, '..', '..', 'deploy')
/** The image create-tenant.sh renders, read from it: one digest, never two. */
export const MEMORY_IMAGE = (/^memory_image=(\S+)$/m.exec(readFileSync(join(deploy, 'create-tenant.sh'), 'utf8')) ?? [])[1] ?? ''

/**
 * @returns why the tests needing a base cannot run here, or undefined when they can.
 * Skipped only where there is no Docker at all (the CI): said, never counted as
 * passed. A Docker that is there but slow to answer (a build loading the daemon) is
 * waited for, then the tests run, and fail loudly if it still does not answer: a
 * skip under load would read as green (02/12, the full suite under a rehearsal).
 */
export function memoryBaseUnavailable(): string | undefined {
  const probe = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 10_000 })
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    return 'no Docker on this machine: the memory base\'s tests are SKIPPED, not passed (run them locally, or in the rehearsal: memory-isolation)'
  }
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const answer = attempt === 0 ? probe : spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 10_000 })
    if (answer.status === 0) break
    spawnSync('sleep', ['1'])
  }
  // Absent for good, not for a moment: asked three times.
  const present = [0, 1, 2].some((attempt) => {
    if (attempt > 0) spawnSync('sleep', ['2'])
    return spawnSync('docker', ['image', 'inspect', MEMORY_IMAGE], { stdio: 'ignore', timeout: 30_000 }).status === 0
  })
  if (!present) {
    return `the image ${MEMORY_IMAGE} is not on this machine (docker pull it): the memory base's tests are SKIPPED, not passed`
  }
  return undefined
}

/** A running base. */
export interface TestMemoryBase {
  readonly host: string
  readonly ownerPassword: string
  readonly appPassword: string
  /** A connection as any of the three roles, with its password: the tests' own probes. */
  readonly connect: (user: 'postgres' | 'mndt_owner' | 'mndt_app') => Promise<pg.Client>
  /** The migrations, as the one-shot container runs them (deploy/memory/migrate.mjs, as mndt_owner): its exit code and its line. */
  readonly migrate: () => { readonly status: number | null; readonly out: string }
  readonly stop: () => void
}

/** @returns a base started from the production image and role script, ready. */
export async function startMemoryBase(): Promise<TestMemoryBase> {
  const name = `mndt-memtest-${randomBytes(4).toString('hex')}`
  const secrets = mkdtempSync(join(tmpdir(), 'mndt-memtest-'))
  const passwords = { postgres: randomBytes(16).toString('hex'), mndt_owner: randomBytes(16).toString('hex'), mndt_app: randomBytes(16).toString('hex') }
  for (const [file, value] of [['super', passwords.postgres], ['owner', passwords.mndt_owner], ['app', passwords.mndt_app]] as const) {
    writeFileSync(join(secrets, file), value)
    // The base's postgres (999) reads them.
    chmodSync(join(secrets, file), 0o644)
  }
  chmodSync(secrets, 0o755)
  execFileSync('docker', [
    'run', '-d', '--rm', '--name', name, '--label', 'mndt.test=memory',
    '-e', 'POSTGRES_DB=mndt', '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD_FILE=/run/secrets/mndt-memory-super',
    '-v', `${join(deploy, 'memory', 'initdb')}:/docker-entrypoint-initdb.d:ro`,
    '-v', `${join(secrets, 'super')}:/run/secrets/mndt-memory-super:ro`,
    '-v', `${join(secrets, 'owner')}:/run/secrets/mndt-memory-owner:ro`,
    '-v', `${join(secrets, 'app')}:/run/secrets/mndt-memory-app:ro`,
    MEMORY_IMAGE,
  ], { stdio: 'ignore' })
  const stop = (): void => {
    process.off('exit', stop)
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' })
  }
  // Removed even when the test is cut short (a timeout, a stop): never left running.
  process.on('exit', stop)
  try {
    const host = execFileSync('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name], { encoding: 'utf8' }).trim()
    const connect = async (user: keyof typeof passwords): Promise<pg.Client> => {
      const client = new pg.Client({ host, port: 5432, database: 'mndt', user, password: passwords[user], connectionTimeoutMillis: 2000 })
      await client.connect()
      return client
    }
    // Ready once the role script ran: the application's role connects.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await (await connect('mndt_app')).end()
        break
      } catch (error) {
        if (attempt >= 60) throw error
        await new Promise(resolve => setTimeout(resolve, 500))
      }
    }
    const migrate = () => {
      const run = spawnSync(process.execPath, [join(deploy, 'memory', 'migrate.mjs')], {
        encoding: 'utf8',
        env: { ...process.env, MNDT_MEMORY_HOST: host, MNDT_MEMORY_OWNER_FILE: join(secrets, 'owner'), MNDT_PG_FROM: join(deploy, '..', 'package.json'), MNDT_MIGRATE_WAIT_S: '60' },
      })
      return { status: run.status, out: `${run.stdout}${run.stderr}`.trim() }
    }
    return { host, ownerPassword: passwords.mndt_owner, appPassword: passwords.mndt_app, connect, migrate, stop }
  } catch (error) {
    stop()
    throw error
  }
}
