import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const deploy = join(import.meta.dirname, '..', 'deploy')
const script = join(deploy, 'tenant', 'render-authenticated-emails.py')
const owner = 'duke@datanalysis.re'
/** The first line of every list written: it matches no address. */
const LIST_HEADER = '# generated from grants.json by render-authenticated-emails.py: never edit by hand\n'

/** @param grants - the role table. @param previous - an earlier list, if any. @returns the run and the list it leaves. */
type Rendered = { status: number | null; stderr: string; list: string | undefined; output: string }
function render(grants: unknown, previous?: string, who = owner, privileged = false): Rendered {
  const dir = mkdtempSync(join(tmpdir(), 'emails-'))
  const output = join(dir, 'authenticated_emails')
  if (previous !== undefined) writeFileSync(output, previous)
  writeFileSync(join(dir, 'grants.json'), typeof grants === 'string' ? grants : JSON.stringify(grants))
  // Tests run unprivileged: the owner change to the proxy (65532) needs root.
  const env = privileged ? { ...process.env, MNDT_EMAILS_UNPRIVILEGED: '' } : { ...process.env, MNDT_EMAILS_UNPRIVILEGED: '1' }
  const run = spawnSync('python3', [script, join(dir, 'grants.json'), output, 'datanalysis.re,duke-analytics.com', '--owner', who], { encoding: 'utf8', env })
  return { status: run.status, stderr: run.stderr, list: existsSync(output) ? readFileSync(output, 'utf8') : undefined, output }
}

const row = (subject: string, role = 'viewer') => ({ subject, role })

describe('the sign-in list, from the role table', { timeout: 30_000 }, () => {
  it.skipIf(process.getuid?.() === 0)('refuses to run without root, before writing anything: the proxy could not read the list', () => {
    const run = render({ grants: [row(owner, 'owner')] }, 'duke@datanalysis.re\n', owner, true)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('run as root')
    expect(run.list).toBe('duke@datanalysis.re\n')
  })

  it('reads a row with its domains (memory PR 3: domains and domainsVersion on a member\'s row) as before: the same list', () => {
    const plain = render({ grants: [row(owner, 'owner'), row('lea@datanalysis.re')] })
    const withDomains = render({ grants: [
      { ...row(owner, 'owner'), domains: ['finance', 'rh'], domainsVersion: 3 },
      { ...row('lea@datanalysis.re'), domains: [], domainsVersion: 0 },
    ] })
    expect([withDomains.status, withDomains.list]).toEqual([0, plain.list])
  })

  it('writes 640 over an earlier 644 list, and trims as the API trims (U+FEFF yes, U+0085 no)', () => {
    const run = render({ grants: [row(owner, 'owner')] }, 'previous\n')
    expect(statSync(run.output).mode & 0o777).toBe(0o640)
    const bom = render({ grants: [row(`\ufeff${owner}`, 'owner')] })
    expect(bom.status).toBe(0)
    expect(bom.list).toBe(`${LIST_HEADER}${owner}\n`)
    expect(render({ grants: [row(owner, 'owner'), row('x@datanalysis.re\u0085')] }, 'previous\n').status).toBe(1)
  })

  it('refuses a lone surrogate with its row instead of crashing', () => {
    for (const grants of ['{"grants":[{"subject":"duke@datanalysis.re","role":"owner","name":"\\ud800"}]}',
      '{"grants":[{"subject":"duke@datanalysis.re","role":"owner"},{"subject":"x\\ud800@datanalysis.re","role":"viewer"}]}']) {
      const run = render(grants, 'previous\n')
      expect(run.status, grants).toBe(1)
      expect(run.stderr).toContain('refused:')
      expect(run.stderr).not.toContain('Traceback')
      expect(run.list).toBe('previous\n')
    }
  })

  it('validates a name as the API does: trimmed, 80 UTF-16 units, no line separator', () => {
    const named = (name: string) => render({ grants: [{ ...row(owner, 'owner'), name }] }, 'previous\n')
    expect(named(`  ${'a'.repeat(80)}  `).status).toBe(0)
    expect(named('😀'.repeat(41)).status).toBe(1) // 82 UTF-16 units, 41 code points
    expect(named('😀'.repeat(40)).status).toBe(0)
    for (const bad of ['a\u2028b', 'a\u2029b', 'a\nb', '   ']) expect(named(bad).status, JSON.stringify(bad)).toBe(1)
  })

  it('says, on a domain refusal, that every domain must be passed and that the proxy keeps its configuration', () => {
    const run = render({ grants: [row(owner, 'owner'), row('x@other.re')] }, 'duke@datanalysis.re\n')
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('EVERY domain of the team, datanalysis.re,duke-analytics.com included, and other.re if it belongs to the team')
    expect(run.stderr).toContain('keeps its previous configuration: if that one still names email_domains, the whole domain can still sign in')
  })

  it('admits every subject, lowercase, once, within the allowed domains, mode 640', () => {
    const run = render({ grants: [row('Duke@Datanalysis.re', 'owner'), row('smarion@datanalysis.re'), row('duke@datanalysis.re', 'admin'), row('stephane@duke-analytics.com', 'operator')] })
    expect(run.status).toBe(0)
    expect(run.list).toBe(`${LIST_HEADER}duke@datanalysis.re\nsmarion@datanalysis.re\nstephane@duke-analytics.com\n`)
    expect(statSync(run.output).mode & 0o777).toBe(0o640)
  })

  it('refuses the whole list, unchanged, for an address outside the domains, a suffix or an injection', () => {
    for (const subject of ['someone@gmail.com', 'x@evil-datanalysis.re', 'x@datanalysis.re.evil.com', '*', 'a@datanalysis.re,b@gmail.com',
      'a@datanalysis.re\nb@gmail.com', '@datanalysis.re', 'duKe@datanalysis.re']) {
      const run = render({ grants: [row(owner, 'owner'), row(subject)] }, 'duke@datanalysis.re\n')
      expect(run.status, JSON.stringify(subject)).toBe(1)
      expect(run.list, JSON.stringify(subject)).toBe('duke@datanalysis.re\n')
      expect(run.stderr).toContain('refused:')
    }
  })

  it('reads the table as the API does: an unknown role or a bad name refuses it all', () => {
    for (const grants of [{ grants: [row(owner, 'owner'), row('smarion@datanalysis.re', 'boss')] },
      { grants: [row(owner, 'owner'), { subject: 'smarion@datanalysis.re', role: 'viewer', name: 'a\nb' }] }]) {
      expect(render(grants, 'duke@datanalysis.re\n').status).toBe(1)
    }
  })

  it('never writes a list without the owner, nor from an unreadable table', () => {
    const missing = render({ grants: [row('smarion@datanalysis.re', 'owner')] }, 'duke@datanalysis.re\n')
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('would lock them out')
    for (const grants of ['{ broken', { other: [] }]) expect(render(grants, 'duke@datanalysis.re\n').status).toBe(1)
  })
})

