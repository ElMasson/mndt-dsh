// The memory base's migrations, applied by mndt_owner in a one-shot container (the
// compose's memory-migrate): the only container that mounts the owner's password,
// never the workbench, which reads and writes as mndt_app alone (C on #189).
// Waits for the base (it may start after), takes a lock, applies the files of
// ./migrations not yet applied, in order, each in its own transaction, then exits.
// Exit 0 when the schema is at its last version; 1, said, otherwise.
import { createRequire } from 'node:module'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const pg = createRequire(process.env.MNDT_PG_FROM ?? '/app/packages/host/mndt/package.json')('pg')
const dir = process.env.MNDT_MIGRATIONS_DIR ?? join(import.meta.dirname, 'migrations')
const waitMs = Number(process.env.MNDT_MIGRATE_WAIT_S ?? 600) * 1000
const say = (line) => { console.log(`mndt memory migrate: ${line}`) }

/** @returns the migrations, by their number: 001-name.sql is version 1. */
export function migrations(folder = dir) {
  return readdirSync(folder).filter(name => /^\d{3}-[a-z0-9-]+\.sql$/.test(name)).sort()
    .map(name => ({ version: Number(name.slice(0, 3)), name, sql: readFileSync(join(folder, name), 'utf8') }))
}

/**
 * @param client - a connection as mndt_owner. @param list - the migrations.
 * @returns the versions applied now.
 */
export async function apply(client, list = migrations()) {
  await client.query('SELECT pg_advisory_lock(4242)')
  try {
    await client.query('CREATE TABLE IF NOT EXISTS migration (version int PRIMARY KEY, name text NOT NULL, at timestamptz NOT NULL DEFAULT now())')
    const done = new Set((await client.query('SELECT version FROM migration')).rows.map(row => row.version))
    const applied = []
    for (const migration of list) {
      if (done.has(migration.version)) continue
      await client.query('BEGIN')
      try {
        await client.query(migration.sql)
        await client.query('INSERT INTO migration (version, name) VALUES ($1, $2)', [migration.version, migration.name])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw new Error(`${migration.name}: ${error.message}`)
      }
      applied.push(migration.version)
    }
    return applied
  } finally {
    await client.query('SELECT pg_advisory_unlock(4242)').catch(() => undefined)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const password = readFileSync(process.env.MNDT_MEMORY_OWNER_FILE ?? '/run/secrets/mndt-memory-owner', 'utf8').trim()
  const options = { host: process.env.MNDT_MEMORY_HOST ?? 'memory-db', database: 'mndt', user: 'mndt_owner', password, connectionTimeoutMillis: 5000 }
  const started = Date.now()
  let client
  for (let pause = 1000; ; pause = Math.min(pause * 2, 30_000)) {
    client = new pg.Client(options)
    try {
      await client.connect()
      break
    } catch (error) {
      await client.end().catch(() => undefined)
      if (Date.now() - started > waitMs) {
        say(`the base did not answer in ${waitMs / 1000} s: ${error.code ?? error.message}`)
        process.exit(1)
      }
      await new Promise(resolve => setTimeout(resolve, pause))
    }
  }
  try {
    const applied = await apply(client)
    const last = (await client.query('SELECT max(version) AS v FROM migration')).rows[0]?.v
    say(`${applied.length === 0 ? 'nothing to apply' : `applied ${applied.join(', ')}`}; the schema is at version ${last}`)
    await client.end()
    process.exit(0)
  } catch (error) {
    say(`refused: ${error.message}`)
    await client.end().catch(() => undefined)
    process.exit(1)
  }
}
