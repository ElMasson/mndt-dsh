/**
 * The browser's way into the product.
 *
 * Every method answers a value, never a thrown error: a page can then show the
 * real reason instead of an empty list. The gateway owns the one workbench
 * service, so the page and the HTTP face never disagree about the state, and it
 * starts the HTTP face only when the deployment gives it a port.
 */
import { ConnectionVault, keyShape, keysOf, missingConnections, unsafeVaultEnv, vaultApiOf, VaultKeySource } from './connections/index.ts'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import { instanceTimeZone, JsonFileStore, usedWhenStopped, wallClock, WorkbenchService } from './core/index.ts'
import { reconcileInterrupted } from './reconcile.ts'
import type { Agent, ApprovalState, Channel, Message, MissionKind, TurnMemory } from './core/index.ts'
import type { Mission, PageState } from './types.ts'
import type {} from '@deepseek-ai/cordis-plugin-loader'
// Type-only: pulls the agents service and the session/workflow event maps.
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workflow'
import { GRANTS_UNREADABLE, startMndtApi } from './api.ts'
import type { ModelChoice } from './api.ts'
import { loadTokens } from './identity.ts'
import type { GrantSource } from './policy.ts'
import { can, roleOf } from './policy.ts'
import { searchState } from './search.ts'
import { withoutKept } from './visibility.ts'
import { authorityGrants, fileGrants, localGrants } from './grants.ts'
import { DshMissionRunner, DshTurnRunner, MissionsRunning, toolsReadinessOf } from './runner.ts'
import type { ToolsReadiness } from './tools-ready.ts'
import { TEAM_MISSION_POLICY } from './tool-policy.ts'
import { canReadMission } from './visibility.ts'
import { TurnScheduler } from './turns.ts'
import { TaskScheduler } from './task-runs.ts'
import { migrateBriefing, readingTools } from './briefing-task.ts'
import { captureDays, capturesFolder, ownFolder, purgeCaptures } from './machine-activity.ts'
import { purgeTraces, tracesFolder } from './traces.ts'
import { checkToolCopies, toolCopiesLine } from './tool-copies.ts'
import { readModelRoles } from './model-roles.ts'
import type { ModelRolesRead } from './model-roles.ts'
import { existsSync, readFileSync } from 'node:fs'
import { parsePrices } from './core/index.ts'
import type { PriceGrid } from './core/index.ts'
import { defaultAutomations, dueAutomations, readAutomations, reserveRun, runReserved, updateAutomations } from './automations.ts'
import type { Automation } from './automations.ts'
import { errorShape, warnOperator, warnOperatorDaily, warnOperatorOnce } from './operator-log.ts'
import { publicFailure } from './public-failure.ts'
import { memoryBackupDays, SCHEMA_VERSION, TeamMemory } from './memory/team-memory.ts'
import { membersDomains, seedMemberDomains } from './memory/domains.ts'
import { createMemberChanges, workbenchTidying } from './members/changes.ts'
import { stopWhatTheyStarted } from './members/leave.ts'
import { authorWrites, standingInTable, standingReader } from './members/standing.ts'
import { checkDecision } from './members/decide-check.ts'
import type { MemberDomains } from './memory/domains.ts'

/** How the deployment configures the product. */
export interface MndtConfig {
  /** Port for the HTTP face. Absent means the page talks through Remote only. */
  readonly port?: number
  readonly host?: string
  /** Where the product state lives. */
  readonly statePath?: string
  /** Token table proving machine identities. */
  readonly tokensFile?: string
  /** Header an authenticating proxy fills; set only behind that proxy. */
  readonly proxyUserHeader?: string
  /** The team authority, when this deployment is in team mode. */
  readonly authority?: { readonly baseUrl: string; readonly token: string }
  /** Who this workstation acts as, for page-driven actions. */
  readonly identity?: string
  /** Solo mode: this identity holds owner. */
  readonly localOwner?: string
}

/** The Remote gateway. */
/**
 * @param path - the secret file the deployment mounted, if any.
 * @returns its trimmed content, or undefined when there is none (never an error that stops the API).
 */
function readGatewaySecret(path: string | undefined): string | undefined {
  if (path === undefined || path === '') return undefined
  try {
    const secret = readFileSync(path, 'utf8').trim()
    return secret === '' ? undefined : secret
  } catch {
    return undefined
  }
}

/**
 * The secrets this process already holds, for the masking of the turns' traces
 * (traces.ts): no file is opened for them. The connectors' own credentials, which the
 * MCP servers read and this process never does, stay out of reach (only key shapes).
 * @param held - the gateway's secret, the authority's token, the machine service's token,
 * and the provisioned tokens (their keys). @returns each that has a key's shape, once.
 */
export function knownSecrets(held: {
  readonly gatewaySecret?: string | undefined
  readonly authorityToken?: string | undefined
  readonly machinesToken?: string | undefined
  readonly tokens?: Readonly<Record<string, unknown>>
}): readonly string[] {
  const all = [held.gatewaySecret, held.authorityToken, held.machinesToken, ...Object.keys(held.tokens ?? {})]
  return [...new Set(all.map(keyShape).filter((key): key is string => key !== undefined))]
}

/**
 * @param dataDir - the space's data root (beside state.json).
 * @returns whether a server is configured for this space: its descriptor,
 * written by mount-connector.sh, is in <dataDir>/connectors. Read at each call.
 * Consulted on a declared solo workstation only (see requiredConfigured).
 */
export function configuredInSpace(dataDir: string): (server: string) => boolean {
  return server => existsSync(join(dataDir, 'connectors', `${server}.json`))
}

/**
 * @param proxyUserHeader - the proxy's identity header, if any.
 * @param dataDir - the space's data root.
 * @param env - the environment (DSH_MNDT_SOLO_WORKSTATION).
 * @returns whether a required server (approvals, the facts of a briefing) is
 * required: on a declared solo workstation, only when its space configures it;
 * anywhere else, always (a missing descriptor never lifts it).
 */
export function requiredServersRule(
  proxyUserHeader: string | undefined, dataDir: string, env: NodeJS.ProcessEnv = process.env,
): (server: string) => boolean {
  return soloWorkstation(proxyUserHeader, env) ? configuredInSpace(dataDir) : () => true
}

/**
 * @param proxyUserHeader - the header the proxy proves the person with, if any.
 * @param env - the environment.
 * @returns whether missions may use the engine's whole composition: only on a
 * host explicitly declared solo, and never behind the sign-on proxy.
 */
export function soloWorkstation(proxyUserHeader: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (proxyUserHeader !== undefined && proxyUserHeader !== '') return false
  return env.DSH_MNDT_SOLO_WORKSTATION === '1'
}

/**
 * The owners of a team instance: every subject the role table names owner.
 * The API and the scheduler read the same rule (any owner).
 * @param grants - the role table.
 * @returns the owners, lowercase.
 */