describe('create-tenant.sh and the proxy', { timeout: 60_000 }, () => {
  /** @returns a root where create-tenant.sh can render the tenant. */
  function rootWithEntra(): string {
    const root = mkdtempSync(join(tmpdir(), 'tenant-'))
    mkdirSync(join(root, 'etc', 'oauth2-proxy'), { recursive: true })
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'governance.cfg'), 'client_id = "app-1234"\n')
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'client_secret'), 'entra-secret')
    return root
  }
  const create = (root: string, ...extra: string[]) => spawnSync('bash', [join(deploy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re',
    '--owner', owner, ...extra, '--no-docker'], { env: { ...process.env, MNDT_ROOT: root }, encoding: 'utf8' })
  const proxyConf = (root: string) => /MNDT_PROXY_CONF: "([0-9a-f]+)"/.exec(readFileSync(join(root, 'opt/mndt/datanalysis/docker-compose.yml'), 'utf8'))?.[1]

  it('on a rerun of an existing tenant, recreates the proxy when its configuration changed, and only then', () => {
    const root = rootWithEntra()
    expect(create(root).status).toBe(0)
    const first = proxyConf(root)
    expect(first).toMatch(/^[0-9a-f]{16}$/)
    expect(create(root).status).toBe(0)
    expect(proxyConf(root)).toBe(first)
    // A tenant from before this change: its compose has no MNDT_PROXY_CONF at all and its
    // configuration names domains; the rerun rewrites both, so `up -d` recreates the proxy once.
    const cfg = join(root, 'etc/mndt/datanalysis/oauth2.cfg')
    writeFileSync(cfg, 'email_domains = ["datanalysis.re"]\n')
    const compose = join(root, 'opt/mndt/datanalysis/docker-compose.yml')
    writeFileSync(compose, readFileSync(compose, 'utf8').replace(/ *MNDT_PROXY_CONF: "[0-9a-f]+"\n/, ''))
    expect(proxyConf(root)).toBeUndefined()
    expect(create(root).status).toBe(0)
    expect(readFileSync(cfg, 'utf8')).toContain('authenticated_emails_file')
    expect(proxyConf(root)).toBe(first)
  })

  it('never recreates the proxy for the list alone (the members service changes it), and writes the list 640', () => {
    const root = rootWithEntra()
    expect(create(root).status).toBe(0)
    const first = proxyConf(root)
    const grants = join(root, 'data/mndt/datanalysis/members/grants.json')
    writeFileSync(grants, JSON.stringify({ grants: [row(owner, 'owner'), row('smarion@datanalysis.re')] }))
    expect(create(root).status).toBe(0)
    expect(readFileSync(join(root, 'etc/mndt/datanalysis/signin/authenticated_emails'), 'utf8')).toBe(`${LIST_HEADER}duke@datanalysis.re\nsmarion@datanalysis.re\n`)
    expect(proxyConf(root)).toBe(first)
    expect(statSync(join(root, 'etc/mndt/datanalysis/signin/authenticated_emails')).mode & 0o777).toBe(0o640)
  })

  it('moves an older tenant\'s role table to the members folder once, byte for byte; the old one renamed, never a source again', () => {
    const root = rootWithEntra()
    const live = join(root, 'data/mndt/datanalysis/live')
    mkdirSync(live, { recursive: true })
    const older = `${JSON.stringify({ grants: [row(owner, 'owner'), { ...row('smarion@datanalysis.re'), domains: ['rh'], domainsVersion: 2 }] }, null, 1)}\n`
    writeFileSync(join(live, 'grants.json'), older)
    const run = create(root)
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('the role table moved')
    const members = join(root, 'data/mndt/datanalysis/members/grants.json')
    expect(readFileSync(members, 'utf8')).toBe(older)
    expect(statSync(members).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'data/mndt/datanalysis/members')).mode & 0o777).toBe(0o700)
    expect(existsSync(join(live, 'grants.json'))).toBe(false)
    expect(readFileSync(join(live, 'grants.json.moved-to-members'), 'utf8')).toBe(older)
    expect(existsSync(join(root, 'data/mndt/datanalysis/members-moved'))).toBe(true)
    expect(readFileSync(join(root, 'etc/mndt/datanalysis/signin/authenticated_emails'), 'utf8')).toContain('smarion@datanalysis.re')
    // An old table that comes back (a restored state) is never read: the script stops (N4), the members' one stays.
    writeFileSync(join(live, 'grants.json'), JSON.stringify({ grants: [row(owner, 'owner'), row('former@datanalysis.re')] }))
    expect(create(root).status).toBe(1)
    expect(readFileSync(members, 'utf8')).toBe(older)
    expect(readFileSync(join(root, 'etc/mndt/datanalysis/signin/authenticated_emails'), 'utf8')).not.toContain('former@')
  })

  it('once moved, a missing table stops the script: never made again, never taken from the state', () => {
    const root = rootWithEntra()
    expect(create(root).status).toBe(0)
    const members = join(root, 'data/mndt/datanalysis/members/grants.json')
    rmSync(members)
    const run = create(root)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('is missing, after its move')
    expect(existsSync(members)).toBe(false)
    // An old table in the state is never taken instead: the script stops on it too.
    writeFileSync(join(root, 'data/mndt/datanalysis/live/grants.json'), JSON.stringify({ grants: [row(owner, 'owner'), row('former@datanalysis.re')] }))
    expect(create(root).status).toBe(1)
    expect(existsSync(members)).toBe(false)
  })

  it('N5: a refused table touches no key: nothing written before every refusal is passed', () => {
    const root = rootWithEntra()
    const live = join(root, 'data/mndt/datanalysis/live')
    mkdirSync(live, { recursive: true })
    writeFileSync(join(live, 'grants.json'), '{ "grants": [ ')
    expect(create(root).status).toBe(1)
    for (const key of ['etc/mndt/datanalysis/gateway_secret', 'etc/mndt/datanalysis/cookie_secret', 'etc/mndt/datanalysis/machines_token', 'etc/mndt-members/datanalysis/members_key']) {
      expect(existsSync(join(root, key)), key).toBe(false)
    }
  })

  it('N4: the old table back in the state after the move (a way back) stops the script, saying what to do', () => {
    const root = rootWithEntra()
    expect(create(root).status).toBe(0)
    const members = join(root, 'data/mndt/datanalysis/members/grants.json')
    const before = readFileSync(members, 'utf8')
    const live = join(root, 'data/mndt/datanalysis/live/grants.json')
    writeFileSync(live, JSON.stringify({ grants: [row(owner, 'owner'), row('former@datanalysis.re')] }))
    const run = create(root)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('as after a way back')
    expect(run.stderr).toContain('are not erased')
    expect(run.stderr).toContain('remove them again from Réglages > Membres')
    expect(run.stderr).toContain('mv /data/mndt/datanalysis/live/grants.json /data/mndt/datanalysis/live/grants.json.moved-to-members')
    expect(readFileSync(members, 'utf8')).toBe(before)
    expect(existsSync(live)).toBe(true)
  })

  it('refuses an old table that is a symbolic link, or not a role table, and moves nothing', () => {
    for (const make of [
      (live: string) => { writeFileSync(join(live, 'elsewhere.json'), JSON.stringify({ grants: [] })); symlinkSync(join(live, 'elsewhere.json'), join(live, 'grants.json')) },
      (live: string) => { writeFileSync(join(live, 'grants.json'), '{ "grants": [ ') },
      (live: string) => { writeFileSync(join(live, 'grants.json'), '{ "rows": [] }') },
    ]) {
      const root = rootWithEntra()
      const live = join(root, 'data/mndt/datanalysis/live')
      mkdirSync(live, { recursive: true })
      make(live)
      const run = create(root)
      expect(run.status).toBe(1)
      expect(run.stderr).toMatch(/not a regular file|not a role table/)
      expect(existsSync(join(root, 'data/mndt/datanalysis/members/grants.json'))).toBe(false)
      expect(existsSync(join(root, 'data/mndt/datanalysis/members-moved'))).toBe(false)
    }
  })

  it('renders the members service: its key for the gateway and itself alone, its folders, the workbench reading only', () => {
    const root = rootWithEntra()
    expect(create(root, '--email-domains', 'datanalysis.re,duke-analytics.com').status).toBe(0)
    const compose = readFileSync(join(root, 'opt/mndt/datanalysis/docker-compose.yml'), 'utf8')
    expect(statSync(join(root, 'etc/mndt-members/datanalysis/members_key')).mode & 0o777).toBe(0o400)
    expect(statSync(join(root, 'etc/mndt-members/datanalysis')).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(root, 'etc/mndt-members/datanalysis/members_key'), 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/)
    // Never in the folder the proxy mounts whole (it runs as the service's uid).
    expect(existsSync(join(root, 'etc/mndt/datanalysis/members_key'))).toBe(false)
    const service = (name: string) => compose.slice(compose.indexOf(`\n  ${name}:\n`), compose.indexOf('\n\n  ', compose.indexOf(`\n  ${name}:\n`) + 1))
    const members = service('members')
    expect(service('proxy')).not.toContain('mndt-members')
    expect(service('members')).toContain('- /etc/mndt-members/datanalysis/members_key:/run/secrets/mndt-members:ro')
    expect(members).toContain('user: "65532:65532"')
    expect(members).toContain('read_only: true')
    expect(members).toContain('MEMBERS_EMAIL_DOMAINS: "datanalysis.re,duke-analytics.com"')
    expect(members).toContain('MEMBERS_OWNER: duke@datanalysis.re')
    expect(members).toContain('- /data/mndt/datanalysis/members:/members\n')
    expect(members).toContain('- /etc/mndt/datanalysis/signin:/signin\n')
    expect(members).toContain('ingress:')
    expect(members).not.toContain('front')
    expect(service('gateway')).toContain('MEMBERS_KEY_FILE: "/run/secrets/mndt-members"')
    expect(service('gateway')).toContain('PUBLIC_ORIGIN: "https://equipe.datanalysis.re"')
    // The workbench never holds the key, and reads the table and the list read-only.
    const workbench = service('workbench')
    expect(workbench).not.toContain('members_key')
    expect(workbench).toContain('/data/mndt/datanalysis/members:/run/mndt-members:ro')
    expect(workbench).toContain('/etc/mndt/datanalysis/signin:/run/mndt-signin:ro')
    expect(workbench).toContain('DSH_MNDT_MEMBERS_SERVICE: "1"')
  })

  it('refuses mail domains that are not a list of domains', () => {
    const root = rootWithEntra()
    const run = create(root, '--email-domains', 'datanalysis.re|x')
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('--email-domains')
  })

  it('writes nothing of the proxy when a step before it fails (a patch that does not parse)', () => {
    const root = rootWithEntra()
    expect(create(root).status).toBe(0)
    const cfg = join(root, 'etc/mndt/datanalysis/oauth2.cfg')
    const list = join(root, 'etc/mndt/datanalysis/signin/authenticated_emails')
    const compose = join(root, 'opt/mndt/datanalysis/docker-compose.yml')
    writeFileSync(cfg, 'previous configuration\n')
    const before = [readFileSync(list, 'utf8'), readFileSync(compose, 'utf8')]
    writeFileSync(join(root, 'data/mndt/datanalysis/members/grants.json'), JSON.stringify({ grants: [row(owner, 'owner'), row('smarion@datanalysis.re')] }))
    writeFileSync(join(root, 'data/mndt/datanalysis/live/home/cordis.patch.yml'), '- id: [unclosed\n')
    const failed = create(root)
    expect(failed.status).not.toBe(0)
    expect(readFileSync(cfg, 'utf8')).toBe('previous configuration\n')
    expect([readFileSync(list, 'utf8'), readFileSync(compose, 'utf8')]).toEqual(before)
    expect(existsSync(`${cfg}.new`)).toBe(false)
  })

  it.skipIf(process.getuid?.() === 0)('refuses to run without root outside a test root, before writing anything', () => {
    const run = spawnSync('bash', [join(deploy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re', '--owner', owner, '--no-docker'],
      { env: { ...process.env, MNDT_ROOT: '', MNDT_EMAILS_UNPRIVILEGED: '1' }, encoding: 'utf8' })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('run create-tenant.sh as root; nothing was written')
  })

  it('says which options differ from the previous run, before writing', () => {
    const root = rootWithEntra()
    expect(create(root, '--org-name', 'DATANALYSIS SAS', '--env', 'prod').status).toBe(0)
    const rerun = create(root)
    expect(rerun.status).toBe(0)
    expect(rerun.stdout).toContain('option --org-name differs from the previous run: was « DATANALYSIS SAS », now « DATANALYSIS »')
    expect(rerun.stdout).toContain('option --env differs from the previous run: was « prod », now «  »')
    expect(create(root).stdout).not.toContain('differs from the previous run')
    expect(rerun.stdout).toContain('the members service writes /data/mndt/datanalysis/members/grants.json and the sign-in list')
  })

  it('keeps the previous compose when its render fails after the configuration', () => {
    const root = rootWithEntra()
    expect(create(root).status).toBe(0)
    const compose = join(root, 'opt/mndt/datanalysis/docker-compose.yml')
    const before = readFileSync(compose, 'utf8')
    // A copy of the deploy folder whose compose template cannot be read.
    const copy = mkdtempSync(join(tmpdir(), 'deploy-'))
    cpSync(deploy, copy, { recursive: true })
    rmSync(join(copy, 'tenant', 'docker-compose.yml.template'))
    const run = spawnSync('bash', [join(copy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re', '--owner', owner, '--no-docker'],
      { env: { ...process.env, MNDT_ROOT: root }, encoding: 'utf8' })
    expect(run.status).not.toBe(0)
    expect(readFileSync(compose, 'utf8')).toBe(before)
    expect(existsSync(join(root, 'opt/mndt/datanalysis/.docker-compose.yml.new'))).toBe(false)
  })

  it('leaves the configuration as it was when the list is refused', () => {
    const root = rootWithEntra()
    expect(create(root).status).toBe(0)
    const cfg = join(root, 'etc/mndt/datanalysis/oauth2.cfg')
    writeFileSync(cfg, 'previous configuration\n')
    writeFileSync(join(root, 'data/mndt/datanalysis/members/grants.json'), JSON.stringify({ grants: [row(owner, 'owner'), row('x@gmail.com')] }))
    const refused = create(root)
    expect(refused.status).not.toBe(0)
    expect(readFileSync(cfg, 'utf8')).toBe('previous configuration\n')
  })
})
