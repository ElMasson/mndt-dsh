import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { startMndtApi } from '../src/api.ts'
import { turnServers } from '../src/core/conversation.ts'

const deploy = join(import.meta.dirname, '..', 'deploy')
/** The gateway's secret, as the gateway container holds it: in a file the scripts read. */
const GATEWAY_SECRET = 'gateway-secret-for-tests'
const secretFile = (): string => {
  const path = join(mkdtempSync(join(tmpdir(), 'secret-')), 'mndt-gateway')
  writeFileSync(path, `${GATEWAY_SECRET}\n`)
  return path
}
const owner = 'duke@datanalysis.re'
const servers: Server[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })

/** @returns the URL of a real API, the owner proven by x-forwarded-email as behind the gateway. */
async function realApi(mounted: readonly string[] = ['approvals']): Promise<{ url: string; service: WorkbenchService }> {
  const service = new WorkbenchService({ store: new MemoryStore() })
  const server = startMndtApi({
    service,
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: GATEWAY_SECRET },
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
    // As the workbench does: the API knows which MCP servers are mounted.
    connectors: async () => mounted.map(server => ({ module: '@deepseek-ai/dsh-mcp-client', server, enabled: true })),
    port: 0,
  })
  servers.push(server)
  await new Promise<void>((resolve) => {
    if (server.listening) resolve()
    else server.once('listening', () => { resolve() })
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, service }
}