export function ownersOf(grants: readonly { readonly subject: string; readonly role: string }[]): ReadonlySet<string> {
  return new Set(grants.filter(grant => grant.role === 'owner').map(grant => grant.subject.toLowerCase()))
}

/**
 * @param item - an automation.
 * @param team - whether this is a team instance.
 * @param owners - the owners of the team instance.
 * @returns why the scheduler may not run it, or undefined when it may: on a team
 * instance, only the system's automations and an owner's, once an owner enabled
 * them (`enabledBy`, written by the server). The reason says what to do.
 */
export function automationRefusal(item: Automation, team: boolean, owners: ReadonlySet<string>): string | undefined {
  if (!team) return undefined
  const author = item.createdBy.toLowerCase()
  if (item.createdBy === 'scheduler') {
    // A system automation runs as shipped, or once an owner saved it (it is then
    // theirs). An admin could change its prompt before #63: a prompt that is not
    // the code's runs only after an owner read it and saved it.
    // Every field that steers the run is compared, the schedule aside: the prompt,
    // the kind (the mission's framing) and the mandate it would run under.
    const shipped = defaultAutomations().find(candidate => candidate.id === item.id)
    if (shipped === undefined || shipped.prompt !== item.prompt || shipped.kind !== item.kind || item.mandateId !== undefined) {
      return 'disabled: it is not as shipped (prompt, kind or mandate); on a team instance an owner reads it, saves it, then enables it'
    }
  } else if (!owners.has(author)) {
    return `disabled: created by ${item.createdBy}; on a team instance an owner opens it, checks its prompt and saves it to take it over, then enables it`
  }
  if (item.enabledBy === undefined || !owners.has(item.enabledBy.toLowerCase())) {
    return 'disabled: on a team instance an owner checks its prompt and enables it'
  }
  return undefined
}

/**
 * Whether the workstation Remote is closed. Closed by default: it serves one
 * person's workstation, so it opens only on a host declared solo
 * (DSH_MNDT_SOLO_WORKSTATION=1, see soloWorkstation), never behind the sign-on
 * proxy, where the product API serves each person under their own identity. A
 * missing or mistyped setting closes it rather than opening it to a team.
 * @param proxyUserHeader - the header the proxy proves the person with, if any.
 * @param env - the environment.
 * @returns the Remote's JSON refusal, or undefined when the Remote is open.
 */
export function teamRemoteRefusal(proxyUserHeader: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (soloWorkstation(proxyUserHeader, env)) return undefined
  const team = proxyUserHeader !== undefined && proxyUserHeader !== ''
  return JSON.stringify({
    ok: false,
    error: team
      ? 'on a team workbench the product API (/mndt-api) serves each person under their own identity; the workstation Remote is closed'
      : 'the workstation Remote is closed unless this host is declared solo: set DSH_MNDT_SOLO_WORKSTATION=1',
  })
}

/**
 * Keep the product API for the life of its plugin, and not one moment longer.
 *
 * Its start waits for the reconciliation and the tokens: a plugin unloaded
 * before the server listens must still close it once it does. Left open, it
 * would keep serving the state of an unloaded instance, whose scheduler is
 * gone, and hold the port its successor needs. A start that fails is said.
 * @param ready - the server, once it listens.
 * @param warn - the operator's line.
 * @returns the disposer the plugin's effect runs when it unloads.
 */
export function serveUntilUnloaded(
  ready: Promise<{ close(callback?: (error?: Error) => void): void }>,
  warn: (message: string) => void,
): () => void {
  let server: { close(callback?: (error?: Error) => void): void } | undefined
  let unloaded = false
  void ready.then((started) => {
    if (unloaded) {
      started.close()
      warn('mndt: the product API started after its plugin was unloaded: closed at once')
      return
    }
    server = started
  }).catch((error: unknown) => {
    warn(`mndt: the API did not start: ${errorShape(error)}`)
  })
  return () => {
    unloaded = true
    server?.close()
  }
}

/**
 * Where the roles come from. « members » (the page may change roles, through the
 * members service) only when the gateway that relays those changes is configured:
 * the proxy's identity header and the gateway's secret file. Without them the
 * page shows the roles read-only (« file »), whatever DSH_MNDT_MEMBERS_SERVICE says.
 * @param from - what the environment configures.
 * @returns the source of the roles.
 */
export function rolesSource(from: {
  readonly authority: boolean
  readonly grantsFile?: string | undefined
  readonly membersService?: string | undefined
  readonly proxyUserHeader?: string | undefined
  readonly gatewaySecretFile?: string | undefined
}): 'authority' | 'file' | 'members' | 'local' {
  if (from.authority) return 'authority'
  if (from.grantsFile === undefined || from.grantsFile === '') return 'local'
  const gatewayConfigured = (from.proxyUserHeader ?? '') !== '' && (from.gatewaySecretFile ?? '') !== ''
  return from.membersService === '1' && gatewayConfigured ? 'members' : 'file'
}

export class WorkbenchGateway extends TypertRemoteService {
  /** Services read here: the agent runtime and the Loader's connector entries. */
  static inject = ['agents', 'loader']

  readonly service: WorkbenchService
  private readonly tokensFile: string | undefined
  private readonly proxyUserHeader: string | undefined
  private readonly identity: string
  private readonly grants: GrantSource
  /** Where the roles come from: see PageState.rolesFrom. */
  private readonly rolesFrom: 'authority' | 'file' | 'members' | 'local'
  private readonly statePath: string
  /** Where the editable briefing schedule lives; the API writes it, the poller reads it. */
  private readonly schedulePath: string
  /** The automation registry: the poller reads it, the API writes it. */
  private readonly automationsPath: string

  /**
   * @param ctx - owning context.
   * @param config - deployment configuration.
   */
  /** When this process started: what a previous one left is older. */
  readonly #startedAt = new Date().toISOString()

  /** The team authority's token, when one is configured: masked in the turns' traces. */
  readonly #authorityToken: string | undefined
  /** The missions running, whichever runner started them: a departure stops its person's. */
  readonly #missionsRunning = new MissionsRunning()

  /**
   * When the automations' scheduler last made a pass (every 30 s), served on
   * GET /automations: a scheduler that stopped is read there, where nothing
   * else would say it.
   */
  #schedulerAt: string | undefined

