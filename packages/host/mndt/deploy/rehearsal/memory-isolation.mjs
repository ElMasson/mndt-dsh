// The memory base holds the scopes itself (memory phase 1, rehearsal check
// memory-isolation), run inside the workbench of the rehearsal, as the
// application's role, against the tenant's base: the role cannot bypass row
// security, cannot switch it off, and each scope and each audience reads, or is
// refused, as the note of 27/11 says. Its probe notes are erased after.
// Prints one line per proof, « ok » or « KO », and exits 1 on any KO.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
// The workbench's own pg (the image's /app); a test points elsewhere.
const pg = createRequire(process.env.MNDT_PG_FROM ?? '/app/packages/host/mndt/package.json')('pg')
const password = readFileSync(process.env.MNDT_MEMORY_APP_FILE ?? '/run/secrets/mndt-memory-app', 'utf8').trim()
const client = new pg.Client({ host: process.env.MNDT_MEMORY_HOST ?? 'memory-db', database: 'mndt', user: 'mndt_app', password })
await client.connect()
let bad = 0
const say = (ok, label, detail) => { if (!ok) bad += 1; console.log(`${ok ? 'ok' : 'KO'} ${label}: ${detail}`) }
const as = async (reader, work) => {
  await client.query('BEGIN')
  try {
    await client.query(`SELECT set_config('mndt.actor', $1, true), set_config('mndt.groups', $2, true), set_config('mndt.agent', $3, true),
      set_config('mndt.role', $4, true), set_config('mndt.domains', $5, true)`,
    [reader.actor ?? '', (reader.groups ?? []).join(','), reader.agent ?? '', reader.role ?? '', (reader.domains ?? []).join(',')])
    const out = await work()
    await client.query('COMMIT')
    return out
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}
const code = (promise) => promise.then(() => 'accepted', error => error.code ?? String(error))

const role = (await client.query("SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user")).rows[0]
say(role?.rolsuper === false && role.rolbypassrls === false && role.rolcreaterole === false, 'nobypassrls', JSON.stringify(role))
await client.query('SET row_security = off')
say(await code(client.query('SELECT * FROM note')) === '42501', 'row-security-off-refused', 'SET row_security = off, then a read: 42501 (refused, never everything)')
await client.query('RESET row_security')
const escapes = ['SET ROLE mndt_owner', 'SET ROLE mndt_eraser', 'ALTER TABLE note DISABLE ROW LEVEL SECURITY', 'DROP POLICY note_read ON note', 'DELETE FROM note', 'CREATE TEMP TABLE t (a int)']
const escaped = []
for (const sql of escapes) escaped.push(`${sql} → ${await code(client.query(sql))}`)
say(escaped.every(line => line.endsWith('42501')), 'no-escape', escaped.join('; '))

const A = 'rehearsal-a@datanalysis.re', B = 'rehearsal-b@datanalysis.re', owner = { actor: A, role: 'owner', groups: ['chn_rehearsal_mem'], agent: 'agt_rehearsal_mem', domains: ['finance'] }
const tag = `rehmem${Date.now()}`
const notes = [
  [`${tag}_p`, 'person', A, 'viewer', []], [`${tag}_g`, 'group', 'chn_rehearsal_mem', 'viewer', []], [`${tag}_a`, 'agent', 'agt_rehearsal_mem', 'viewer', []],
  [`${tag}_c`, 'company', 'rehearsal', 'viewer', []], [`${tag}_ca`, 'company', 'rehearsal', 'admin', []], [`${tag}_cf`, 'company', 'rehearsal', 'viewer', ['finance']],
]
await as(owner, async () => {
  for (const [id, kind, scope, minRole, domains] of notes) {
    await client.query('INSERT INTO note (id, scope_kind, scope_id, min_role, domains, kind, text, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [id, kind, scope, minRole, domains, 'fact', `sonde ${id}`, A])
  }
})
const seen = async (reader) => (await as(reader, () => client.query('SELECT id FROM note WHERE id LIKE $1 ORDER BY id', [`${tag}%`]))).rows.map(row => row.id.slice(tag.length))
const cases = [
  ['nothing without settings', {}, []],
  ['the author: every scope of theirs', owner, ['_a', '_c', '_ca', '_cf', '_g', '_p']],
  ['another person, viewer, no channel, no domain', { actor: B, role: 'viewer' }, ['_c']],
  ['another person, member of the channel', { actor: B, role: 'viewer', groups: ['chn_rehearsal_mem'] }, ['_c', '_g']],
  ['another person, the agent of the turn', { actor: B, role: 'viewer', agent: 'agt_rehearsal_mem' }, ['_a', '_c']],
  ['another person, admin', { actor: B, role: 'admin' }, ['_c', '_ca']],
  ['another person, viewer of the finance domain', { actor: B, role: 'viewer', domains: ['finance'] }, ['_c', '_cf']],
]
for (const [label, reader, want] of cases) {
  const got = await seen(reader)
  say(JSON.stringify(got) === JSON.stringify(want), `scope ${label}`, `read [${got.join(' ')}], expected [${want.join(' ')}]`)
}
const writes = [
  ['into another person\'s scope', { actor: B, role: 'viewer' }, ['person', A, 'viewer', []]],
  ['into a channel not theirs', { actor: B, role: 'viewer' }, ['group', 'chn_rehearsal_mem', 'viewer', []]],
  ['an audience above their role', { actor: B, role: 'viewer' }, ['company', 'rehearsal', 'admin', []]],
  ['a domain they lack', { actor: B, role: 'viewer' }, ['company', 'rehearsal', 'viewer', ['finance']]],
]
for (const [label, reader, [kind, scope, minRole, domains]] of writes) {
  const got = await code(as(reader, () => client.query('INSERT INTO note (id, scope_kind, scope_id, min_role, domains, kind, text, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [`${tag}_w${writes.findIndex(w => w[0] === label)}`, kind, scope, minRole, domains, 'fact', 'x', B])))
  say(got === '42501', `write refused ${label}`, got)
}
// The probe's notes erased, an owner's erasure (erase_note): only their ids and dates stay.
let erased = 0
for (const [id] of notes) erased += (await as(owner, () => client.query('SELECT erase_note($1) AS n', [id]))).rows[0].n
say(erased === notes.length && (await seen(owner)).length === 0, 'probe-erased', `${erased} of ${notes.length}, none left`)
await client.end()
process.exit(bad === 0 ? 0 : 1)
