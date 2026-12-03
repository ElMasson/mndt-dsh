/**
 * A memory base for the tests: the production image (pinned by digest, as
 * create-tenant.sh renders it), its role script, four passwords. Started and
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

/** The Docker of this machine could not be asked: an error, never a skip (C on #191). */
export class DockerUnanswered extends Error {
  /** @param why - what did not answer. */
  constructor(why: string) {
    super(`${why}: the memory base's tests cannot run, and are NOT skipped (no Docker at all, or MNDT_SKIP_DOCKER_TESTS=1, alone skip them)`)
    this.name = 'DockerUnanswered'
  }
}

/**
 * @param env - the environment (a test passes a fake docker's PATH). @param attempts - how many times the daemon is asked.
 * @param pauseSeconds - between two.
 * @returns why the tests needing a base are skipped (no Docker at all, or MNDT_SKIP_DOCKER_TESTS=1: said, never
 * counted as passed), or undefined when they run.
 * @throws DockerUnanswered when Docker is there but its daemon or the image does not answer: the tests fail
 * loudly, never skip (a skip under load read as green, 02/12; C on #191).
 */
export function memoryBaseUnavailable(env: NodeJS.ProcessEnv = process.env, attempts = 30, pauseSeconds = 1): string | undefined {
  if (env.MNDT_SKIP_DOCKER_TESTS === '1') {
    return 'MNDT_SKIP_DOCKER_TESTS=1: the memory base\'s tests are SKIPPED, not passed (run them locally, or in the rehearsal: memory-isolation)'
  }
  const ask = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8', timeout: 10_000, env })
  const first = ask(['version', '--format', '{{.Server.Version}}'])
  if ((first.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    return 'no Docker on this machine: the memory base\'s tests are SKIPPED, not passed (run them locally, or in the rehearsal: memory-isolation)'
  }
  let answered = first.status === 0
  for (let attempt = 1; !answered && attempt < attempts; attempt += 1) {
    spawnSync('sleep', [String(pauseSeconds)])
    answered = ask(['version', '--format', '{{.Server.Version}}']).status === 0
  }
  if (!answered) throw new DockerUnanswered(`the Docker daemon did not answer after ${attempts} tries`)
  if (ask(['image', 'inspect', MEMORY_IMAGE]).status !== 0) throw new DockerUnanswered(`the image ${MEMORY_IMAGE} is not on this machine (docker pull it)`)
  return undefined
}

/** A running base. */
export interface TestMemoryBase {
  readonly host: string
  readonly ownerPassword: string
  readonly appPassword: string
  /** A connection as any of the three roles, with its password: the tests' own probes. */
  readonly connect: (user: 'postgres' | 'mndt_owner' | 'mndt_app' | 'mndt_backup') => Promise<pg.Client>
  /** The migrations, as the one-shot container runs them (deploy/memory/migrate.mjs, as mndt_owner): its exit code and its line. */
  readonly migrate: () => { readonly status: number | null; readonly out: string }
  readonly stop: () => void
}

/** @returns a base started from the production image and role script, ready. */
export async function startMemoryBase(): Promise<TestMemoryBase> {
  const name = `mndt-memtest-${randomBytes(4).toString('hex')}`
  const secrets = mkdtempSync(join(tmpdir(), 'mndt-memtest-'))
  const passwords = {
    postgres: randomBytes(16).toString('hex'), mndt_owner: randomBytes(16).toString('hex'),
    mndt_app: randomBytes(16).toString('hex'), mndt_backup: randomBytes(16).toString('hex'),
  }
  for (const [file, value] of [['super', passwords.postgres], ['owner', passwords.mndt_owner], ['app', passwords.mndt_app], ['backup', passwords.mndt_backup]] as const) {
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
    '-v', `${join(secrets, 'backup')}:/run/secrets/mndt-memory-backup:ro`,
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
        // Up to 100 s: several bases starting at once under the full suite's load (the hooks get 120 s).
        if (attempt >= 200) throw error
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