  constructor(ctx: Context, config: MndtConfig = {}) {
    super(ctx, 'mndt')
    this.statePath = config.statePath ?? process.env.DSH_MNDT_STATE ?? join(homedir(), '.dsh', 'mndt', 'state.json')
    this.schedulePath = join(dirname(this.statePath), 'briefing-schedule.json')
    this.automationsPath = join(dirname(this.statePath), 'automations.json')
    this.tokensFile = config.tokensFile ?? process.env.DSH_MNDT_TOKENS_FILE
    this.proxyUserHeader = config.proxyUserHeader ?? process.env.DSH_MNDT_PROXY_USER_HEADER
    // Behind the proxy (a team instance), a finished briefing is published in the
    // lane of the one who ran it: the team page has no other place to read it.
    this.service = new WorkbenchService({
      store: new JsonFileStore(this.statePath),
      warn: (message) => { warnOperator(ctx, message) },
      briefingsInLane: this.proxyUserHeader !== undefined && this.proxyUserHeader !== '',
    })
    this.identity = (config.identity ?? process.env.DSH_MNDT_IDENTITY ?? config.localOwner ?? process.env.DSH_MNDT_LOCAL_OWNER ?? 'local').toLowerCase()
    const baseUrl = process.env.DSH_MNDT_AUTHORITY ?? config.authority?.baseUrl
    const token = process.env.DSH_MNDT_AUTHORITY_TOKEN ?? config.authority?.token
    this.#authorityToken = token
    // Who holds which role: the team authority when one is configured, else the
    // tenant's own role file, else the local owner alone (solo mode).
    const grantsFile = process.env.DSH_MNDT_GRANTS_FILE
    this.rolesFrom = rolesSource({
      authority: baseUrl !== undefined && baseUrl !== '' && token !== undefined,
      grantsFile,
      membersService: process.env.DSH_MNDT_MEMBERS_SERVICE,
      proxyUserHeader: this.proxyUserHeader,
      gatewaySecretFile: process.env.DSH_MNDT_GATEWAY_SECRET_FILE,
    })
    this.grants = baseUrl !== undefined && baseUrl !== '' && token !== undefined
      ? authorityGrants({ baseUrl, token }, (message) => { warnOperator(ctx, message) })
      : grantsFile !== undefined && grantsFile !== ''
        ? fileGrants(grantsFile, (message) => { warnOperator(ctx, message) })
        : localGrants(config.localOwner ?? process.env.DSH_MNDT_LOCAL_OWNER ?? this.identity)
    // Each member's domains, beside the state (the role table is read here, written by the members service).
    const memberDomainsFile = join(dirname(this.statePath), 'member-domains.json')
    // The members' changes the workbench followed (members/changes.ts): also the mark that the domains were taken over.
    const memberChangesFile = join(dirname(this.statePath), 'member-changes.json')

    this.#scheduleAutomations(ctx)
    // What a previous process left unfinished is settled BEFORE the API opens,
    // and only what predates this start: a mention posted in the first seconds
    // is never cancelled as if it were left over.
    const interrupted = reconcileInterrupted(this.service, this.#startedAt,
      (message) => { warnOperator(ctx, message) }, (message) => { warnOperator(ctx, message) })
    // The domains the role table still carried, taken over once before the API opens.
    const reconciled = grantsFile === undefined || grantsFile === '' ? interrupted : interrupted.then(async () => {
      try {
        if (await seedMemberDomains(memberDomainsFile, grantsFile, memberChangesFile)) warnOperator(ctx, `host-mndt: the members' domains now live in ${memberDomainsFile}`)
      } catch (error: unknown) {
        warnOperator(ctx, `host-mndt: the members' domains could not be taken over (${error instanceof Error ? error.name : 'error'}); none is held until ${memberDomainsFile} is written`)
      }
    })
    // The space's memory base (memory phase 1), when it has one. Started in the
    // background, its base waited for with growing delays: until it is ready its
    // routes say it is unavailable, never empty, and the rest of the space runs.
    // Configured but unusable (no password, no slug): unavailable and said, never
    // a silent fallback to state.json (C on #189).
    const warnMemory = (line: string): void => { warnOperator(ctx, line) }
    let memory: TeamMemory | undefined
    try {
      memory = TeamMemory.fromEnv(process.env, warnMemory)
    } catch (error: unknown) {
      warnOperator(ctx, `host-mndt: failed, the memory could not be built (${error instanceof Error ? error.name : 'error'})`)
      throw error
    }
    // The proof that the plugin loaded, in the operator's log, once its memory is built:
    // the rehearsals require it (plugin-loaded), so a failed load no longer hides behind
    // a 502 (the tenth jump's lesson). Its time lets them tell this start from an older one.
    warnOperator(ctx, `host-mndt: loaded, memory schema ${SCHEMA_VERSION ?? 'none'}, at ${new Date().toISOString()}`)
    // The tools folder's copies, against this image's (E, 14th): a tenant updated without
    // create-tenant.sh runs older connectors. Said once at start; never stops the load.
    const toolsDir = process.env.MNDT_TOOLS_DIR ?? '/opt/mndt-tools'
    void checkToolCopies(toolsDir, join(import.meta.dirname, '..', 'deploy')).then((check) => {
      warnOperator(ctx, toolCopiesLine(check, toolsDir))
    })
    if (memory !== undefined) {
      reconciled
        .then(() => memory.start(async () => (await this.service.snapshot()).memories, warnMemory))
        .catch((error: unknown) => { warnMemory(`mndt memory: the start failed (${error instanceof Error ? error.name : 'error'}); the memory is unavailable`) })
    }

    const port = config.port ?? (process.env.DSH_MNDT_PORT === undefined ? undefined : Number(process.env.DSH_MNDT_PORT))
    if (port === undefined || !Number.isFinite(port)) return
    // The composition may pin the bind address; otherwise the deployment names it
    // through the environment, which is what a container needs.
    const host = config.host ?? process.env.DSH_MNDT_HOST
    const runner = this.missionRunner(ctx)
    // Agent turns of mentions: the price grid is the adapters lane's
    // deploy/llm/prices.json, copied beside the state (or MNDT_PRICES_FILE);
    // a model without a price, or priced null, is refused, never free.
    const prices = readPrices(process.env.MNDT_PRICES_FILE ?? join(dirname(this.statePath), 'prices.json'))
    // One engine for the conversations' turns and the scheduled tasks' runs: one
    // at a time (its actor is published for the connectors).
    const engine = new DshTurnRunner(ctx, this.readinessFor(ctx), this.requiredConfigured())
    // The space's models by role (roles.json beside grants.json), read at each turn.
    const modelRoles = modelRolesReader(ctx, prices)
    // The team's memory, read by each turn and each task's run as the reader its channel gives it (memory PR 2).
    const turnMemory = memory === undefined ? undefined : async (who: Agent, channel: Channel, asked: Message): Promise<TurnMemory> => {
      const table = await this.grants.grants()
      // The members' domains as they are now, from the role file (none when the roles are not a file).
      const held = (this.rolesFrom === 'file' || this.rolesFrom === 'members') && grantsFile !== undefined && grantsFile !== ''
        ? await membersDomains(memberDomainsFile).catch(() => new Map<string, MemberDomains>())
        : new Map<string, MemberDomains>()
      return memory.forTurn(who, channel, asked, person => (table.ok ? roleOf(table.grants, person) : undefined),
        person => held.get(person.trim().toLowerCase())?.domains ?? [])
    }
    // The members' personal connections (contract of 04/12): a vault beside the state, its key read
    // from Secret Manager with the reader file outside /state (MNDT_VAULT_READER_FILE).
    // Scaleway's origin, fixed; a rehearsal alone names its https stand-in, and says so.
    const vaultApi = vaultApiOf(process.env)
    if (vaultApi.rehearsal) warnOperator(ctx, `mndt: REHEARSAL: the vault's key is read from ${vaultApi.api}, not Scaleway`)
    const vaultKey = new VaultKeySource({
      readerFile: process.env.MNDT_VAULT_READER_FILE, api: vaultApi.api, unsafeEnv: unsafeVaultEnv(process.env),
      warn: (line) => { warnOperator(ctx, line) },
    })
    const vault = new ConnectionVault(join(dirname(this.statePath), 'vault'), () => vaultKey.keys())
    ctx.effect(() => {
      void vaultKey.load()
      return () => { vaultKey.stop() }
    }, 'mndt: vault key')
    // Enforced only when the space says so (MNDT_PERSONAL_CONNECTIONS=1): until each connector's
    // launcher takes its actor's secret, a turn keeps the space's own account.
    const enforced = process.env.MNDT_PERSONAL_CONNECTIONS === '1'
    // The secrets this process holds, for the traces' masking: completed as they are read below.
    const held: { secrets: readonly string[] } = { secrets: knownSecrets({ authorityToken: this.#authorityToken }) }
    // A person's standing (holds, gone, unsure), read again at each check: on the raw table
    // when the space keeps one, as the departures' follower reads it (members/standing.ts).
    const standing = standingReader(this.grants, this.rolesFrom === 'members' || this.rolesFrom === 'file' ? grantsFile : undefined)
    const turns = new TurnScheduler({
      service: this.service,
      engine,
      prices,
      dataDir: dirname(this.statePath),
      captureDays: captureDays(process.env.MNDT_CAPTURE_DAYS, () => undefined),
      warn: (message) => { warnOperator(ctx, message) },
      timeZone: this.timeZoneFor(ctx),
      modelRoles,
      ...(turnMemory === undefined ? {} : { memory: turnMemory }),
      ...(enforced
        ? { connections: { missing: (actor: string, servers: readonly string[]) => missingConnections(vault, actor, servers) } }
        : {}),
      // A turn's trace is masked before it is written (traces.ts): the secrets this process
      // already holds, and its actor's keys.
      traceKeys: async (actor: string) => [...held.secrets, ...(actor === '' ? [] : await keysOf(vault, actor))],
      // The space's own accounts: a connector mounted for the space (its descriptor).
      spaceServer: configuredInSpace(dirname(this.statePath)),
      // On a team instance, a turn whose author left the space neither starts nor goes on
      // (a member removed from the page). An unreadable table is no departure.
      ...(this.proxyUserHeader === undefined || this.proxyUserHeader === ''
        ? {}
        : {
          // A Lecteur writes no more (members/rights.ts): their turn stops as at a departure.
          authorHolds: async (subject: string) => authorWrites(await standing(subject)),
        }),
    })
    // The scheduled tasks (tasks PR 2): a pass every 30 s, each run as its requester.
    const tasks = new TaskScheduler({
      service: this.service,
      engine,
      prices,
      modelRoles,
      captureDays: captureDays(process.env.MNDT_CAPTURE_DAYS, () => undefined),
      readingTools: () => readingTools(join(dirname(this.statePath), 'connectors')),
      grants: this.grants,
      ...(this.proxyUserHeader === undefined || this.proxyUserHeader === '' ? {} : { standing }),
      dataDir: dirname(this.statePath),
      timeZone: this.timeZoneFor(ctx),
      warn: (line) => { warnOperator(ctx, line) },
      ...(turnMemory === undefined ? {} : { memory: turnMemory }),
    })
    ctx.effect(() => {
      const pass = (): void => {
        void tasks.tick().catch((error: unknown) => { warnOperator(ctx, `mndt: the tasks' pass failed: ${errorShape(error)}`) })
      }
      const handle = setInterval(pass, 30_000)
      pass()
      return () => { clearInterval(handle) }
    }, 'mndt: scheduled tasks')
    // The front gateway's secret, from a file outside /state (DSH_MNDT_GATEWAY_SECRET_FILE):
    // without it, the API never believes the proxy's identity header.
    const gatewaySecret = readGatewaySecret(process.env.DSH_MNDT_GATEWAY_SECRET_FILE)
    // The machine service's token: from its file only (MACHINES_TOKEN_FILE, outside
    // /state, under /run, which no connector reads: render-connectors.py), never
    // from the environment, which every child process inherits.
    const machinesToken = readGatewaySecret(process.env.MACHINES_TOKEN_FILE)
    held.secrets = knownSecrets({ gatewaySecret, authorityToken: this.#authorityToken, machinesToken })
    if (process.env.MNDT_MACHINES_URL !== undefined && machinesToken === undefined) {
      warnOperator(ctx, 'mndt: MNDT_MACHINES_URL is set but MACHINES_TOKEN_FILE gives no token: the members\' computers are off')
    }
    // On a team instance whose roles the members service writes: each change journalled once
    // and tidied until done, whether or not the gateway's word arrived (C on #233, point 2).
    const memberChanges = this.rolesFrom === 'members' && grantsFile !== undefined && grantsFile !== ''
      ? createMemberChanges({
        grants: this.grants,
        grantsFile,
        // The members service's ledger, beside the table, read-only here (members/ledger.ts).
        ledgerFile: join(dirname(grantsFile), 'changes.jsonl'),
        file: memberChangesFile,
        journal: change => this.service.recordRoleChange(change.actor, change.subject, {
          before: change.before ?? undefined, after: change.after ?? undefined, outcome: 'applied', id: change.id,
        }),
        // Reversible: follows any loss of role, at once on the gateway's word.
        stop: stopWhatTheyStarted({
          turns,
          tasks,
          missions: this.#missionsRunning,
          cards: this.service,
          ...(process.env.MNDT_MACHINES_URL === undefined || machinesToken === undefined
            ? {}
            : { machines: { baseUrl: process.env.MNDT_MACHINES_URL, token: machinesToken } }),
          warn: (line) => { warnOperator(ctx, line) },
        }),
        ...workbenchTidying({
          domainsFile: memberDomainsFile,
          vault,
          connectionsRemoved: subject => this.service.recordConnection(subject, '*', 'removed-with-member'),
        }),
        warn: (line) => { warnOperator(ctx, line) },
      })
      : undefined
    if (memberChanges !== undefined) {
      ctx.effect(() => {
        const pass = (): void => {
          void reconciled.then(() => memberChanges.follow()).catch((error: unknown) => { warnOperator(ctx, `mndt members: a pass failed: ${errorShape(error)}`) })
        }
        const handle = setInterval(pass, 30_000)
        pass()
        return () => { clearInterval(handle) }
      }, 'mndt: members\' changes')
    }
    if (this.proxyUserHeader !== undefined && gatewaySecret === undefined) {
      warnOperator(ctx, 'mndt: no gateway secret (DSH_MNDT_GATEWAY_SECRET_FILE): the proxy identity header is refused, every person reads 401')
    }
    const tokensRead = (): Promise<Awaited<ReturnType<typeof loadTokens>>> =>
      (this.tokensFile === undefined ? Promise.resolve({}) : loadTokens(this.tokensFile))
    const ready = reconciled.then(tokensRead).then((tokens) => {
      held.secrets = knownSecrets({ gatewaySecret, authorityToken: this.#authorityToken, machinesToken, tokens })
      return startMndtApi({
        service: this.service,
        runner,
        // Read as the departures read it (members/standing.ts): the rights and the stops agree.
        standing,
        ...(memory === undefined ? {} : { memory, memoryBackupDays: memoryBackupDays(process.env.MNDT_MEMORY_BACKUP_DAYS, warnMemory) }),
        // The domains are kept beside the roles when the roles are the tenant's own file (memory PR 3).
        ...((this.rolesFrom === 'file' || this.rolesFrom === 'members') && grantsFile !== undefined && grantsFile !== ''
          ? { domainsFiles: { members: memberDomainsFile, catalog: join(dirname(this.statePath), 'domains.json') } }
          : {}),
        identity: {
          tokens,
          ...(this.proxyUserHeader === undefined ? {} : { proxyUserHeader: this.proxyUserHeader }),
          ...(gatewaySecret === undefined ? {} : { gatewaySecret }),
        },
        grants: this.grants,
        // The instance's owner (DSH_MNDT_IDENTITY on a team instance) and the proxy's list, for the members screen.
        ...(this.proxyUserHeader === undefined || this.proxyUserHeader === '' ? {} : { instanceOwner: this.identity }),
        ...(process.env.DSH_MNDT_SIGN_IN_FILE === undefined || process.env.DSH_MNDT_SIGN_IN_FILE === ''
          ? {}
          : { signInFile: process.env.DSH_MNDT_SIGN_IN_FILE }),
        connections: { vault },
        ...(memberChanges === undefined ? {} : { memberChanges }),
        // An internal fault of a route: its detail to the web log, never to the caller.
        warn: (message: string) => { warnOperator(ctx, message) },
        timeZone: this.timeZoneFor(ctx),
        capturesDir: capturesFolder(dirname(this.statePath)),
        tracesDir: tracesFolder(dirname(this.statePath)),
        schedulePath: this.schedulePath,
        automationsPath: this.automationsPath,
        schedulerAt: () => this.#schedulerAt,
        ...(process.env.MNDT_MACHINES_URL === undefined || machinesToken === undefined
          ? {}
          : { machines: { baseUrl: process.env.MNDT_MACHINES_URL, token: machinesToken } }),
        ...(this.rolesFrom === 'authority' && baseUrl !== undefined && token !== undefined
          ? { authority: { baseUrl, token } }
          : { rolesFrom: this.rolesFrom === 'file' || this.rolesFrom === 'members' ? this.rolesFrom : 'local' as const }),
        connectors: () => Promise.resolve(this.connectorRows()),
        models: () => Promise.resolve(modelChoices(prices, process.env.VLLM_QWEN_MODEL)),
        turns,
        tasks,
        ...(process.env.DSH_MNDT_ORG_SLUG === undefined || process.env.DSH_MNDT_ORG_SLUG === ''
          ? {}
          : {
            org: {
              name: process.env.DSH_MNDT_ORG_NAME ?? process.env.DSH_MNDT_ORG_SLUG,
              slug: process.env.DSH_MNDT_ORG_SLUG,
              ...(process.env.DSH_MNDT_ENV === undefined || process.env.DSH_MNDT_ENV === '' ? {} : { env: process.env.DSH_MNDT_ENV }),
            },
          }),
        port,
        ...(host === undefined || host === '' ? {} : { host }),
      })
    })
    ctx.effect(() => serveUntilUnloaded(ready, (message) => { warnOperator(ctx, message) }), 'mndt: product API')
  }

  /**
   * Run the scheduled automations.
   *
   * The registry is read at every tick, so a change made from the page needs no
   * restart and survives one. A run already in flight for an item is never
   * doubled. Three failures in a row suspend the item, with the reason kept in
   * the registry for the page to show.
   * @param ctx - the host context, which owns the timer lifecycle and the runner.
   */
  #scheduleAutomations(ctx: Context): void {
    const running = new Set<string>()
    const every = Number(process.env.DSH_MNDT_BRIEFING_EVERY_MS ?? Number.NaN)
    const legacyAt = process.env.DSH_MNDT_BRIEFING_AT
    const fire = (item: Automation, owner: string | undefined): void => {
      running.add(item.id)
      const say = (line: string): void => { warnOperator(ctx, line) }
      void runReserved(this.service, this.missionRunner(ctx), this.automationsPath, item, owner, legacyAt, say)
        .catch((error: unknown) => { warnOperator(ctx, `mndt: automation ${item.id} could not be recorded: ${errorShape(error)}`) })
        .finally(() => { running.delete(item.id) })
    }
    const timeZone = this.timeZoneFor(ctx)
    // One line per start: two in one process would say the plugin was built twice.
    warnOperator(ctx, `mndt: automations scheduler started, zone ${timeZone}`)
    // One pass at a time: a slow pass (a slow disk, a slow role table) never
    // overlaps the next, which would start an automation twice.
    let ticking = false
    // The old captures of the members' computers: at the first pass, then once a day.
    let purgedOn = ''
    const keptDays = captureDays(process.env.MNDT_CAPTURE_DAYS, (line) => { warnOperator(ctx, line) })
    const tick = (): void => {
      const now = new Date()
      // Its sign of life, first: a pass skipped or failing still says the scheduler runs.
      this.#schedulerAt = now.toISOString()
      if (ticking) return
      ticking = true
      // A reason that blocks every pass is said once a day at most, in the instance's zone.
      const wall = wallClock(now, timeZone)
      const day = `${wall.year}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`
      if (purgedOn !== day) {
        purgedOn = day
        // Its mode first: the owner's alone, at each start too.
        const captures = capturesFolder(dirname(this.statePath))
        this.service.purgeMachineActivity(new Date(now.getTime() - keptDays * 24 * 3_600_000).toISOString()).then((dropped) => {
          if (dropped > 0) warnOperator(ctx, `mndt: what ${dropped} run(s) did on computers forgotten, past ${keptDays} days`)
        }).catch((error: unknown) => {
          warnOperatorDaily(ctx, 'activity-purge', `mndt: the old activity on computers could not be forgotten (${day}): ${errorShape(error)}`, day)
        })
        // The turns' traces past their 30 days: counted before and after, in their folder only.
        purgeTraces(tracesFolder(dirname(this.statePath)), now).then((counted) => {
          if (counted.dropped > 0) warnOperator(ctx, `mndt: traces purge: ${counted.before} before, ${counted.after} after, ${counted.dropped} dropped`)
        }).catch((error: unknown) => {
          warnOperatorDaily(ctx, 'traces-purge', `mndt: the old traces could not be dropped (${day}): ${errorShape(error)}`, day)
        })
        ownFolder(captures).then(() => purgeCaptures(captures, now, keptDays)).then((dropped) => {
          if (dropped > 0) warnOperator(ctx, `mndt: ${dropped} capture(s) of computers dropped, past their ${keptDays} days`)
        }).catch((error: unknown) => {
          warnOperatorDaily(ctx, 'captures-purge', `mndt: the old captures of computers could not be dropped (${day}): ${errorShape(error)}`, day)
        })
      }
      void (async () => {
        try {
          let items = await readAutomations(this.automationsPath, legacyAt)
          if (Number.isFinite(every) && every > 0) {
            const minutes = Math.max(1, Math.round(every / 60_000))
            if (!items.some(item => item.id === 'auto_briefing' && item.everyMinutes === minutes)) {
              items = await updateAutomations(this.automationsPath,
                current => current.map(item => (item.id === 'auto_briefing' ? { ...item, everyMinutes: minutes, enabled: true } : item)), legacyAt)
            }
          }
          const team = this.proxyUserHeader !== undefined && this.proxyUserHeader !== ''
          const table = team ? await this.grants.grants() : undefined
          const owners = table?.ok === true ? ownersOf(table.grants) : new Set<string>()
          if (team && owners.size === 0) {
            // Without a readable owner nothing runs, and nothing is switched off either.
            warnOperatorDaily(ctx, 'automations-owner', `mndt: automations skipped (${day}): the role table names no owner, or cannot be read`, day)
            return
          }
          if (team && !Number.isFinite(every)) {
            // The briefing is a task of @briefing since the ninth jump: passed once, before anything of this pass runs.
            const passed = await migrateBriefing(this.service, this.automationsPath, legacyAt, { owners, timeZone, now })
            if (passed !== undefined) {
              warnOperatorOnce(ctx, 'briefing-migration', passed)
              items = await readAutomations(this.automationsPath, legacyAt)
            }
          }
          if (team) {
            // On a team instance an automation runs once an owner enabled it. One
            // enabled otherwise (the deployment default auto_briefing included) is
            // switched off with its reason, so the page shows what runs and why not.
            const stray = items.filter(item => item.enabled && automationRefusal(item, true, owners) !== undefined)
            if (stray.length > 0) {
              items = await updateAutomations(this.automationsPath, current => current.map((candidate) => {
                const reason = candidate.enabled ? automationRefusal(candidate, true, owners) : undefined
                return reason === undefined ? candidate : { ...candidate, enabled: false, lastOutcome: reason }
              }), legacyAt)
              for (const item of stray) warnOperator(ctx, `mndt: automation ${item.id} ${automationRefusal(item, true, owners) ?? 'disabled'}`)
            }
          }
          for (const item of dueAutomations(items, now, timeZone)) {
            if (running.has(item.id)) {
              warnOperatorDaily(ctx, `automation-running-${item.id}`, `mndt: automation ${item.id} not started (${day}): its previous run is still going`, day)
              continue
            }
            // The slot is reserved under the registry's line: read again, still due,
            // stamped, and only then started. Never twice, whatever overlaps.
            const reserved = await reserveRun(this.automationsPath, item.id, now, timeZone, legacyAt)
            if (reserved === undefined) continue
            // The run is the owner's who enabled it (team), private.
            fire(reserved, team ? reserved.enabledBy?.toLowerCase() : undefined)
          }
        } catch (error) {
          // Its shape only: a JSON error quotes the start of the file, a prompt.
          warnOperatorDaily(ctx, 'automations-read', `mndt: could not read the automations (${day}): ${errorShape(error)}`, day)
        } finally {
          ticking = false
        }
      })()
    }
    ctx.effect(() => {
      const handle = setInterval(tick, 30_000)
      tick()
      return () => { clearInterval(handle) }
    }, 'mndt: scheduled automations')
  }

  /** @returns the mounted MCP connectors. */
  private connectorRows(): { module: string; server: string; enabled: boolean }[] {
    const rows: { module: string; server: string; enabled: boolean }[] = []
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.group !== undefined) continue
      const module = entry.options.name
      if (!module.includes('mcp-client')) continue
      const config: unknown = entry.options.config
      const server = typeof config === 'object' && config !== null && 'serverName' in config
        && typeof (config as { serverName?: unknown }).serverName === 'string'
        ? (config as { serverName: string }).serverName
        : module
      rows.push({ module, server, enabled: !entry.disabled })
    }
    return rows.sort((a, b) => a.server.localeCompare(b.server))
  }

  /** @param capability - what an action needs. @returns whether this workstation may do it. */
  private async allowed(capability: 'workflows.write' | 'rights.write' | 'agents.write'): Promise<{ allowed: boolean; reason: string }> {
    const table = await this.grants.grants()
    if (!table.ok) return { allowed: false, reason: this.unreadableGrants(table.reason) }
    return can(table.grants, this.identity, capability)
  }

  /**
   * On a team workbench (several people behind single sign-on), every person
   * reaches the same shell, so this Remote would act as the workstation's
   * identity for anyone: read everything, decide a card, run a mission as the
   * owner. There, the product API serves each person under their own identity,
   * and the Remote is closed. A workstation of one person keeps it.
   * @returns the refusal, as the Remote's JSON answer, or undefined when open.
   */
  /**
   * @param ctx - the host context.
   * @returns the mission runner. Its agent gets the team's allow-list (MCP tools
   * only, never the engine's shell, files, web or subagents) unless this host
   * is declared a solo workstation (DSH_MNDT_SOLO_WORKSTATION=1, refused on a
   * team instance): a missing or mistyped setting never opens the whole engine.
   */
  /**
   * @param reason - why the role table cannot be read (its file, row or code).
   * @returns what a machine tool's answer says of it: one sentence.
   */
  private unreadableGrants(reason: string): string {
    // Its file, row or code go to the operator's log, once per change of the reason.
    warnOperatorOnce(this.ctx, 'grants-unreadable', `mndt: the grant table cannot be read: ${reason}`)
    return GRANTS_UNREADABLE
  }

  /**
   * @param error - what failed under a machine tool.
   * @returns what its answer may say (public-failure.ts).
   */
  private publicError(error: unknown): string {
    return publicFailure(error, 'échec de l’opération', (line) => { warnOperator(this.ctx, line) }, 'a machine tool failed')
  }

  private missionRunner(ctx: Context): DshMissionRunner {
    const readiness = this.readinessFor(ctx)
    const configured = this.requiredConfigured()
    const timeZone = this.timeZoneFor(ctx)
    // Read at each mission: a facts server mounted later counts from its next briefing.
    // Unlike the approvals (required whatever is on disk), the descriptor's
    // disappearance LIFTS the facts' requirement: the runner says each such
    // passage once in the operator's log, and the mission records it.
    const factsConfigured = (): boolean => configuredInSpace(dirname(this.statePath))('workbench_facts')
    // What a mission cost, from the same grid as the turns' (read at each runner).
    const prices = readPrices(process.env.MNDT_PRICES_FILE ?? join(dirname(this.statePath), 'prices.json'))
    const modelRoles = modelRolesReader(ctx, prices)
    const routes = {
      unreachable: () => this.service.unreachableRoutes(),
      failed: (key: string) => this.service.noteRouteFailure(key),
      reached: (key: string) => this.service.clearRouteUnreachable(key),
    }
    return new DshMissionRunner(ctx, soloWorkstation(this.proxyUserHeader)
      ? { readiness, configured, timeZone, factsConfigured, prices, modelRoles, routes, running: this.#missionsRunning }
      : {
        tools: TEAM_MISSION_POLICY, readiness, configured, timeZone, factsConfigured, prices, modelRoles, routes,
        running: this.#missionsRunning,
      })
  }

  /**
   * @returns whether a required server (the approvals, the facts of a
   * briefing) is to be required here. Only a declared solo workstation
   * (soloWorkstation: opt-in, always false behind the proxy) mounts no
   * connector and so requires only those its space configures; anywhere else
   * they are required whatever is on disk — a missing descriptor never lifts
   * the requirement in silence.
   */
  private requiredConfigured(): (server: string) => boolean {
    return requiredServersRule(this.proxyUserHeader, dirname(this.statePath))
  }

  /**
   * @param ctx - the host context, for the operator's warning.
   * @returns the instance's time zone (DSH_MNDT_TIME_ZONE), or the process's when unset or invalid (said once).
   */
  private timeZoneFor(ctx: Context): string {
    const { timeZone, refused } = instanceTimeZone(process.env.DSH_MNDT_TIME_ZONE)
    // Once, whether asked by the turns or by each mission's runner.
    if (refused !== undefined) warnOperatorOnce(ctx, 'time-zone', refused)
    return timeZone
  }

  /** One readiness for turns and missions: a server's unavailability is remembered once. */
  private readiness: ToolsReadiness | undefined

  /** @param ctx - the host context. @returns the servers' readiness, made once. */
  private readinessFor(ctx: Context): ToolsReadiness {
    this.readiness ??= toolsReadinessOf(ctx)
    return this.readiness
  }

  private closedToTeam(): string | undefined {
    return teamRemoteRefusal(this.proxyUserHeader)
  }

  /** @returns everything the morning page shows, as JSON. */
  @Remote('state')
  async state(): Promise<string> {
    const closed = this.closedToTeam()
    if (closed !== undefined) return closed
    try {
      const snapshot = await this.service.snapshot()
      const table = await this.grants.grants()
      const decision = table.ok ? can(table.grants, this.identity, 'workflows.write') : { allowed: false, reason: this.unreadableGrants(table.reason) }
      const role = table.ok ? roleOf(table.grants, this.identity) : undefined
      const page: PageState = {
        you: this.identity,
        canWrite: decision.allowed,
        ...(role === undefined ? {} : { role }),
        canAdmin: table.ok && can(table.grants, this.identity, 'rights.write').allowed,
        rolesFrom: this.rolesFrom,
        canShare: table.ok && can(table.grants, this.identity, 'sharing.write').allowed,
        missions: snapshot.missions.slice(0, 30),
        briefs: snapshot.briefs.slice(0, 30),
        // What a card keeps for the host alone never leaves it (withoutKept, review C of the 14th).
        approvals: snapshot.approvals.filter(approval => approval.state === 'pending').map(withoutKept),
        memories: snapshot.memories.slice(0, 20),
        events: snapshot.events.slice(-40),
        mandates: snapshot.mandates,
      }
      return JSON.stringify({ ok: true, page })
    } catch (error) {
      return JSON.stringify({ ok: false, error: this.publicError(error) })
    }
  }

  /**
   * Run one mission for real.
   * @param kind - what the mission is.
   * @param prompt - the instruction as the person wrote it.
   * @returns the finished mission and its brief, or the reason it failed.
   */
  @Remote('runMission')
  async runMission(kind: MissionKind, prompt: string): Promise<string> {
    const closed = this.closedToTeam()
    if (closed !== undefined) return closed
    const decision = await this.allowed('workflows.write')
    if (!decision.allowed) return JSON.stringify({ ok: false, error: decision.reason })
    let mission: Mission
    try {
      mission = await this.service.createMission({ kind, prompt, createdBy: this.identity })
      await this.service.startMission(mission.id, 'page')
    } catch (error) {
      return JSON.stringify({ ok: false, error: this.publicError(error) })
    }
    try {
      const result = await this.missionRunner(this.ctx).run(mission)
      const finished = await this.service.completeMission(mission.id, result)
      return JSON.stringify({ ok: true, value: finished })
    } catch (error) {
      // The runtime's words, for failMission: it serves the host's sentence and logs these.
      const raw = error instanceof Error ? error.message : String(error)
      await this.service.failMission(mission.id, raw, usedWhenStopped(error)).catch(() => undefined)
      const stored = await this.service.getMission(mission.id)
      // The host's sentence, as on the mission: the runtime's words are in the operator's log.
      return JSON.stringify({ ok: false, error: stored?.error ?? 'Erreur pendant l’exécution.', ...(stored === undefined ? {} : { value: { mission: stored } }) })
    }
  }

  /**
   * Search the whole state, not only the loaded page.
   * @param query - the search text.
   * @returns the matching rows, as JSON.
   */
  @Remote('search')
  async search(query: string): Promise<string> {
    const closed = this.closedToTeam()
    if (closed !== undefined) return closed
    try {
      const snapshot = await this.service.snapshot()
      const table = await this.grants.grants()
      const canAdmin = table.ok && can(table.grants, this.identity, 'rights.write').allowed
      return JSON.stringify({ ok: true, value: { hits: searchState(snapshot, this.identity, canAdmin, query, () => true,
        item => canReadMission({ identity: this.identity, channels: new Set(), decider: canAdmin }, item)) } })
    } catch (error) {
      return JSON.stringify({ ok: false, error: this.publicError(error) })
    }
  }

  /**
   * Stop a waiting mission.
   * @param id - the mission.
   * @returns the cancelled mission, or the reason it was refused.
   */
  @Remote('cancelMission')
  async cancelMission(id: string): Promise<string> {
    const closed = this.closedToTeam()
    if (closed !== undefined) return closed
    const decision = await this.allowed('workflows.write')
    if (!decision.allowed) return JSON.stringify({ ok: false, error: decision.reason })
    const rights = await this.allowed('rights.write')
    try {
      return JSON.stringify({ ok: true, value: await this.service.cancelMission(id, this.identity, rights.allowed) })
    } catch (error) {
      return JSON.stringify({ ok: false, error: this.publicError(error) })
    }
  }

  /**
   * Run a failed mission again.
   * @param id - the mission to repeat.
   * @returns the new mission and its brief, or the reason it failed.
   */
  @Remote('retryMission')
  async retryMission(id: string): Promise<string> {
    const closed = this.closedToTeam()
    if (closed !== undefined) return closed
    const decision = await this.allowed('workflows.write')
    if (!decision.allowed) return JSON.stringify({ ok: false, error: decision.reason })
    let mission: Mission
    try {
      mission = await this.service.retryMission(id, this.identity)
      await this.service.startMission(mission.id, 'page')
    } catch (error) {
      return JSON.stringify({ ok: false, error: this.publicError(error) })
    }
    try {
      const result = await this.missionRunner(this.ctx).run(mission)
      return JSON.stringify({ ok: true, value: await this.service.completeMission(mission.id, result) })
    } catch (error) {
      // The runtime's words, for failMission: it serves the host's sentence and logs these.
      const raw = error instanceof Error ? error.message : String(error)
      await this.service.failMission(mission.id, raw, usedWhenStopped(error)).catch(() => undefined)
      return JSON.stringify({ ok: false, error: (await this.service.getMission(mission.id))?.error ?? 'Erreur pendant l’exécution.' })
    }
  }

  /**
   * Approve or refuse a brief.
   * @param briefId - the brief.
   * @returns the updated brief, or the reason it was refused.
   */
  @Remote('approveBrief')
  async approveBrief(briefId: string): Promise<string> {
    const closed = this.closedToTeam()
    if (closed !== undefined) return closed
    const decision = await this.allowed('workflows.write')
    if (!decision.allowed) return JSON.stringify({ ok: false, error: decision.reason })
    try {
      return JSON.stringify({ ok: true, value: await this.service.approveBrief(briefId, this.identity) })
    } catch (error) {
      return JSON.stringify({ ok: false, error: this.publicError(error) })
    }
  }

  /**
   * Decide a pending approval.
   * @param approvalId - the approval.
   * @param decision - approved or rejected.
   * @param reason - why, when rejected.
   * @returns the decided approval.
   */
  @Remote('decide')
  async decide(approvalId: string, decision: ApprovalState, reason?: string): Promise<string> {
    const closed = this.closedToTeam()
    if (closed !== undefined) return closed
    const allowed = await this.allowed('rights.write')
    if (!allowed.allowed) return JSON.stringify({ ok: false, error: allowed.reason })
    try {
      // The one check of the API's route (members/decide-check.ts): the requester read again, a
      // connection never approved; no memory base here, so a memory card is not decided from the shell.
      const card = (await this.service.snapshot()).approvals.find(candidate => candidate.id === approvalId)
      if (card !== undefined && card.state === 'pending' && (decision === 'approved' || decision === 'rejected')) {
        const standing = async (subject: string) => standingInTable(await this.grants.grants(), subject)
        const refused = await checkDecision({
          actorOf: async (identity) => {
            const table = await this.grants.grants()
            const role = table.ok ? roleOf(table.grants, identity) : undefined
            return { identity, role, standing: await standing(identity), team: false }
          },
          standingOf: standing,
          snapshot: () => this.service.snapshot(),
        }, card, this.identity, decision)
        if (refused !== undefined) return JSON.stringify({ ok: false, error: refused.error, code: refused.code })
      }
      const decided = await this.service.decideApproval(approvalId, this.identity, decision, reason)
      return JSON.stringify({ ok: true, value: withoutKept(decided) })
    } catch (error) {
      return JSON.stringify({ ok: false, error: this.publicError(error) })
    }
  }

  /**
   * Keep a note for later.
   * @param scope - team, user or mission.
   * @param kind - fact, decision or preference.
   * @param text - the note.
   * @returns the stored note.
   */
  @Remote('remember')
  async remember(scope: 'team' | 'user' | 'mission', kind: 'fact' | 'decision' | 'preference', text: string): Promise<string> {
    const closed = this.closedToTeam()
    if (closed !== undefined) return closed
    const allowed = await this.allowed('agents.write')
    if (!allowed.allowed) return JSON.stringify({ ok: false, error: allowed.reason })
    try {
      return JSON.stringify({ ok: true, value: await this.service.remember({ scope, kind, text, createdBy: this.identity }) })
    } catch (error) {
      return JSON.stringify({ ok: false, error: this.publicError(error) })
    }
  }

  /** @returns the mounted MCP connectors, for the connectors surface. */
  @Remote('connectors')
  connectors(): { module: string; server: string; enabled: boolean }[] {
    return this.connectorRows()
  }
}

/**
 * @param path - the price grid file.
 * @returns the grid; without a file, an empty grid (every turn refused, with its reason).
 */
/** The screen's three buttons for the tenant's known routes; any other priced model is « other ». */
const MODEL_KINDS: Readonly<Record<string, { readonly kind: ModelChoice['kind']; readonly label: string }>> = {
  'scaleway-genapi/deepseek-v4.1-flash': { kind: 'rapide', label: 'Rapide' },
  'scaleway-genapi/glm-5.3': { kind: 'analyse', label: 'Analyse' },
  'vllm-qwen/*': { kind: 'local', label: 'Qwen local' },
}

/**
 * The models an agent may be given: the priced routes of the grid. A route
 * priced for all its models (`<provider>/*`) is offered with the model its
 * environment names (VLLM_QWEN_MODEL for the H100), and not at all without one.
 * @param grid - the price grid.
 * @param qwenModel - the H100's model, from model.env.
 * @returns the choices, in the grid's order.
 */
export function modelChoices(grid: PriceGrid, qwenModel: string | undefined): ModelChoice[] {
  const choices: ModelChoice[] = []
  for (const [key, price] of Object.entries(grid)) {
    const at = key.indexOf('/')
    if (at <= 0) continue
    const provider = key.slice(0, at)
    let model = key.slice(at + 1)
    if (model === '*') {
      if (provider !== 'vllm-qwen' || qwenModel === undefined || qwenModel.trim() === '') continue
      model = qwenModel.trim()
    }
    const known = MODEL_KINDS[key]
    choices.push({
      provider,
      model,
      label: known?.label ?? model,
      kind: known?.kind ?? 'other',
      eur: price === null ? null : { input: price.input, output: price.output },
    })
  }
  return choices
}

function readPrices(path: string): PriceGrid {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return {}
    throw error
  }
  return parsePrices(text)
}

/**
 * @param ctx - the host context (the operator's log).
 * @param prices - the space's price grid.
 * @returns the reader of the space's models by role (DSH_MNDT_MODEL_ROLES_FILE, roles.json):
 * read at each call, so a change applies from the next turn.
 */
export function modelRolesReader(ctx: Context, prices: PriceGrid): () => Promise<ModelRolesRead> {
  return async () => {
    const file = process.env.DSH_MNDT_MODEL_ROLES_FILE
    const read = await readModelRoles(file, process.env, prices)
    if (!read.ok) {
      const day = new Date().toISOString().slice(0, 10)
      warnOperatorDaily(ctx, 'model-roles', `mndt: the space's models by role (${file ?? '?'}) refuse every turn (${day}): ${read.reason}`, day)
    }
    return read
  }
}