/** @param env - the seed environment. @returns what the seed printed. */
async function seed(env: Record<string, string>): Promise<string> {
  const { execFile } = await import('node:child_process')
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [join(deploy, 'tenant', 'seed-team.mjs')], { env: { ...process.env, MNDT_GATEWAY_SECRET_FILE: secretFile(), ...env } }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

const agentsJson = readFileSync(join(deploy, 'tenant', 'agents.json'), 'utf8')

describe('seeding a tenant', { timeout: 30_000 }, () => {
  it('declares the agents of a tenant through the API, once, each on its own model', async () => {
    const { url, service } = await realApi()
    const env = { MNDT_API_URL: url, MNDT_OWNER: owner, AGENTS_JSON: agentsJson, VLLM_QWEN_MODEL: 'qwen3.5-35b-a3b' }
    await seed(env)
    const agents = await service.listAgents()
    expect(agents.map(a => [a.handle, `${a.provider}/${a.model}`, a.eurPerMonth])).toEqual([
      ['assistant', 'scaleway-genapi/deepseek-v4.1-flash', 5],
      ['analyste', 'scaleway-genapi/glm-5.3', 5],
      ['qwen', 'vllm-qwen/qwen3.5-35b-a3b', 5],
      ['briefing', 'scaleway-genapi/glm-5.3', 5],
    ])
    expect(agents.every(a => a.createdBy === owner)).toBe(true)
    const again = await seed(env)
    expect(again).toContain('already declared')
    expect(await service.listAgents()).toHaveLength(4)
  })

  it('declares each agent with the connectors mounted now, and says which wait', async () => {
    const { url, service } = await realApi(['approvals', 'qonto'])
    const printed = await seed({ MNDT_API_URL: url, MNDT_OWNER: owner, AGENTS_JSON: agentsJson, VLLM_QWEN_MODEL: 'q' })
    const agents = await service.listAgents()
    expect(agents.find(a => a.handle === 'assistant')?.connectors).toEqual(['qonto'])
    expect(agents.find(a => a.handle === 'analyste')?.connectors).toEqual(['qonto'])
    expect(printed).toContain('@assistant: declared on scaleway-genapi/deepseek-v4.1-flash, ceiling 5 euros a month; connectors not mounted yet: office365, dolibarr, swing')
    expect(printed).toContain('@analyste: declared on scaleway-genapi/glm-5.3, ceiling 5 euros a month; connectors not mounted yet: dolibarr')
  })

  it('a new space\'s agents never hold the computer; ticked by an owner on the agent, the channel still has to add it (lot 1a)', async () => {
    const { url, service } = await realApi(['approvals', 'qonto', 'machine'])
    await seed({ MNDT_API_URL: url, MNDT_OWNER: owner, AGENTS_JSON: agentsJson, VLLM_QWEN_MODEL: 'q' })
    const declared = await service.listAgents()
    expect(declared.filter(a => a.connectors.includes('machine'))).toEqual([])
    expect(declared.find(a => a.handle === 'assistant')?.connectors).toEqual(['qonto'])
    const assistant = { ...declared.find(a => a.handle === 'assistant')!, connectors: ['machine', 'qonto'] }
    // A channel made with the agent, and the person's lane: neither holds « machine », so no turn reaches it.
    const channel = await service.createChannel({ title: 'Compta', members: [owner], agents: [assistant.id] }, owner)
    expect(channel.connectors).not.toContain('machine')
    expect(turnServers(assistant, channel)).not.toContain('machine')
    const lane = await service.laneOf(owner)
    expect(turnServers(assistant, lane)).not.toContain('machine')
    // Only an owner's or an admin's choice on the channel opens it.
    const opened = { ...channel, connectors: [...channel.connectors, 'machine'] }
    expect(turnServers(assistant, opened)).toContain('machine')
  })

  it('an agent already declared keeps its connectors: an existing space is never given the computer (14th C)', async () => {
    const { url, service } = await realApi(['approvals', 'qonto', 'machine'])
    const env = { MNDT_API_URL: url, MNDT_OWNER: owner, AGENTS_JSON: agentsJson, VLLM_QWEN_MODEL: 'q' }
    const before = JSON.parse(agentsJson) as { agents: { handle: string; connectors: string[] }[] }
    const older = JSON.stringify({ ...before, agents: before.agents.map(a => ({ ...a, connectors: a.connectors.filter(c => c !== 'machine') })) })
    await seed({ ...env, AGENTS_JSON: older })
    await seed(env)
    expect((await service.listAgents()).find(a => a.handle === 'assistant')?.connectors).toEqual(['qonto'])
  })

  it('skips an agent whose model is not set, never declares it with a guess', async () => {
    const { url, service } = await realApi()
    const printed = await seed({ MNDT_API_URL: url, MNDT_OWNER: owner, AGENTS_JSON: agentsJson, VLLM_QWEN_MODEL: '' })
    expect(printed).toContain('@qwen: skipped')
    expect((await service.listAgents()).map(a => a.handle)).toEqual(['assistant', 'analyste', 'briefing'])
  })

  it('sets one agent ceiling as the owner, for step R-12, without touching the check', async () => {
    const { url, service } = await realApi()
    const env = { MNDT_API_URL: url, MNDT_OWNER: owner, AGENTS_JSON: agentsJson, VLLM_QWEN_MODEL: 'q' }
    await seed(env)
    await seed({ ...env, CEILING: 'assistant=0.000001' })
    expect((await service.listAgents()).find(a => a.handle === 'assistant')?.eurPerMonth).toBe(0.000001)
    await seed({ ...env, CEILING: 'assistant=5' })
    expect((await service.listAgents()).find(a => a.handle === 'assistant')?.eurPerMonth).toBe(5)
    await expect(seed({ ...env, CEILING: 'personne=1' })).rejects.toThrow(/no agent @personne/)
  })

  it('seed-team.sh restarts the workbench after mounting approvals, then seeds in the gateway', () => {
    const root = mkdtempSync(join(tmpdir(), 'seedsh-'))
    mkdirSync(join(root, 'etc', 'oauth2-proxy'), { recursive: true })
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'governance.cfg'), 'client_id = "app-1"\n')
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'client_secret'), 's')
    execFileSync('bash', [join(deploy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re', '--owner', owner, '--no-docker'], {
      env: { ...process.env, MNDT_ROOT: root },
    })
    const data = join(root, 'data/mndt/datanalysis/live')
    writeFileSync(join(data, 'model.env'), 'VLLM_QWEN_MODEL=Qwen/Qwen3.5-35B-A3B\n')
    // A docker that records each call; its exec answers like a healthy gateway.
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const log = join(root, 'docker.log')
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$*" >> ${log}\ncat > /dev/null\nexit 0\n`, { mode: 0o755 })
    execFileSync('bash', [join(deploy, 'tenant', 'seed-team.sh'), 'datanalysis', '--owner', owner], {
      env: { ...process.env, MNDT_ROOT: root, PATH: `${bin}:${process.env.PATH ?? ''}` },
    })
    const calls = readFileSync(log, 'utf8').trim().split('\n')
    const compose = `compose -f ${join(root, 'opt/mndt/datanalysis/docker-compose.yml')}`
    expect(existsSync(join(data, 'connectors', 'approvals.json'))).toBe(true)
    expect(calls[0]).toBe(`${compose} restart workbench`) // never up -d: it would not reload
    expect(calls[1]).toContain(`${compose} exec -T gateway node -e`)
    expect(calls.at(-1)).toContain('-e VLLM_QWEN_MODEL=Qwen/Qwen3.5-35B-A3B')
    expect(calls.at(-1)).toContain('gateway node --input-type=module -')
  })

  it('rewrites an approvals descriptor an earlier version wrote, and restarts only when it changed', () => {
    const root = mkdtempSync(join(tmpdir(), 'seedsh-'))
    mkdirSync(join(root, 'etc', 'oauth2-proxy'), { recursive: true })
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'governance.cfg'), 'client_id = "app-1"\n')
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'client_secret'), 's')
    execFileSync('bash', [join(deploy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re', '--owner', owner, '--no-docker'], {
      env: { ...process.env, MNDT_ROOT: root },
    })
    const data = join(root, 'data/mndt/datanalysis/live')
    mkdirSync(join(data, 'connectors'), { recursive: true })
    // The descriptor 47169065bf wrote: no gateway secret, so every card is a 401.
    writeFileSync(join(data, 'connectors', 'approvals.json'), JSON.stringify({
      serverName: 'approvals', command: ['node', '/opt/mndt-tools/approvals-mcp.mjs'], envFile: 'approvals.env',
      env: { MNDT_ACTOR_FILE: '/state/actor/mission-actor.json', MNDT_APPROVALS_ALLOW_DECIDE: '0' }, deny: ['decide_approval'],
    }))
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const log = join(root, 'docker.log')
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$*" >> ${log}\ncat > /dev/null\nexit 0\n`, { mode: 0o755 })
    const run = () => execFileSync('bash', [join(deploy, 'tenant', 'seed-team.sh'), 'datanalysis', '--owner', owner], {
      env: { ...process.env, MNDT_ROOT: root, PATH: `${bin}:${process.env.PATH ?? ''}` }, encoding: 'utf8',
    })
    run()
    const descriptor = JSON.parse(readFileSync(join(data, 'connectors', 'approvals.json'), 'utf8')) as { env?: Record<string, string> }
    expect(descriptor.env?.MNDT_GATEWAY_SECRET_FILE).toBe('/run/secrets/mndt-gateway')
    const restarts = () => readFileSync(log, 'utf8').split('\n').filter(line => line.endsWith('restart workbench')).length
    expect(restarts()).toBe(1)
    // A second run with the same catalog changes nothing and restarts nothing.
    expect(run()).toContain('approvals: descriptor up to date')
    expect(restarts()).toBe(1)
  })

  it('rewrites every catalog connector an earlier version mounted before rendering once: none of its old descriptors makes the block refused', () => {
    const root = mkdtempSync(join(tmpdir(), 'seedsh-'))
    mkdirSync(join(root, 'etc', 'oauth2-proxy'), { recursive: true })
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'governance.cfg'), 'client_id = "app-1"\n')
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'client_secret'), 's')
    execFileSync('bash', [join(deploy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re', '--owner', owner, '--no-docker'], {
      env: { ...process.env, MNDT_ROOT: root },
    })
    const data = join(root, 'data/mndt/datanalysis/live')
    mkdirSync(join(data, 'connectors'), { recursive: true })
    // What the seventh jump left: node by name, the actor's record beside state.json.
    for (const [name, script, extra] of [['approvals', 'approvals-mcp.mjs', { MNDT_APPROVALS_ALLOW_DECIDE: '0', MNDT_GATEWAY_SECRET_FILE: '/run/secrets/mndt-gateway' }],
      ['office365', 'office365-mcp.mjs', { OFFICE365_MODE: 'application' }]] as const) {
      writeFileSync(join(data, 'connectors', `${name}.json`), JSON.stringify({
        serverName: name, command: ['node', `/opt/mndt-tools/${script}`], envFile: `${name}.env`,
        env: { MNDT_ACTOR_FILE: '/state/mission-actor.json', ...extra }, allow: ['x'],
      }))
    }
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 })
    execFileSync('bash', [join(deploy, 'tenant', 'seed-team.sh'), 'datanalysis', '--owner', owner], {
      env: { ...process.env, MNDT_ROOT: root, PATH: `${bin}:${process.env.PATH ?? ''}` }, encoding: 'utf8',
    })
    for (const name of ['approvals', 'office365', 'machine']) {
      const descriptor = JSON.parse(readFileSync(join(data, 'connectors', `${name}.json`), 'utf8')) as { command: string[]; env?: Record<string, string> }
      expect(descriptor.command[0], name).toBe('/usr/local/bin/node')
      expect(descriptor.env?.MNDT_ACTOR_FILE, name).toBe('/state/actor/mission-actor.json')
    }
    const patch = readFileSync(join(data, 'home/profiles/web/cordis.patch.yml'), 'utf8')
    for (const id of ['mcp-approvals', 'mcp-office365', 'mcp-machine']) expect(patch).toContain(`id: ${id}`)
  })

  it('refuses to drop a setting added by hand (an env key, an env file the catalog does not name), unless --replace-operator-settings says so', () => {
    const root = mkdtempSync(join(tmpdir(), 'seedsh-'))
    mkdirSync(join(root, 'etc', 'oauth2-proxy'), { recursive: true })
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'governance.cfg'), 'client_id = "app-1"\n')
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'client_secret'), 's')
    execFileSync('bash', [join(deploy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re', '--owner', owner, '--no-docker'], {
      env: { ...process.env, MNDT_ROOT: root },
    })
    const data = join(root, 'data/mndt/datanalysis/live')
    mkdirSync(join(data, 'connectors'), { recursive: true })
    const handmade = JSON.stringify({
      serverName: 'office365', command: ['/usr/local/bin/node', '/opt/mndt-tools/office365-mcp.mjs'], envFile: 'office365-tenant-b.env',
      env: { OFFICE365_MODE: 'application', OFFICE365_TENANT_HINT: 'b' }, allow: ['mail_recent'],
    })
    writeFileSync(join(data, 'connectors', 'office365.json'), handmade)
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 })
    const seed = (...args: string[]) => spawnSync('bash', [join(deploy, 'tenant', 'seed-team.sh'), 'datanalysis', '--owner', owner, ...args], {
      env: { ...process.env, MNDT_ROOT: root, PATH: `${bin}:${process.env.PATH ?? ''}` }, encoding: 'utf8',
    })
    const refused = seed()
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('would drop what was set by hand')
    expect(refused.stderr).toContain('office365: OFFICE365_TENANT_HINT, envFile office365-tenant-b.env')
    // Nothing rewritten: the hand-made descriptor is as it was.
    expect(readFileSync(join(data, 'connectors', 'office365.json'), 'utf8')).toBe(handmade)
    expect(seed('--replace-operator-settings').status).toBe(0)
    const rewritten = JSON.parse(readFileSync(join(data, 'connectors', 'office365.json'), 'utf8')) as { envFile?: string; env?: Record<string, string> }
    expect(rewritten.envFile).toBe('office365.env')
    expect(rewritten.env?.OFFICE365_TENANT_HINT).toBeUndefined()
  })

  it('restarts once the render succeeds, after a first run whose render failed on an unreadable patch', () => {
    const root = mkdtempSync(join(tmpdir(), 'seedsh-'))
    mkdirSync(join(root, 'etc', 'oauth2-proxy'), { recursive: true })
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'governance.cfg'), 'client_id = "app-1"\n')
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'client_secret'), 's')
    execFileSync('bash', [join(deploy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re', '--owner', owner, '--no-docker'], {
      env: { ...process.env, MNDT_ROOT: root },
    })
    const data = join(root, 'data/mndt/datanalysis/live')
    mkdirSync(join(data, 'connectors'), { recursive: true })
    const old = JSON.stringify({ serverName: 'approvals', command: ['node', '/opt/mndt-tools/approvals-mcp.mjs'], deny: ['decide_approval'] })
    writeFileSync(join(data, 'connectors', 'approvals.json'), old)
    // A web patch that does not parse: the render refuses it and changes nothing.
    const patch = join(data, 'home', 'profiles', 'web', 'cordis.patch.yml')
    mkdirSync(join(data, 'home', 'profiles', 'web'), { recursive: true })
    writeFileSync(patch, '- id: broken\n  config: [\n')
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const log = join(root, 'docker.log')
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$*" >> ${log}\ncat > /dev/null\nexit 0\n`, { mode: 0o755 })
    const run = () => spawnSync('bash', [join(deploy, 'tenant', 'seed-team.sh'), 'datanalysis', '--owner', owner], {
      env: { ...process.env, MNDT_ROOT: root, PATH: `${bin}:${process.env.PATH ?? ''}` }, encoding: 'utf8',
    })
    const restarts = () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter(line => line.endsWith('restart workbench')).length
    const first = run()
    expect(first.status).not.toBe(0)
    expect(first.stderr).toContain('rendu refuse')
    // The earlier descriptor is replaced, said, and kept beside.
    expect(first.stdout).toContain('descripteur different remplace, ancien garde dans:')
    expect(restarts()).toBe(0)
    // The owner fixes the patch and reruns: the descriptor is the same, the render now changes the patch.
    writeFileSync(patch, '[]\n')
    expect(run().status).toBe(0)
    expect(restarts()).toBe(1)
    expect(run().stdout).toContain('approvals: descriptor up to date')
    expect(restarts()).toBe(1)
  })

  it('mounts the approvals connector at the tenant paths, decide_approval denied', () => {
    const root = mkdtempSync(join(tmpdir(), 'seed-'))
    mkdirSync(join(root, 'etc', 'oauth2-proxy'), { recursive: true })
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'governance.cfg'), 'client_id = "app-1"\n')
    writeFileSync(join(root, 'etc', 'oauth2-proxy', 'client_secret'), 's')
    execFileSync('bash', [join(deploy, 'create-tenant.sh'), 'datanalysis', 'equipe.datanalysis.re', '--owner', owner, '--no-docker'], {
      env: { ...process.env, MNDT_ROOT: root },
    })
    const app = join(root, 'opt/mndt/datanalysis')
    const data = join(root, 'data/mndt/datanalysis/live')
    for (const tool of ['approvals-mcp.mjs', 'mcp-proxy.mjs', 'office365-mcp.mjs']) expect(existsSync(join(data, 'tools', tool))).toBe(true)
    // The same call seed-team.sh makes, at the tenant paths of a rendered root.
    execFileSync('bash', [join(deploy, 'mount-connector.sh'), 'approvals', '--preset', '--no-restart'], {
      env: {
        ...process.env,
        MNDT_HOME: data,
        MNDT_FRONT: app,
        RENDER_SCRIPT: join(app, 'gateway', 'render-connectors.py'),
        CONNECTOR_CATALOG: join(app, 'gateway', 'catalog.json'),
      },
    })
    const descriptor = JSON.parse(readFileSync(join(data, 'connectors', 'approvals.json'), 'utf8')) as { deny?: string[] }
    expect(descriptor.deny).toContain('decide_approval')
    const patch = readFileSync(join(data, 'home/profiles/web/cordis.patch.yml'), 'utf8')
    expect(patch).toContain('approvals')
    expect(patch).not.toContain('/data/mndt/live')
  })
})
