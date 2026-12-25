/**
 * The Duke Workbench HTTP API.
 *
 * One handler from a request to a response, so it is testable without a socket,
 * and one thin adapter that puts it on the network. Every route authenticates
 * first, then asks the grant table before it changes anything. A refusal is a
 * JSON body with its reason, never an empty success.
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { DEFAULT_EUR_PER_COUNCIL_TURN, DEFAULT_EUR_PER_PARALLEL_TURN, DIRECT_CARDS, DIRECT_MEMORY_SCOPES, DirectRefusal, needsApproval, isMissionKind, ContextRefusal, CoordinationRefusal, MAX_DIRECT_MEMBERS, HelpRefusal, runsOf, servedMessage, SkillRefusal, UnreadableApproval } from './core/index.ts'
import { checkedScheduleProposal, instanceTimeZone, nextRuns, runsThisMonth, ScheduleRefusal, wallClock } from './core/index.ts'
import type { Message, Schedule, ScheduleDestination, ScheduleProposal, ServedMessage } from './core/index.ts'
import type {
  ApprovalState,
  Brief,
  WorkbenchEvent,
  Mission,
  MissionStatus,
  Visibility,
} from './core/index.ts'
import type { WorkbenchService, MissionResult, WorkbenchState, Approval } from './core/index.ts'
import { isClock, nextRunAt, normalise, readAutomations, runAutomation, updateAutomations } from './automations.ts'
import type { Automation } from './automations.ts'
import { isPlainAscii } from './core/address.ts'
import { operatorLine } from './operator-log.ts'
import { isRefusal, publicFailure } from './public-failure.ts'
import { dropCaptures, noteMachineAction, readCapture } from './machine-activity.ts'
import { dropTraces, liveTrace, readTrace, servedTrace } from './traces.ts'
import type { TraceAccess } from './traces.ts'
import { noteToolRefusal, readActor, runOfToken } from './machine-tools.ts'
import { canonicalPath, fromGatewayItself, identityOf } from './identity.ts'
import type { MemberChanges } from './members/changes.ts'
import {
  VIEWER_WITHDRAWS, addsConnection, cardDecision, conversationGestures, memoryCardDecision, openings, sharesNote, startsComputer,
  taskAuthority, taskGestures,
} from './members/rights.ts'
import type { CardDecision } from './members/rights.ts'
import { checkDecision } from './members/decide-check.ts'
import type { DecisionDeps, DecisionRefusal } from './members/decide-check.ts'
import type { Actor } from './members/rights.ts'
import { ROLES_UNREADABLE, standingInTable } from './members/standing.ts'
import type { Standing } from './members/standing.ts'
import type { Headers, IdentityOptions } from './identity.ts'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { can, grantableRoles, roleChangeRefusal, roleOf } from './policy.ts'
import { asRole } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import { searchState } from './search.ts'
import { MemoryRefusal } from './memory/base.ts'
import { agentReader } from './memory/agent-reader.ts'
import { addDomain, DOMAINS_SENTENCES, DomainsRefusal, membersDomains, readCatalog, removeDomain, setMemberDomains, SUGGESTED_DOMAINS } from './memory/domains.ts'
import type { MemberDomains } from './memory/domains.ts'
import { CARD_REFUSALS, MemoryCardRefusal, memoryCardRight, memoryProposalOf, memoryScopeProposalOf, writerFor } from './memory/cards.ts'
import type { MemoryScopeKind } from './memory/base.ts'
import { legacy, MEMORY_BACKUP_DAYS_DEFAULT, MEMORY_UNAVAILABLE, newNoteId, served as servedNote } from './memory/team-memory.ts'
import type { TeamMemory } from './memory/team-memory.ts'
import { canReadApproval, canReadEvent, canReadMandate, canReadMission, canReadSchedule, cardOrigin, scheduleChannel, servedCard, servedEvent, withoutKept } from './visibility.ts'
import type { Reader } from './visibility.ts'
import type { GrantSource } from './policy.ts'
import { mandateState, missionRefusal } from './mandates.ts'
import type { PageState } from './types.ts'
import type { LaunchRefusal, TaskScheduler } from './task-runs.ts'
import type { TurnScheduler } from './turns.ts'
import { ROUTE_UNREACHABLE, routeKey, spentThisMonth, unattributedCouncilEur, usedWhenStopped } from './core/index.ts'
import type { Channel, ConnectionProposal, MemoryProposal, MemoryScopeProposal } from './core/index.ts'
import { ConnectionBusy, connectionEntry, keyShape, keysOf, MAX_MASKED_LENGTH, maskPastedKeys, myConnections, stateOf, teamConnections, TooManyConnections, VaultDamaged, VaultUnavailable } from './connections/index.ts'
import type { PersonalConnections } from './connections/index.ts'

/** One request as the handler sees it. */
export interface MndtApiRequest {
  readonly method: string
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly authorization?: string
  readonly headers?: Headers
  readonly body?: string
}

/** One response. */
export interface MndtApiResponse {
  readonly status: number
  readonly body: unknown
  /** A file answered as it is (the team page), instead of the JSON body. */
  readonly file?: {
    readonly contentType: string
    readonly data: Buffer
    /** A person's own (a capture): kept by no cache. */
    readonly private?: true
  }
}

/** Runs one mission for real. */
export interface MissionRunner {
  /**
   * @param mission - the mission to run.
   * @returns the brief material the run produced.
   */
  run(mission: Mission): Promise<MissionResult>
}

/** One mounted connector, as the product shows it. */
export interface ConnectorInfo {
  readonly module: string
  readonly server: string
  readonly enabled: boolean
}

/** What the API needs. */
/** One person's token counters, summed from the missions they ran. */
interface UsageTotals {
  user: string
  missions: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/**
 * One model an agent may be given: a priced route of the price grid. `kind`
 * gives the screen its three buttons (rapide, analyse, local), `eur` its price
 * per million tokens (null when to be provided: such a model is refused for a turn).
 */
export interface ModelChoice {
  readonly provider: string
  readonly model: string
  readonly label: string
  readonly kind: 'rapide' | 'analyse' | 'local' | 'other'
  readonly eur: { readonly input: number; readonly output: number } | null
}

export interface MndtApiOptions {
  /** Where the team authority lives, for the member screen. */
  /** Where an unexpected error's detail is told to the operator (the web log); stderr by default. */
  readonly warn?: (message: string) => void
  /** The instance's IANA zone (DSH_MNDT_TIME_ZONE): a task's runs fall in it. The process's by default. */
  readonly timeZone?: string
  readonly authority?: {
    readonly baseUrl: string
    readonly token: string
    /** How long a role change waits for the authority (AUTHORITY_TIMEOUT_MS by default). */
    readonly timeoutMs?: number
  }
  /** Where the roles come from when there is no authority (« file » by default; « members »: the members service writes the file). */
  readonly rolesFrom?: 'file' | 'members' | 'local'
  /** The briefing schedule file, editable from the page. */
  readonly schedulePath?: string
  /** The automation registry, editable from the page. */
  readonly automationsPath?: string
  /** When the automations' scheduler last made a pass, served on GET /automations (a stopped scheduler shows). */
  readonly schedulerAt?: () => string | undefined
  /** The machine sidecar: one browser session per person. */
  /**
   * The machine service (the sidecar). timeoutMs bounds each call of « Mon
   * ordinateur » to it (a start included): 90 s unless said (tests).
   */
  readonly machines?: { readonly baseUrl: string; readonly token: string; readonly timeoutMs?: number }
  /** Where the captures of the turns' computers are kept (machine-activity.ts). Absent: none is served. */
  readonly capturesDir?: string
  /** Where the turns' traces are kept (traces.ts). Absent: only a running turn's is served. */
  readonly tracesDir?: string
  readonly service: WorkbenchService
  readonly runner: MissionRunner
  /**
   * The space's memory base (memory phase 1), when it has one: then every note is
   * read and written there, under the base's own rules, and state.json's notes are
   * no longer served. Absent, the notes stay in state.json, as before.
   */
  readonly memory?: TeamMemory
  /**
   * How many days the memory's backups are kept (MNDT_MEMORY_BACKUP_DAYS, 1 to 30;
   * default 7): an erased note may live on in a backup until then, said to the
   * reader as eraseRetentionDays.
   */
  readonly memoryBackupDays?: number
  /**
   * The domains' files (memory PR 3): the catalog (domains.json) and the role file
   * that carries each member's (grants.json). Absent (a remote authority, or no
   * role file): the domains are not this deployment's to keep, said (no-domains).
   */
  readonly domainsFiles?: { readonly catalog: string; readonly members: string }
  readonly identity: IdentityOptions
  readonly grants: GrantSource
  /**
   * A person's standing (members/standing.ts), read again at each call: on the raw role
   * table when the space keeps one. Absent: read on `grants`.
   */
  readonly standing?: (subject: string) => Promise<Standing>
  /** Mounted connectors, when the host can enumerate them. */
  readonly connectors?: () => Promise<readonly ConnectorInfo[]>
  /** The models an agent may be given (the priced routes), for the agent form. */
  readonly models?: () => Promise<readonly ModelChoice[]>
  /**
   * The members' personal connections (contract of 04/12): their vault, sealed under a
   * key read from Secret Manager. Absent: /me/connections and /connections answer 404.
   */
  readonly connections?: PersonalConnections
  /** Agent turns of mentions; without it, a mention queues a turn nobody runs. */
  readonly turns?: TurnScheduler
  /**
   * The members' changes, followed durably (members/changes.ts): journalled once and
   * tidied until done. Absent, POST /members/applied journals and tidies nothing more.
   */
  readonly memberChanges?: MemberChanges
  /** Runs a task by hand (POST /schedules/:id/run). */
  readonly tasks?: Pick<TaskScheduler, 'launch'>
  /** The organisation the top bar names: its name, its slug and, when declared, its environment (prod, preprod). */
  readonly org?: { readonly name: string; readonly slug: string; readonly env?: string }
  /** The instance's owner (create-tenant.sh --owner): never removed nor demoted from the screen. */
  readonly instanceOwner?: string
  /** The sign-on proxy's list of who may sign in, read-only (members service): each member's `canSignIn`. */
  readonly signInFile?: string
}

/** Where the standalone team page was built (vite, ui-mndt standalone): index.html and team-assets/. */
// Resolved, so a configured path with a trailing slash names the same folder.
const teamDir = (): string => resolve(process.env.DSH_MNDT_TEAM_DIR ?? resolve(import.meta.dirname, '..', '..', '..', 'client', 'ui-mndt', 'lib', 'team'))
const TEAM_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json; charset=utf-8',
}

/**
 * One file of the team page: `/team` and `/team/` are its index; anything else is a plain
 * file under the page's folder (no listing, no path out of it, no hidden file).
 * @param path - the request path, `/team…`.
 * @returns the file, or 404.
 */
async function teamFile(path: string): Promise<MndtApiResponse> {
  const rest = path.replace(/^\/team\/?/, '') || 'index.html'
  let name: string
  try { name = decodeURIComponent(rest) } catch { return respond(404, { error: 'no such file of the team page' }) }
  const root = teamDir()
  const target = resolve(root, name)
  if (!target.startsWith(`${root}/`) || name.split('/').some(part => part === '' || part.startsWith('.'))) {
    return respond(404, { error: 'no such file of the team page' })
  }
  const type = TEAM_TYPES[extname(target)]
  if (type === undefined) return respond(404, { error: 'no such file of the team page' })
  try {
    // The file as it really is: a symbolic link leading out of the built folder serves nothing.
    const [realRoot, real] = await Promise.all([realpath(root), realpath(target)])
    if (!real.startsWith(`${realRoot}/`)) return respond(404, { error: 'no such file of the team page' })
    const data = await readFile(real)
    return { status: 200, body: undefined, file: { contentType: type, data } }
  } catch {
    return respond(404, { error: 'no such file of the team page' })
  }
}

/** The API handler. */
export type MndtApi = (request: MndtApiRequest) => Promise<MndtApiResponse>

/** @param status - HTTP status. @param body - JSON body. @returns the response. */
function respond(status: number, body: unknown): MndtApiResponse {
  return { status, body }
}

/** The closed list of a connection's refusals (contract of 04/12, §6), with their statuses. */
const CONNECTION_REFUSALS = {
  'not-in-catalog': { status: 404, error: 'ce connecteur n’est pas au catalogue' },
  'key-rejected': { status: 400, error: 'cette clé est refusée' },
  'connector-busy': { status: 409, error: 'ce connecteur est en cours de changement' },
  'not-allowed': { status: 403, error: 'refusé' },
  'vault-unavailable': { status: 503, error: 'le coffre des connexions est momentanément indisponible' },
  'connections-unreadable': { status: 503, error: 'tes connexions ne peuvent pas être lues pour l’instant' },
} as const

/**
 * @param code - a code of the closed list.
 * @returns its refusal: the screen reads its code alone, never its text, which names no key.
 */
function connectionRefusal(code: keyof typeof CONNECTION_REFUSALS): MndtApiResponse {
  const refusal = CONNECTION_REFUSALS[code]
  return respond(refusal.status, { error: refusal.error, code })
}

/** @param error - a thrown value. @returns its message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** @returns today, as a plain date the mandate rules can compare. */
function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/** @param days - how far ahead. @returns that date, as a plain date. */
function daysAhead(days: number): string {
  const at = new Date()
  at.setUTCDate(at.getUTCDate() + days)
  return at.toISOString().slice(0, 10)
}

/** @param events - the journal. @returns it as CSV with a header line. */
function journalCsv(events: readonly WorkbenchEvent[]): string {
  const cell = (value: string | undefined): string => `"${(value ?? '').replaceAll('"', '""')}"`
  const lines = ['at,actor,action,subject,detail']
  for (const event of events) {
    lines.push([event.at, event.actor, event.action, event.subject, event.detail ?? ''].map(cell).join(','))
  }
  return `${lines.join('\n')}\n`
}

/**
 * Build the handler.
 * @param options - service, runner, identity and rights.
 * @returns the handler.
 */
/** How long a role change waits for the team authority, in milliseconds. */
export const AUTHORITY_TIMEOUT_MS = 10_000

export function createMndtApi(options: MndtApiOptions): MndtApi {
  const { service, runner, grants } = options

  /** @param capability - what the route needs. @returns the identity, or a refusal. */
  const authorise = async (
    identity: string,
    capability: 'workflows.write' | 'rights.write' | 'rights.read' | 'agents.write' | 'sharing.write',
  ): Promise<MndtApiResponse | undefined> => {
    const table = await grants.grants()
    if (!table.ok) return unreadableGrants(table.reason)
    const decision = can(table.grants, identity, capability)
    return decision.allowed ? undefined : respond(403, { error: decision.reason })
  }

  /**
   * Starting a mission on a team instance is the owner's alone (Missions is off
   * for members, shown « bientôt »); the rest of the team reads it as absent.
   * Automations start missions too, so creating, changing, enabling or running
   * one, and moving the briefing's hour, are closed the same way.
   * @param identity - the caller.
   * @returns the refusal, or undefined when they may start one.
   */
  const missionsClosed = async (identity: string): Promise<MndtApiResponse | undefined> => {
    if (!teamInstance) return undefined
    const table = await grants.grants()
    // Compared without case: an address is one person however it is written.
    const owner = table.ok && table.grants.some(grant => grant.subject.toLowerCase() === identity.toLowerCase() && grant.role === 'owner')
    return owner ? undefined : respond(404, { error: 'not found' })
  }

  /** Role changes, one at a time: the table is read again inside the section. */
  let roleChanges: Promise<unknown> = Promise.resolve()
  const serialRoleChange = <T>(work: () => Promise<T>): Promise<T> => {
    const next = roleChanges.then(work, work)
    roleChanges = next.catch(() => undefined)
    return next
  }

  /** A team instance: people other than the owner reach this API through the sign-on proxy. */
  const teamInstance = options.identity.proxyUserHeader !== undefined && options.identity.proxyUserHeader !== ''

  /** @param subject - a person. @returns their standing now (members/standing.ts). */
  const standingOf = async (subject: string): Promise<Standing> =>
    (options.standing === undefined ? standingInTable(await grants.grants(), subject) : await options.standing(subject))
  /** @param identity - the caller. @returns who acts, as the rights read them (members/rights.ts). */
  const actorOf = async (identity: string): Promise<Actor> => {
    const table = await grants.grants()
    const role = table.ok ? roleOf(table.grants, identity) : undefined
    return { identity, role, standing: await standingOf(identity), team: teamInstance }
  }
  /** The roles cannot be read now: nothing new is decided nor started (not a refusal of a right). */
  const rolesUnreadable = (): MndtApiResponse => respond(503, { error: ROLES_UNREADABLE, code: 'roles-unreadable' })
  /** @param who - the caller. @returns the refusal of a write their role does not allow, or of roles unread. */
  const readOnly = (who: Actor): MndtApiResponse => {
    if (who.team && who.standing.kind === 'unsure') return rolesUnreadable()
    // Gone since the request's gate (the table read again): no role, as everywhere.
    if (who.team && who.standing.kind === 'gone') return respond(403, { error: 'no role on this team: ask its owner', code: 'no-role' })
    return respond(403, { error: 'ton rôle permet de lire ici, pas d’écrire', code: 'read-only' })
  }

  /**
   * What one person may read, resolved once per request (see visibility.ts).
   * @param identity - the reader.
   * @returns their channels and whether they may decide.
   */
  const readerOf = async (identity: string): Promise<Reader> => readerIn(await service.snapshot(), await grants.grants(), identity)

  /**
   * The memory base's reader for a person: their role, the channels they are a
   * member of. @param memory - the base. @param identity - the person.
   */
  /** @param person - someone of the team. @returns their domains (member-domains.json), none when the space keeps none. */
  const domainsOfMembers = async (): Promise<(person: string) => readonly string[]> => {
    if (options.domainsFiles === undefined) return () => []
    const held = await membersDomains(options.domainsFiles.members).catch(() => new Map<string, MemberDomains>())
    return person => held.get(person.trim().toLowerCase())?.domains ?? []
  }
  const memoryReaderOf = async (memory: TeamMemory, identity: string) => {
    const table = await grants.grants()
    return memory.readerFor(identity, table.ok ? roleOf(table.grants, identity) : undefined, (await service.snapshot()).channels ?? [],
      (await domainsOfMembers())(identity))
  }
  /** What the one check of a decision reads here (members/decide-check.ts); a memory card needs `withMemory`. */
  const decisionDeps: DecisionDeps = { actorOf, standingOf, snapshot: () => service.snapshot() }
  /** @param base - the memory base, ready. @returns the check's reads, the base's rule included. */
  const withMemory = (base: NonNullable<ReturnType<TeamMemory['ready']>>): DecisionDeps => ({
    ...decisionDeps,
    memoryRight: async (card, identity) => {
      const table = await grants.grants()
      const memory = options.memory
      if (memory === undefined) return { canApprove: false, refusedBecause: 'note-gone' }
      return memoryCardRight(base, await memoryReaderOf(memory, identity), table.ok ? roleOf(table.grants, identity) : undefined, card)
    },
  })
  /** @param refused - the check's refusal. @returns it, in the API's words. */
  const decisionRefused = (refused: DecisionRefusal): MndtApiResponse => {
    if (refused.code === 'roles-unreadable') return rolesUnreadable()
    const { status, ...body } = refused
    return respond(status, body)
  }
  /** @param error - what a change of domains answered. @returns its status and the host's sentence. */
  const domainsRefusal = (error: unknown): MndtApiResponse => {
    if (!(error instanceof DomainsRefusal)) throw error
    const status = error.code === 'domains-changed' || error.code === 'removed' ? 409 : error.code === 'unknown-member' ? 404 : error.code === 'unreadable' ? 503 : 400
    return respond(status, { error: DOMAINS_SENTENCES[error.code], code: error.code })
  }
  /** @param memory - the space's memory. @returns its base when ready, else the refusal: said, never an empty memory. */
  const memoryBase = (memory: TeamMemory): { base: NonNullable<ReturnType<TeamMemory['ready']>> } | { refused: MndtApiResponse } => {
    const base = memory.ready()
    if (base !== undefined) return { base }
    const status = memory.status()
    return { refused: respond(503, { error: status.ok ? MEMORY_UNAVAILABLE : status.reason, code: 'memory-unavailable' }) }
  }
  /**
   * @param error - what the base answered. @param route - where (the operator's log).
   * @returns the host's sentence: a rule of the base broken, by its code; anything
   * else (the base down, a fault) the memory unavailable. Never an error's own text.
   */
  const memoryRefusal = (error: unknown, route: string): MndtApiResponse => {
    if (error instanceof MemoryRefusal) {
      // Said by its code alone (the recipe of 11/12): a rule of the base broken, never the note's text.
      warnInternal(`mndt memory: ${route} refused by the base (${error.code})`)
      if (error.code === 'invalid') return respond(400, { error: 'cette note n’est pas valide', code: 'invalid' })
      if (error.code === 'not-found') return respond(404, { error: 'note introuvable', code: 'not-found' })
      return respond(403, { error: 'cette note sort de tes droits', code: 'not-allowed' })
    }
    options.warn?.(`mndt memory: ${route} failed (${(error as { code?: string } | null)?.code ?? (error instanceof Error ? error.name : 'error')})`)
    return respond(503, { error: MEMORY_UNAVAILABLE, code: 'memory-unavailable' })
  }


  /**
   * Write the note of a memory card in `writing` (its approval decided): in the name
   * of who approved it, its id the card's, so a second attempt finds the note rather
   * than writing another. Written: the card is approved. Refused, or the base down:
   * the card goes back to pending with the refusal said. If even that fails, the card
   * stays in `writing` and the next read replays it (C on #195): never an orphan.
   * One attempt per card at a time (one worker).
   * @param card - the card, writing. @returns the card as it ends, and the refusal to serve, if any.
   */
  const finishing = new Map<string, Promise<{ approval?: Approval; refused?: MndtApiResponse }>>()
  const finishMemoryCard = (card: Approval): Promise<{ approval?: Approval; refused?: MndtApiResponse }> => {
    const running = finishing.get(card.id)
    if (running !== undefined) return running
    const attempt = writeCardNote(card).finally(() => finishing.delete(card.id))
    finishing.set(card.id, attempt)
    return attempt
  }
  const writeCardNote = async (card: Approval): Promise<{ approval?: Approval; refused?: MndtApiResponse }> => {
    const memory = options.memory
    const identity = card.decidedBy ?? ''
    const noteId = `mem_${card.id}`.slice(0, 64)
    const reopen = async (code: string, refused: MndtApiResponse) => {
      warnInternal(`mndt memory: the note of card ${card.id} was not written (${code}); the card is pending again`)
      const approval = await service.reopenApproval(card.id, identity, code).catch(() => undefined)
      return approval === undefined ? { refused } : { approval, refused }
    }
    if (memory === undefined) return reopen('memory-unavailable', respond(503, { error: 'cet espace n’a pas de mémoire', code: 'no-memory' }))
    try {
      const available = memoryBase(memory)
      if ('refused' in available) return await reopen('memory-unavailable', available.refused)
      const table = await grants.grants()
      const role = table.ok ? roleOf(table.grants, identity) : undefined
      const reader = await memoryReaderOf(memory, identity)
      const target = card.memoryProposal ?? card.memoryScopeProposal
      if (target === undefined) return await reopen('not-found', respond(404, { error: 'note introuvable', code: 'not-found' }))
      const writer = writerFor(reader, role, target.scope)
      // Already written, this very note (a write whose card could not follow): the card follows now.
      // Another note under that id is not this one: the write below is refused by the base.
      const found = await available.base.note(writer, noteId)
      const same = found !== undefined && found.createdBy === identity.trim().toLowerCase()
        && found.scope.kind === target.scope.kind && found.scope.id === target.scope.id
        && (card.memoryProposal === undefined || found.text === card.memoryProposal.text)
      if (!same) {
        if (card.memoryProposal !== undefined) {
          const proposal = card.memoryProposal
          await available.base.write(writer, {
            id: noteId, scope: proposal.scope, ...(proposal.audience === undefined ? {} : { audience: proposal.audience }),
            kind: proposal.kind, text: proposal.text, createdBy: identity,
            ...(proposal.source === undefined ? {} : { source: proposal.source }),
          })
        } else if (card.memoryScopeProposal !== undefined) {
          const move = card.memoryScopeProposal
          const moved = await available.base.replace(writer, move.noteId,
            { id: noteId, scope: move.scope, ...(move.audience === undefined ? {} : { audience: move.audience }) })
          if (moved === undefined) return await reopen('not-found', respond(404, { error: 'note introuvable', code: 'not-found' }))
        }
      }
    } catch (error) {
      const refused = memoryRefusal(error, 'a memory card')
      return reopen(error instanceof MemoryRefusal ? error.code : 'memory-unavailable', refused)
    }
    const approval = await service.noteApproval(card.id, noteId).catch(() => undefined)
    return approval === undefined ? { refused: respond(503, { error: MEMORY_UNAVAILABLE, code: 'memory-unavailable' }) } : { approval }
  }
  /** Replay every memory card left in `writing` (a restart, a failure on the way): at a read of the cards. */
  const replayWritingCards = async (): Promise<void> => {
    const writing = (await service.snapshot()).approvals.filter(approval => approval.state === 'writing')
    await Promise.all(writing.map(finishMemoryCard))
  }

  /**
   * The same reader, resolved from a given state: a decision checks it inside
   * its own write, on the state it changes (never on an earlier snapshot).
   * @param state - the state read.
   * @param table - the role table.
   * @param identity - the reader.
   * @returns their channels and whether they may decide.
   */
  const readerIn = (state: WorkbenchState, table: Awaited<ReturnType<typeof grants.grants>>, identity: string): Reader => {
    const all = state.channels ?? []
    const decides = (person: string): boolean => table.ok && can(table.grants, person, 'rights.write').allowed
    const decider = decides(identity)
    return {
      identity,
      // Read from the state as it is: reading never creates the person's lane.
      channels: new Set(all.filter(channel => channel.members.includes(identity)).map(channel => channel.id)),
      decider,
      // The channels whose cards nobody among their members may decide: they
      // rise to a decider (the cards alone, see visibility.ts).
      ...(decider
        // A direct is its people's alone: its cards never rise to a decider outside it.
        ? { channelsWithoutDecider: new Set(all.filter(channel => channel.kind !== 'direct' && !channel.members.some(decides)).map(channel => channel.id)) }
        : {}),
      // On a team instance, missions and briefs are read by role (visibility.ts).
      ...(teamInstance
        ? { missionRole: table.ok && table.grants.some(grant => grant.subject === identity && grant.role === 'owner') ? 'owner' as const : 'member' as const }
        : {}),
    }
  }

  /**
   * Start a queued mission and let the runner finish it.
   * @param mission - the mission just created.
   * @returns the finished mission, or a 502 carrying the failure.
   */
  const launch = async (mission: Mission): Promise<MndtApiResponse> => {
    const started = await service.startMission(mission.id, 'pending')
    try {
      const result = await runner.run(started)
      return respond(201, await service.completeMission(started.id, result))
    } catch (error) {
      // The runtime's words go to the operator's log (failMission); the caller
      // reads the host's sentence for the failure, as on the mission.
      await service.failMission(started.id, messageOf(error), usedWhenStopped(error))
      const failed = await service.getMission(started.id)
      return respond(502, { error: failed?.error ?? 'Erreur pendant l’exécution.', mission: failed })
    }
  }
  /**
   * What the reader may write of a channel that has no read of its own (contrat-contexte-get.md):
   * its context and its coordination, both owners and admins only (rights.write), as their POST
   * routes decide; on a direct, none (its POST routes refuse both). Served with each channel so the
   * screen no longer probes them by an empty POST.
   * Served by the reads alone (GET /channels, GET /channels/:id), never by a write's answer: the
   * screen keeps the `can` it last read (B, 22/12).
   * The context and the coordination themselves stay readable by every member of the channel:
   * the context is what its agents are told, the coordination what runs, and both reach each turn.
   * @param channel - a channel. @param writes - the reader's gestures (channelWrites).
   * @returns the gestures served with this channel.
   */
  const writesOn = (channel: Channel, writes: { readonly context: boolean; readonly coordination: boolean }) =>
    (channel.kind === 'direct' ? { context: false, coordination: false } : writes)
  /** @param identity - the reader. @returns their gestures on a team channel or a lane; none when the role table cannot be read. */
  const channelWrites = async (identity: string): Promise<{ readonly context: boolean; readonly coordination: boolean }> => {
    const table = await grants.grants()
    const may = table.ok && can(table.grants, identity, 'rights.write').allowed
    return { context: may, coordination: may }
  }
  /** @param channelId - a channel. @param identity - the caller. @returns it, when they are a member. */
  const memberChannel = async (channelId: string, identity: string): Promise<Channel | undefined> => {
    const channel = await service.channel(channelId)
    return channel !== undefined && channel.members.includes(identity) ? channel : undefined
  }

  /**
   * @param servers - MCP server names asked for.
   * @returns a 400 naming those not mounted, when the host can say which are.
   */
  /**
   * @param provider - an agent's route. @param model - its model.
   * @returns a 400 when the host lists its models (GET /models) and this one is not among them.
   */
  const unlistedModel = async (provider: string, model: string): Promise<MndtApiResponse | undefined> => {
    if (options.models === undefined) return undefined
    const listed = await options.models()
    if (listed.some(choice => choice.provider === provider.trim() && choice.model === model.trim())) return undefined
    return respond(400, { error: `model not offered: ${provider}/${model} (see GET /models)` })
  }

  const unmounted = async (servers: readonly string[]): Promise<MndtApiResponse | undefined> => {
    if (options.connectors === undefined || servers.length === 0) return undefined
    const mounted = new Set((await options.connectors()).filter(c => c.enabled).map(c => c.server))
    const missing = servers.filter(server => !mounted.has(server))
    // The refusal names what is mounted: the agent proposes again without asking a person.
    const available = [...mounted].sort()
    return missing.length === 0 ? undefined : respond(400, {
      error: `connector not mounted: ${missing.join(', ')}. Connecteurs disponibles : ${available.length === 0 ? 'aucun' : available.join(', ')}.`,
      code: 'connector-not-mounted',
    })
  }

  /**
   * The channels, messages and agents routes.
   * @param request - the request.
   * @param path - its normalised path.
   * @param identity - the proven caller.
   * @returns the response, or undefined for no such route.
   */
  const conversationRoute = async (request: MndtApiRequest, path: string, identity: string): Promise<MndtApiResponse | undefined> => {
    try {
      return await conversation(request, path, identity)
    } catch (error) {
      // A refusal of the host (a Refusal, core/refusal.ts, the typed refusals
      // included) is served with its words. Anything else (a plain Error from a
      // library, a TypeError, a JSON error, a system error carrying a path) is
      // an internal fault: the caller gets « internal error », the detail goes
      // to the operator's log (public-failure.ts).
      if (!isRefusal(error)) return respond(500, { error: failure(error, 'internal error', `internal error on ${request.method} ${path}`) })
      const reason = failure(error, 'internal error', `internal error on ${request.method} ${path}`)
      if (error instanceof CoordinationRefusal) return respond(400, { error: reason, code: error.code })
      if (error instanceof DirectRefusal) return respond(error.code === 'not-allowed' ? 403 : 400, { error: reason, code: error.code })
      if (error instanceof ContextRefusal) return respond(error.code === 'context-changed' ? 409 : 400, { error: reason, code: error.code })
      // One status per skill refusal, whichever route meets it (POST /agents, /agents/:id, /agents/:id/skills).
      if (error instanceof SkillRefusal) return respond(skillRefusalStatus(error.code), { error: reason, code: error.code })
      if (/^no (channel|message|agent|turn) /.test(reason)) return respond(404, { error: reason })
      if (/taken|exists|not available/.test(reason)) return respond(409, { error: reason })
      return respond(400, { error: reason, ...(typeof (error as { code?: unknown }).code === 'string' ? { code: (error as unknown as { code: string }).code } : {}) })
    }
  }

  /** The operator's log for an internal fault: the gateway's, or stderr on one clean line. */
  const warnInternal = options.warn ?? ((message: string): void => { process.stderr.write(`${operatorLine(message)}\n`) })
  /**
   * A role table that cannot be read: served as one sentence (« la table des
   * rôles est illisible », code grants-unreadable); its file, row or code go to
   * the operator's log, once per change of the reason.
   */
  let lastUnreadable: string | undefined
  const unreadableGrantsSentence = (reason: string): string => {
    if (reason !== lastUnreadable) {
      lastUnreadable = reason
      warnInternal(`mndt: the grant table cannot be read: ${reason}`)
    }
    return GRANTS_UNREADABLE
  }
  const unreadableGrants = (reason: string): MndtApiResponse =>
    respond(503, { code: 'grants-unreadable', error: unreadableGrantsSentence(reason) })
  /**
   * The machine service's answer (sessions, a desktop's or a browser's action):
   * on success the fields of the route's list only (no host, no token, no
   * error text); on a refusal, or a body carrying an error, the host's sentence
   * and a code, its body in the operator's log, never relayed.
   * @param answer - its HTTP answer.
   * @param body - its parsed body.
   * @param fields - the route's list of served fields.
   * @param agentHost - for an action: the agent's own host, never served as a page's address.
   * @returns what is served.
   */
  const machineAnswer = (
    answer: { readonly ok: boolean; readonly status: number },
    body: Record<string, unknown>,
    fields: MachineFields,
    agentHost?: string,
  ): MndtApiResponse => {
    // A body that says an error, even under a 2xx, is a refusal: its words are not served.
    if (answer.ok && typeof body.error !== 'string') return respond(answer.status, servedAction(machinePayload(body, fields), agentHost))
    warnInternal(`mndt: the machine service answered ${answer.status}: ${JSON.stringify(body).slice(0, 300)}`)
    return respond(answer.ok ? 502 : answer.status, { error: 'the machine service refused the request', code: 'machine-refused' })
  }
  /** @param what - the machine asked for. @returns its refusal, said by the host. */
  const machineRefused = (what: string): MndtApiResponse =>
    respond(502, { error: `the machine service could not start ${what}`, code: 'machine-start-failed' })
  /** The instance's zone: a task's runs fall in it. */
  const zone = options.timeZone ?? instanceTimeZone(undefined).timeZone

  /** @param approval - a card. @returns, for a pending propose_schedule card, its next three runs and the zone they are in. */
  const cardRuns = (
    approval: Approval,
    state?: WorkbenchState,
  ): { readonly nextRuns?: readonly string[]; readonly timeZone?: string; readonly eurPerMonthMax?: number } => {
    if (approval.kind !== 'propose_schedule' || approval.state !== 'pending' || approval.scheduleProposal === undefined) return {}
    const proposal = approval.scheduleProposal
    const now = new Date()
    // What it may cost this month, bounded by its agent's ceiling (#162): the decider reads it before saying yes.
    const planned = Math.round(proposal.eurPerRun * runsThisMonth(proposal.cadence, now, zone) * 100) / 100
    const agent = (state?.agents ?? []).find(candidate => candidate.id === proposal.agentId)
    return {
      nextRuns: nextRuns(proposal.cadence, now, zone).map(run => run.toISOString()),
      timeZone: zone,
      eurPerMonthMax: agent === undefined ? planned : Math.min(planned, agent.eurPerMonth),
    }
  }

  /**
   * A task as served to a reader: its next runs and the zone, what it may cost
   * this month, and the gestures this reader may make (the requester or a
   * decider pauses and deletes; only a decider resumes, a resume spends again).
   * @param schedule - a task. @param reader - who reads. @param state - the state.
   * @returns what is served.
   */
  const servedSchedule = (schedule: Schedule, state: WorkbenchState, who: Actor): Record<string, unknown> => {
    const { approvalId: _card, failures: _failures, lastSlotAt: _slot, runningSince, ...rest } = schedule
    const now = new Date()
    const agent = (state.agents ?? []).find(candidate => candidate.id === schedule.agentId)
    const planned = Math.round(schedule.eurPerRun * runsThisMonth(schedule.cadence, now, zone) * 100) / 100
    // The same rule as the routes (members/rights.ts): never a gesture they refuse.
    const gestures = taskGestures(schedule, who, state)
    return {
      ...rest,
      nextRuns: schedule.state === 'active' ? nextRuns(schedule.cadence, now, zone).map(run => run.toISOString()) : [],
      timeZone: zone,
      // Its runs of this month, as published (the zone's month).
      eurThisMonth: scheduleSpentThisMonth(state, schedule.id, now, zone),
      eurPerMonthMax: agent === undefined ? planned : Math.min(planned, agent.eurPerMonth),
      missed: schedule.missed ?? 0,
      // A run going on now: the screen says « en cours ».
      running: runningSince !== undefined,
      can: {
        // By hand: its requester or a decider; a paused task, a decider or, in its own lane, its requester.
        run: options.tasks !== undefined && runningSince === undefined && gestures.run,
        pause: gestures.pause, resume: gestures.resume,
        // The space's briefing is paused, never deleted (briefing-task.ts).
        delete: gestures.delete,
      },
    }
  }

  /** What may be served of a failure (public-failure.ts): the host's refusal, or the caller's fixed sentence. */
  const failure = (error: unknown, fallback: string, where: string): string => publicFailure(error, fallback, warnInternal, where)

  /** The role table, read once per request (the team check, then a route that needs it). */
  const rightsRead = new WeakMap<MndtApiRequest, ReturnType<typeof grants.grants>>()
  /** @param request - a request. @returns the role table as this request reads it, read once. */
  const rightsOf = (request: MndtApiRequest): ReturnType<typeof grants.grants> => {
    const known = rightsRead.get(request)
    if (known !== undefined) return known
    const read = grants.grants()
    rightsRead.set(request, read)
    return read
  }

  const conversation = async (request: MndtApiRequest, path: string, identity: string): Promise<MndtApiResponse | undefined> => {
    const parts = path.split('/').slice(1)
    const input = request.method === 'POST' ? parseBody(request.body) : {}
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])

    if (parts[0] === 'agents') {
      if (request.method === 'GET' && parts.length === 1) {
        const now = new Date().toISOString()
        const messages = (await service.snapshot()).messages ?? []
        const agents = await service.listAgents()
        const marks = await service.unreachableRoutes()
        return respond(200, {
          // Its own model's route's mark, only while it lasts (the screen says « route du modèle injoignable »).
          agents: agents.map(({ routeUnreachable: _stored, routeFailedAt: _pending, ...agent }) => ({
            ...agent,
            ...(marks.has(routeKey(agent)) ? { routeUnreachable: marks.get(routeKey(agent)) } : {}),
            eurThisMonth: spentThisMonth(messages, agent.id, now, true),
          })),
          // Councils closed without naming their members: one sum for the space, never per agent.
          eurUnattributedThisMonth: unattributedCouncilEur(messages, now),
        })
      }
      if (request.method === 'POST' && parts.length === 3 && parts[2] === 'retire') {
        // Retiring an agent is creating's mirror: owners and admins only.
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const agent = await service.retireAgent(parts[1] ?? '', identity)
        // A retired agent stops answering, a turn already running included.
        options.turns?.stop({ agentId: agent.id })
        return respond(200, { agent })
      }
      if (request.method === 'POST' && parts.length === 3 && parts[2] === 'skills') {
        // One skill attached or detached, applied to the agent as it stands
        // (two at the same time both count): owners and admins, as the agent itself.
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const add = typeof input.add === 'string' ? input.add : undefined
        const remove = typeof input.remove === 'string' ? input.remove : undefined
        try {
          const agent = await service.changeAgentSkill(parts[1] ?? '', { ...(add === undefined ? {} : { add }), ...(remove === undefined ? {} : { remove }) }, identity)
          return respond(200, { agent })
        } catch (error) {
          if (error instanceof SkillRefusal) {
            return respond(skillRefusalStatus(error.code), { error: failure(error, 'refused', 'a skill change failed'), code: error.code })
          }
          const said = isRefusal(error) ? failure(error, 'no agent', 'a skill change failed') : undefined
          if (said?.startsWith('no agent ') === true) return respond(404, { error: said, code: 'unknown-agent' })
          throw error
        }
      }
      if (request.method === 'POST' && parts.length <= 2) {
        // Creating and changing an agent (its instructions, model, connectors,
        // ceiling): owners and admins only (rights.write), decided by Stephane on
        // 15/11. agents.write alone would let every operator do it.
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const connectors = input.connectors === undefined ? undefined : strings(input.connectors)
        const missing = await unmounted(connectors ?? [])
        if (missing !== undefined) return missing
        const eurPerMonth = typeof input.eurPerMonth === 'number' ? input.eurPerMonth : undefined
        const skills = input.skills === undefined ? undefined : strings(input.skills)
        const text = (key: string): string | undefined => (typeof input[key] === 'string' ? input[key] : undefined)
        if (parts.length === 1 || text('provider') !== undefined || text('model') !== undefined) {
          const current = parts.length === 2 ? await service.agent(parts[1] ?? '') : undefined
          const offered = await unlistedModel(text('provider') ?? current?.provider ?? '', text('model') ?? current?.model ?? '')
          if (offered !== undefined) return offered
        }
        if (parts.length === 1) {
          const table = await grants.grants()
          const creatorRole = table.ok ? roleOf(table.grants, identity) : undefined
          const agent = await service.createAgent({
            handle: text('handle') ?? '',
            name: text('name') ?? '',
            provider: text('provider') ?? '',
            model: text('model') ?? '',
            ...(text('instructions') === undefined ? {} : { instructions: text('instructions') as string }),
            ...(connectors === undefined ? {} : { connectors }),
            ...(eurPerMonth === undefined ? {} : { eurPerMonth }),
            ...(skills === undefined ? {} : { skills }),
          }, identity, creatorRole)
          return respond(201, { agent })
        }
        const table = await grants.grants()
        const role = table.ok ? roleOf(table.grants, identity) : undefined
        const patch = {
          ...(text('name') === undefined ? {} : { name: text('name') as string }),
          ...(text('provider') === undefined ? {} : { provider: text('provider') as string }),
          ...(text('model') === undefined ? {} : { model: text('model') as string }),
          ...(text('instructions') === undefined ? {} : { instructions: text('instructions') as string }),
          ...(connectors === undefined ? {} : { connectors }),
          ...(eurPerMonth === undefined ? {} : { eurPerMonth }),
          ...(skills === undefined ? {} : { skills }),
        }
        const agent = await service.updateAgent(parts[1] ?? '', patch, identity, role)
        return respond(200, { agent })
      }
      return undefined
    }

    // ---- channels
    if (request.method === 'GET' && parts.length === 1) {
      const writes = await channelWrites(identity)
      const who = await actorOf(identity)
      const listed = await service.channelsOf(identity)
      return respond(200, {
        channels: listed.map(channel => ({ ...channel, can: { ...writesOn(channel, writes), ...conversationGestures(channel, who) } })),
        // Where they may open a conversation (members/rights.ts): the routes' own rule.
        can: openings(who),
      })
    }
    if (request.method === 'POST' && parts.length === 1) {
      const denied = await authorise(identity, 'workflows.write')
      if (denied !== undefined) return denied
      const who = await actorOf(identity)
      if (!openings(who).createChannel) return readOnly(who)
      const connectors = strings(input.connectors)
      const missing = await unmounted(connectors)
      if (missing !== undefined) return missing
      const channel = await service.createChannel({
        ...(typeof input.name === 'string' && input.name !== '' ? { name: input.name } : {}),
        ...(typeof input.title === 'string' ? { title: input.title } : {}),
        members: strings(input.members),
        agents: strings(input.agents),
        connectors,
      }, identity)
      return respond(201, { channel })
    }
    const channelId = parts[1] ?? ''
    const channel = await memberChannel(channelId, identity)
    // Not a member: the channel does not exist for them (never an empty list).
    if (channel === undefined) return respond(404, { error: `no channel ${channelId}` })
    // Every message this route answers passes here: what each reader may get of it.
    const activities = (await service.snapshot()).machineActivity
    const served = (message: Message): ServedMessage => servedMessage(message, identity, activities)

    if (request.method === 'GET' && parts.length === 2) {
      const gestures = conversationGestures(channel, await actorOf(identity))
      return respond(200, { channel: { ...channel, can: { ...writesOn(channel, await channelWrites(identity)), ...gestures } } })
    }

    if (request.method === 'GET' && parts.length === 3 && parts[2] === 'messages' && request.query?.before !== undefined) {
      // The history past the last 200: the messages strictly before one, read as the page reads them.
      if (request.query.since !== undefined || request.query.after !== undefined) {
        return respond(400, { error: 'before ne se combine ni avec since ni avec after', code: 'bad-cursor' })
      }
      const asked = request.query.limit ?? '50'
      const limit = /^[0-9]{1,3}$/.test(asked) ? Number(asked) : NaN
      if (!(limit >= 1 && limit <= 200)) return respond(400, { error: 'limit va de 1 à 200', code: 'bad-limit' })
      const page = await service.messagesBefore(channel.id, request.query.before, limit)
      if (page === undefined) return respond(404, { error: 'ce message n’est pas dans ce canal', code: 'message-not-found' })
      return respond(200, { messages: page.messages.map(served), more: page.more })
    }

    if (request.method === 'GET' && parts.length === 3 && parts[2] === 'messages') {
      const limit = Number(request.query?.limit ?? 200)
      const since = request.query?.since
      if (since !== undefined) {
        if (Number.isNaN(Date.parse(since))) return respond(400, { error: 'since is an ISO instant' })
        const changed = await service.changedSince(channel.id, since, Number.isFinite(limit) && limit > 0 ? limit : 200)
        return respond(200, { ...changed, messages: changed.messages.map(served) })
      }
      const after = request.query?.after
      const page = await service.messages(channel.id, after, Number.isFinite(limit) && limit > 0 ? limit : 200)
      // The first load says whether older messages remain (every message of the channel is
      // served to its members, a deleted one as such): the screen never guesses it from a count.
      const first = page[0]
      const more = after !== undefined
        ? undefined
        : first !== undefined && ((await service.messagesBefore(channel.id, first.id, 1))?.messages.length ?? 0) > 0
      // The cursor of the first poll: the channel's last change, whatever this page holds.
      return respond(200, {
        messages: page.map(served),
        cursor: await service.lastChange(channel.id),
        ...(more === undefined ? {} : { more }),
      })
    }

    if (request.method === 'POST' && parts.length === 3 && parts[2] === 'messages') {
      // A direct is closed to a Lecteur: they read the ones they have (members/rights.ts).
      const poster = await actorOf(identity)
      if (!conversationGestures(channel, poster).post) return readOnly(poster)
      // A key pasted in the thread is masked before it is kept and before any model reads it (decision of 04/12).
      const written = typeof input.text === 'string' ? input.text : ''
      // The masking reads a bounded text: a longer one is refused whole, never kept in part nor echoed.
      if (written.length > MAX_MASKED_LENGTH) return respond(413, MESSAGE_TOO_LONG)
      // Fails closed: a writer whose keys cannot be opened now is refused, never kept in clear (its text is not echoed).
      let known: readonly string[] = []
      if (options.connections !== undefined) {
        try {
          known = await keysOf(options.connections.vault, identity)
        } catch (error) {
          const cause = error instanceof VaultUnavailable ? 'vault key or its version not read'
            : error instanceof VaultDamaged ? 'a damaged connection file'
              : error instanceof TooManyConnections ? `${error.held} connection files, more than the masking reads`
                : 'vault unreadable'
          warnInternal(`mndt: a message refused before it was kept: its writer's keys cannot be opened (${cause})`)
          return connectionRefusal('vault-unavailable')
        }
      }
      // The masking itself fails closed too: whatever it throws (its cap on known keys, an
      // unforeseen error), the message is refused (503), never kept in clear, and neither
      // its text nor the error's (which might quote it) is served or logged; its name alone is.
      let text: string
      try {
        text = maskPastedKeys(written, known).text
      } catch (error) {
        warnInternal(`mndt: a message refused before it was kept: its masking failed (${error instanceof Error ? error.name : 'unknown'})`)
        return connectionRefusal('vault-unavailable')
      }
      const replyTo = typeof input.replyTo === 'string' ? input.replyTo : undefined
      const message = await service.postMessage(channel.id, identity, text, replyTo)
      // A reply to an agent's escalated question, by a member who may write,
      // answers it and gives the asker the hand again.
      const writer = replyTo !== undefined && (await grants.grants()).ok
        ? await authorise(identity, 'workflows.write') === undefined
        : false
      const answered = writer ? await service.answerEscalation(message, identity) : undefined
      options.turns?.launch(answered ?? message)
      return respond(201, { message: served(answered ?? message) })
    }

    // The capture of a turn on its actor's computer: the actor's alone. Anyone
    // else, the channel's other members and its owner included, is told there is none.
    if (request.method === 'GET' && parts.length === 7 && parts[2] === 'messages' && parts[4] === 'turns' && parts[6] === 'capture') {
      const absent = respond(404, { error: 'no capture', code: 'no-capture' })
      const runId = parts[5] ?? ''
      const message = (await service.messages(channel.id)).find(candidate => candidate.id === parts[3])
      const own = message?.deletedAt === undefined && message !== undefined && runsOf(message).includes(runId)
      const did = own ? activities?.[runId] : undefined
      if (did?.channelId !== channel.id || did.actor.trim().toLowerCase() !== identity.trim().toLowerCase()) return absent
      if (options.capturesDir === undefined || !did.entries.some(entry => entry.capture === true)) return absent
      const data = await readCapture(options.capturesDir, runId)
      return data === undefined ? absent : { status: 200, body: undefined, file: { contentType: 'image/png', data, private: true } }
    }

    // A turn's trace, as this reader may read it now (traces.ts): the message readable, the
    // turn one of its own; every step shown only when each of its origins is readable now.
    // The owner has no way round here.
    if (request.method === 'GET' && parts.length === 7 && parts[2] === 'messages' && parts[4] === 'turns' && parts[6] === 'trace') {
      const absent = respond(404, { error: 'aucune trace', code: 'trace-not-found' })
      // The whole channel, not the last 200: an older message keeps its trace, and its history.
      const all = await service.messages(channel.id, undefined, Number.POSITIVE_INFINITY)
      const message = all.find(candidate => candidate.id === parts[3])
      const turn = message?.deletedAt === undefined ? message?.turns?.find(candidate => candidate.id === parts[5]) : undefined
      if (message === undefined || turn === undefined) return absent
      const tracesDir = options.tracesDir
      const stored = liveTrace(turn.id) ?? (tracesDir === undefined
        ? undefined
        : await readTrace(tracesDir, channel.id, turn.id).catch((error: unknown) => {
          warnInternal(`mndt: a trace could not be read (${error instanceof Error ? error.name : 'unknown'})`)
          return undefined
        }))
      const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()
      const table = await rightsOf(request)
      // Built once for the whole read: the channel's members, its messages still there.
      const memberHere = channel.members.some(person => same(person, identity))
      const keptHere = new Set(all.filter(candidate => candidate.deletedAt === undefined).map(candidate => candidate.id))
      // The notes this reader reads now, through the base's own rule: valid, not moved, not erased.
      const notes = new Map<string, { kind: string; scope: string; text: string }>()
      const noteIds = [...new Set((stored?.steps ?? []).flatMap(step => step.origins).flatMap(origin => (origin.kind === 'memory' ? [origin.noteId] : [])))]
      if (noteIds.length > 0 && options.memory !== undefined) {
        const base = options.memory.ready()
        if (base !== undefined) {
          try {
            const reader = await memoryReaderOf(options.memory, identity)
            for (const id of noteIds) {
              const row = await base.note(reader, id)
              if (row !== undefined) notes.set(id, { kind: row.kind, scope: row.scope.kind, text: row.text })
            }
          } catch (error) {
            // The base unread: every step that carries a note stays masked.
            notes.clear()
            warnInternal(`mndt: the notes of a trace could not be read (${error instanceof Error ? error.name : 'unknown'})`)
          }
        }
      }
      const access: TraceAccess = {
        reader: identity,
        role: table.ok ? roleOf(table.grants, identity) : undefined,
        // A trace's origins name its own channel only: any other channel reads as not a member.
        member: id => id === channel.id && memberHere,
        messageKept: (channelId, messageId) => channelId === channel.id && keptHere.has(messageId),
        notes,
        label: server => connectionEntry(server)?.label,
      }
      return respond(200, servedTrace(stored, turn, access))
    }

    if (request.method === 'POST' && parts.length === 5 && parts[2] === 'messages' && parts[4] === 'delete') {
      const message = await service.deleteMessage(channel.id, parts[3] ?? '', identity)
      options.turns?.stop({ messageId: message.id })
      if (options.capturesDir !== undefined) await dropCaptures(options.capturesDir, runsOf(message))
      if (options.tracesDir !== undefined) await dropTraces(options.tracesDir, channel.id, (message.turns ?? []).map(turn => turn.id))
      // A deleted message may carry a help still running: served like any other.
      return respond(200, { message: served(message) })
    }

    // A direct has no title, context, coordination nor settings (contract B5, §1).
    if (channel.kind === 'direct' && request.method === 'POST' && parts.length === 3
      && ['context', 'coordination', 'members', 'agents', 'connectors'].includes(parts[2] ?? '')) {
      return respond(403, { error: 'a direct has no settings: open another to widen it', code: 'not-allowed' })
    }

    if (request.method === 'POST' && parts.length === 3 && parts[2] === 'leave') {
      // Directs alone; the direct goes from the reader's channels, a system message says so.
      if (channel.kind !== 'direct') return respond(403, { error: 'only a direct is left', code: 'not-allowed' })
      const stopped = await service.leaveDirect(channel.id, identity)
      for (const messageId of stopped) options.turns?.stop({ messageId })
      return { status: 204, body: undefined }
    }

    if (request.method === 'POST' && parts.length === 3 && parts[2] === 'context') {
      // What the channel's agents are told about it reaches every turn: owners
      // and admins only, as for its connectors and its coordination.
      const denied = await authorise(identity, 'rights.write')
      if (denied !== undefined) return denied
      const version = input.version
      if (typeof input.text !== 'string' || typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
        return respond(400, { error: 'a context needs text (a string, empty to erase) and version (the version read, 0 for none)', code: 'missing-fields' })
      }
      return respond(200, { channel: await service.setChannelContext(channel.id, input.text, version, identity) })
    }

    if (request.method === 'POST' && parts.length === 3 && parts[2] === 'coordination') {
      // How the channel's turns are coordinated decides what runs and what it costs:
      // owners and admins only.
      const denied = await authorise(identity, 'rights.write')
      if (denied !== undefined) return denied
      if (input.mode === 'solo') return respond(200, { channel: await service.setCoordination(channel.id, undefined, identity) })
      if (input.mode === 'council') {
        if (!Array.isArray(input.members)) {
          return respond(400, { error: 'a council needs members (2 to 4 agent ids), decision (vote or synthesis) and, for a synthesis, a synthesizer', code: 'missing-fields' })
        }
        const decision = input.decision === undefined ? 'vote' : input.decision
        const updated = await service.setCoordination(channel.id, {
          mode: 'council',
          memberIds: strings(input.members),
          decision: decision as 'vote' | 'synthesis',
          ...(typeof input.synthesizer === 'string' ? { synthesizerId: input.synthesizer } : {}),
          maxEurPerTurn: typeof input.maxEurPerTurn === 'number' ? input.maxEurPerTurn : DEFAULT_EUR_PER_COUNCIL_TURN,
        }, identity)
        return respond(200, { channel: updated })
      }
      if (input.mode === 'parallel-synthesis') {
        if (!Array.isArray(input.workers) || typeof input.synthesizer !== 'string') {
          return respond(400, { error: 'parallel-synthesis needs workers (2 to 4 agent ids) and a synthesizer (an agent id)', code: 'missing-fields' })
        }
        const updated = await service.setCoordination(channel.id, {
          mode: 'parallel-synthesis',
          workerIds: strings(input.workers),
          synthesizerId: input.synthesizer,
          maxEurPerTurn: typeof input.maxEurPerTurn === 'number' ? input.maxEurPerTurn : DEFAULT_EUR_PER_PARALLEL_TURN,
        }, identity)
        return respond(200, { channel: updated })
      }
      if (input.mode !== 'author-verifier' || typeof input.author !== 'string' || typeof input.verifier !== 'string') {
        return respond(400, {
          error: 'mode is solo, author-verifier (author, verifier) or parallel-synthesis (workers, synthesizer)',
          code: input.mode === 'author-verifier' ? 'missing-fields' : 'unknown-mode',
        })
      }
      const updated = await service.setCoordination(channel.id, { mode: 'author-verifier', authorId: input.author, verifierId: input.verifier }, identity)
      return respond(200, { channel: updated })
    }

    if (request.method === 'POST' && parts.length === 3 && ['members', 'agents', 'connectors'].includes(parts[2] ?? '')) {
      // A channel's connectors give its agents access to data (Qonto, Dolibarr,
      // Office 365): owners and admins only (rights.write), not every operator
      // (decision taken in autonomy on 21/11, to be confirmed by Stephane).
      const denied = await authorise(identity, parts[2] === 'connectors' ? 'rights.write' : 'workflows.write')
      if (denied !== undefined) return denied
      if (parts[2] === 'connectors') {
        // `{ add, remove }` (preferred: applied on the server's current list, in one
        // write, so two pages never undo each other) or `{ connectors }` (the whole
        // list). Only what is ADDED must be mounted: a connector already on the
        // channel and since unmounted never blocks a change.
        if (Array.isArray(input.add) || Array.isArray(input.remove)) {
          const add = strings(input.add)
          const missing = await unmounted(add.filter(server => !(channel.connectors ?? []).includes(server)))
          if (missing !== undefined) return missing
          const updated = await service.updateChannel(channel.id, { addConnectors: add, removeConnectors: strings(input.remove) }, identity)
          return respond(200, { channel: updated })
        }
        const connectors = strings(input.connectors)
        const missing = await unmounted(connectors.filter(server => !(channel.connectors ?? []).includes(server)))
        if (missing !== undefined) return missing
        return respond(200, { channel: await service.updateChannel(channel.id, { connectors }, identity) })
      }
      const add = strings(input.add)
      const remove = strings(input.remove)
      const updated = parts[2] === 'members'
        ? await service.updateChannel(channel.id, { addMembers: add, removeMembers: remove }, identity)
        : await service.updateChannel(channel.id, { addAgents: add, removeAgents: remove }, identity)
      // An agent that leaves stops answering here, a turn already running included.
      if (parts[2] === 'agents') for (const agentId of remove) options.turns?.stop({ channelId: channel.id, agentId })
      return respond(200, { channel: updated })
    }
    return undefined
  }

  /**
   * Every answer, as its reader may get it: a turn's or a mission's engine session
   * (`sessionId`) opens its raw trace in the DSH shell, so it is served only to who
   * has that shell (the gateway's x-mndt-shell, the tenant's owner; solo: the person
   * at the workstation). Anyone else gets every field but that one.
   */
  return async function answerForReader(request: MndtApiRequest): Promise<MndtApiResponse> {
    const answer = await handle(request)
    const shell = !teamInstance || request.headers?.['x-mndt-shell'] === '1'
    return shell || answer.file !== undefined ? answer : { ...answer, body: withoutSessions(answer.body) }
  }

  async function handle(request: MndtApiRequest): Promise<MndtApiResponse> {
    const path = request.path.replace(/\/+$/, '') || '/'

    if (request.method === 'GET' && path === '/health') return respond(200, { ok: true })

    // The standalone team page (ui-mndt lib/team): static files, no data, no identity
    // needed (the sign-on proxy already admitted the person; the page reads /me).
    // GET and HEAD alike: the gateway relays both for the page (HTTP leaves the body out of a HEAD answer).
    if ((request.method === 'GET' || request.method === 'HEAD') && (path === '/team' || path.startsWith('/team/'))) return await teamFile(path)

    const identity = identityOf(request, options.identity)
    if (identity === undefined) return respond(401, { error: 'a bearer token or an authenticated proxy is required' })

    // On a team instance a person the role table does not name is served nothing
    // but who they are (/me, /org: the page says so): proven by the sign-on, not
    // part of the team. A role taken off grants.json applies on the next request.
    if (teamInstance && path !== '/me' && path !== '/org') {
      const table = await rightsOf(request)
      if (!table.ok) return unreadableGrants(table.reason)
      if (roleOf(table.grants, identity) === undefined) return respond(403, { error: 'no role on this team: ask its owner', code: 'no-role' })
    }
    // A Lecteur reads (members/rights.ts), on a team as with tokens: every write is refused here,
    // before its route reads or keeps anything, but what withdraws (VIEWER_WITHDRAWS); a card is
    // only rejected. Read on the request's table (a table that cannot be read: the routes say so).
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const table = await rightsOf(request)
      if (table.ok && roleOf(table.grants, identity) === 'viewer') {
        const withdraws = VIEWER_WITHDRAWS.some(route => route.method === request.method && route.pattern.test(path))
          && (!/^\/approvals\//.test(path) || parseBody(request.body).decision === 'rejected')
        if (!withdraws) return respond(403, { error: 'ton rôle permet de lire ici, pas d’écrire', code: 'read-only' })
      }
    }

    try {
      if (request.method === 'GET' && path === '/me') {
        // Who the person is for the screen: their e-mail, their role and the name the role file gives them.
        const table = await grants.grants()
        const role = table.ok ? roleOf(table.grants, identity) : undefined
        const name = (await grants.names?.())?.[identity]
        // `shell`: whether this person gets the DSH shell. On a team instance only
        // the gateway knows (its OWNER) and says so, on its secret, in x-mndt-shell;
        // a second owner of the role file does not get it. Solo: the person at the
        // workstation has it.
        const shell = !teamInstance || request.headers?.['x-mndt-shell'] === '1'
        // The rows of the role file set aside (#75): told to whoever may change the
        // roles (owners and admins, rights.write), and to the tenant's owner as the
        // gateway knows it (x-mndt-shell), even when their own row is the one set aside.
        // A role file that cannot be read refuses everyone (503): its reason is told
        // to the tenant's owner as the gateway knows it, who can fix it (#75 review).
        const grantsError = !table.ok && teamInstance && shell ? unreadableGrantsSentence(table.reason) : undefined
        const skipped = table.ok && table.skipped !== undefined && table.skipped.length > 0
          && (can(table.grants, identity, 'rights.write').allowed || (teamInstance && shell))
          ? table.skipped
          : undefined
        return respond(200, {
          you: identity, ...(name === undefined ? {} : { name }), ...(role === undefined ? {} : { role }), shell,
          ...(skipped === undefined ? {} : { grantsSkipped: skipped }),
          ...(grantsError === undefined ? {} : { grantsError }),
        })
      }

      if (request.method === 'GET' && path === '/org') {
        const org = options.org
        if (org === undefined) return respond(200, { name: '', slug: '' })
        return respond(200, { name: org.name, slug: org.slug, ...(org.env === undefined || org.env === '' ? {} : { env: org.env }) })
      }

      // ---- the agents' roles (contract B6): a catalogue per tenant, proposed by card. Until the
      // propose_role card and the core's application of a role (§3, §5) land, the catalogue is
      // served empty and no template is offered: a role shown but not applied would mislead.
      if (request.method === 'GET' && path === '/roles') return respond(200, { roles: [] })
      if (request.method === 'GET' && path === '/roles/templates') return respond(200, { templates: [] })
      if (request.method === 'POST' && /^\/roles\/templates\/[^/]+\/propose$/.test(path)) {
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return respond(403, { error: 'proposing a role is for those who administer rights', code: 'not-allowed' })
        return respond(404, { error: 'no such role template', code: 'not-in-catalog' })
      }

      // ---- messages directs (contract B5): the limit is also the screen's probe.
      if (request.method === 'GET' && path === '/directs/limits') return respond(200, { maxMembers: MAX_DIRECT_MEMBERS })
      if (request.method === 'POST' && path === '/directs') {
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        // Anyone of the team opens a direct; a person the role table does not name cannot.
        if (roleOf(table.grants, identity) === undefined) return respond(403, { error: 'no role on this team', code: 'not-allowed' })
        // A Lecteur reads the directs they have, and opens none (members/rights.ts).
        const opener = await actorOf(identity)
        if (!openings(opener).openDirect) return readOnly(opener)
        const raw = parseBody(request.body)
        if (!Array.isArray(raw.members) || raw.members.some((member: unknown) => typeof member !== 'string')) {
          return respond(400, { error: 'members is a list of e-mail addresses', code: 'invalid-members' })
        }
        try {
          const opened = await service.openDirect(raw.members as string[], identity,
            email => roleOf(table.grants, email.trim().toLowerCase()) !== undefined)
          return respond(opened.created ? 201 : 200, { channel: opened.channel })
        } catch (error) {
          if (error instanceof DirectRefusal) return respond(error.code === 'not-allowed' ? 403 : 400, { error: `direct refused: ${error.code}`, code: error.code })
          throw error
        }
      }

      if (request.method === 'GET' && path === '/people') {
        // The team as the role file lists it, for the screen to show names: only to someone of the team.
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        if (roleOf(table.grants, identity) === undefined) return respond(403, { error: `${identity} holds no role in this team` })
        const names = (await grants.names?.()) ?? {}
        const subjects = [...new Set(table.grants.map(grant => grant.subject))]
        return respond(200, {
          people: subjects.map(email => ({
            email,
            role: roleOf(table.grants, email),
            ...(names[email] === undefined ? {} : { name: names[email] }),
          })),
        })
      }

      if (request.method === 'GET' && path === '/search') {
        const snapshot = await service.snapshot()
        const table = await grants.grants()
        const canAdmin = table.ok && can(table.grants, identity, 'rights.write').allowed
        const reader = await readerOf(identity)
        const memory = options.memory
        const hits = searchState(memory === undefined ? snapshot : { ...snapshot, memories: [] }, identity, canAdmin, request.query?.q ?? '',
          approval => canReadApproval(reader, approval), item => canReadMission(reader, item),
          approval => cardOrigin(reader, approval, snapshot))
        const q = (request.query?.q ?? '').trim()
        if (memory === undefined || q === '') return respond(200, { hits })
        // The notes, from the base: those its rules let this person read. Unavailable: the rest, and said.
        const base = memory.ready()
        if (base === undefined) return respond(200, { hits, memoryUnavailable: true })
        try {
          const notes = await base.notes(await memoryReaderOf(memory, identity), { q, limit: 20 })
          const noteHits = notes.map(note => ({ id: note.id, kind: 'memory', label: note.text.slice(0, 90), at: note.createdAt, detail: note.scope.kind }))
          return respond(200, { hits: [...hits, ...noteHits].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, 40) })
        } catch (error) {
          memoryRefusal(error, 'the search')
          return respond(200, { hits, memoryUnavailable: true })
        }
      }

      if (request.method === 'GET' && path === '/metrics') {
        const snapshot = await service.snapshot()
        const now = Date.now()
        // On a team instance the counts are of what the reader may read: a count of
        // the owner's private missions or of cards they cannot see says too much.
        const reader = teamInstance ? await readerOf(identity) : undefined
        const missions = reader === undefined ? snapshot.missions : snapshot.missions.filter(mission => canReadMission(reader, mission))
        const briefs = reader === undefined ? snapshot.briefs : snapshot.briefs.filter(brief => canReadMission(reader, brief))
        const count = (status: MissionStatus): number => missions.filter(mission => mission.status === status).length
        const pending = snapshot.approvals.filter(approval => approval.state === 'pending' && (reader === undefined || canReadApproval(reader, approval)))
        const ages = pending
          .map(approval => (now - Date.parse(approval.requestedAt)) / 3_600_000)
          .filter(hours => Number.isFinite(hours))
        let automationsEnabled = 0
        if (options.automationsPath !== undefined && (reader === undefined || reader.missionRole === 'owner')) {
          const items = await readAutomations(options.automationsPath).catch(() => [])
          automationsEnabled = items.filter(item => item.enabled).length
        }
        const todayDate = today()
        // The mandates and the last event the reader may read, as /mandates and
        // /events filter them: a count or a timestamp of what they cannot see tells
        // the activity of private channels and of the owner's missions (#75 review).
        let mandatesSeen = snapshot.mandates
        if (reader !== undefined) {
          const table = await grants.grants()
          const canAdmin = table.ok && can(table.grants, identity, 'rights.write').allowed
          mandatesSeen = mandatesSeen.filter(mandate => canReadMandate(identity, canAdmin, mandate))
        }
        const activeMandates = mandatesSeen.filter(mandate => mandateState(mandate, todayDate) === 'active').length
        const lastEvent = reader === undefined
          ? snapshot.events.at(-1)
          : servedLast(reader, snapshot)
        return respond(200, {
          up: 1,
          uptimeSeconds: Math.round(process.uptime()),
          missions: { queued: count('queued'), running: count('running'), done: count('done'), failed: count('failed') },
          briefs: briefs.length,
          approvalsPending: pending.length,
          oldestApprovalHours: ages.length === 0 ? 0 : Math.round(Math.max(...ages)),
          activeMandates,
          automationsEnabled,
          lastEventAt: lastEvent?.at ?? null,
        })
      }
      if (request.method === 'GET' && path === '/state') {
        const snapshot = await service.snapshot()
        const table = await grants.grants()
        const decision = table.ok
          ? can(table.grants, identity, 'workflows.write')
          : { allowed: false, reason: unreadableGrantsSentence(table.reason) }
        const role = table.ok ? roleOf(table.grants, identity) : undefined
        const canAdmin = table.ok ? can(table.grants, identity, 'rights.write').allowed : false
        const canShare = table.ok ? can(table.grants, identity, 'sharing.write').allowed : false
        const reader = await readerOf(identity)
        // The notes: state.json's without a base; with one, the base's, or none and said (never an empty memory).
        let notes: PageState['memories'] | undefined = snapshot.memories.filter(note => note.scope === 'team' || note.createdBy === identity).slice(0, 20)
        const pageBase = options.memory?.ready()
        if (options.memory !== undefined) {
          try {
            notes = pageBase === undefined
              ? undefined
              : legacy(await pageBase.notes(await memoryReaderOf(options.memory, identity), { limit: 20 }))
          } catch (error) {
            memoryRefusal(error, 'the page')
            notes = undefined
          }
        }
        const page: PageState = {
          you: identity,
          canWrite: decision.allowed,
          ...(role === undefined ? {} : { role }),
          canAdmin,
          rolesFrom: options.authority !== undefined ? 'authority' : (options.rolesFrom ?? 'file'),
          canShare,
          missions: snapshot.missions.filter(mission => canReadMission(reader, mission)).slice(0, 30),
          briefs: snapshot.briefs.filter(brief => canReadMission(reader, brief)).slice(0, 30),
          approvals: snapshot.approvals.filter(approval => approval.state === 'pending' && canReadApproval(reader, approval))
            .map(approval => servedCard(reader, approval, snapshot)),
          memories: notes ?? [],
          ...(notes === undefined ? { memoryUnavailable: true as const } : {}),
          events: snapshot.events.filter(event => canReadEvent(reader, event, snapshot)).slice(-40)
            .map(event => servedEvent(reader, event, snapshot)),
          mandates: snapshot.mandates
            .filter(mandate => canReadMandate(identity, canAdmin, mandate))
            .map(mandate => ({ ...mandate, state: mandateState(mandate, new Date().toISOString().slice(0, 10)) })),
        }
        return respond(200, { page })
      }

      if (request.method === 'GET' && path === '/mandates') {
        const table = await grants.grants()
        const canAdmin = table.ok ? can(table.grants, identity, 'rights.write').allowed : false
        const mandates = (await service.mandates())
          .filter(mandate => canReadMandate(identity, canAdmin, mandate))
          .map(mandate => ({ ...mandate, state: mandateState(mandate, today()) }))
        return respond(200, { mandates })
      }

      if (request.method === 'POST' && path === '/mandates') {
        // Proposing a delegation is a governance act, not a daily action.
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        const input = parseBody(request.body)
        const canAdmin = can(table.grants, identity, 'rights.write').allowed
        const delegant = typeof input.delegant === 'string' && canAdmin ? input.delegant.trim().toLowerCase() : identity
        const delegataire = typeof input.delegataire === 'string' ? input.delegataire.trim().toLowerCase() : ''
        if (!can(table.grants, delegant, 'workflows.write').allowed) {
          return respond(403, { error: `${delegant} cannot delegate: they do not hold workflows.write` })
        }
        if (!can(table.grants, delegataire, 'workflows.write').allowed) {
          return respond(400, { error: `${delegataire || 'that person'} cannot receive a mandate: they do not hold workflows.write` })
        }
        const purpose = typeof input.purpose === 'string' && input.purpose.trim() !== '' ? input.purpose : 'preparation de dossiers'
        const connectors = Array.isArray(input.connectors)
          ? input.connectors.filter((value): value is string => typeof value === 'string')
          : ['office365', 'attio']
        const kinds = Array.isArray(input.missionKinds)
          ? input.missionKinds.filter(value => isMissionKind(value))
          : (['briefing', 'custom'] as const)
        const dailyCap = typeof input.dailyCap === 'number' ? input.dailyCap : 3
        const expiresOn = typeof input.expiresOn === 'string' ? input.expiresOn : daysAhead(30)
        try {
          const mandate = await service.createMandate({
            delegant, delegataire, purpose, connectors, missionKinds: kinds, dailyCap, expiresOn,
          })
          return respond(201, mandate)
        } catch (error) {
          return respond(400, { error: failure(error, 'the mandate could not be created', 'a mandate failed') })
        }
      }

      if (request.method === 'POST' && path.startsWith('/mandates/') && path.endsWith('/sign')) {
        const id = path.slice('/mandates/'.length, -'/sign'.length)
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        try {
          const mandate = await service.signMandate(id, identity, roleOf(table.grants, identity))
          return respond(200, mandate)
        } catch (error) {
          return respond(403, { error: failure(error, 'the mandate could not be signed', 'a mandate signature failed') })
        }
      }

      if (request.method === 'POST' && path.startsWith('/mandates/') && path.endsWith('/retire')) {
        const id = path.slice('/mandates/'.length, -'/retire'.length)
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        try {
          const mandate = await service.retireMandate(id, identity, roleOf(table.grants, identity))
          return respond(200, mandate)
        } catch (error) {
          return respond(403, { error: failure(error, 'the mandate could not be retired', 'a mandate retirement failed') })
        }
      }

      if (request.method === 'GET' && path === '/journal') {
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const all = await service.events(500)
        // On a team instance the journal shows only lines whose subject the reader may read.
        const reader = teamInstance ? await readerOf(identity) : undefined
        const snapshot = reader === undefined ? undefined : await service.snapshot()
        const events = reader === undefined || snapshot === undefined
          ? all
          : all.filter(event => canReadEvent(reader, event, snapshot)).map(event => servedEvent(reader, event, snapshot))
        if (request.query?.format === 'csv') return respond(200, { format: 'csv', filename: 'journal.csv', text: journalCsv(events) })
        return respond(200, { format: 'json', entries: events })
      }

      if (request.method === 'GET' && path === '/missions') {
        const status = request.query?.status
        const missions = await service.listMissions(status === undefined ? {} : { status: status as MissionStatus })
        const reader = await readerOf(identity)
        return respond(200, { missions: missions.filter(mission => canReadMission(reader, mission)) })
      }

      if (request.method === 'POST' && path === '/missions') {
        const closed = await missionsClosed(identity)
        if (closed !== undefined) return closed
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const input = parseBody(request.body)
        const kind = input.kind
        if (!isMissionKind(kind)) return respond(400, { error: `unknown mission kind: ${String(kind)}` })
        const prompt = typeof input.prompt === 'string' ? input.prompt : ''
        const mandateId = typeof input.mandateId === 'string' && input.mandateId !== '' ? input.mandateId : undefined
        if (mandateId !== undefined) {
          const mandate = await service.mandate(mandateId)
          if (mandate === undefined) return respond(404, { error: `no mandate ${mandateId}` })
          const usedToday = await service.missionsToday(mandateId, mandate.delegataire)
          const refusal = missionRefusal(mandate, { identity, kind, usedToday }, today())
          if (refusal !== undefined) {
            await service.recordRefusal(identity, kind, refusal, mandateId)
            return respond(403, { error: refusal })
          }
        }
        // Hybrid model: a mission a person starts is personal until they share
        // it. Automated missions are created by the service with 'team'.
        const visibility: Visibility = input.visibility === 'team' ? 'team' : 'private'
        const mission = await service.createMission({
          kind, prompt, createdBy: identity, visibility, ...(mandateId === undefined ? {} : { mandateId }),
        })
        return await launch(mission)
      }

      if (request.method === 'POST' && path.startsWith('/missions/') && path.endsWith('/cancel')) {
        const id = path.slice('/missions/'.length, -'/cancel'.length)
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const target = await service.getMission(id)
        if (target === undefined || !canReadMission(await readerOf(identity), target)) return respond(404, { error: `no mission ${id}` })
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        try {
          const mission = await service.cancelMission(id, identity, can(table.grants, identity, 'rights.write').allowed)
          return respond(200, mission)
        } catch (error) {
          return respond(409, { error: failure(error, 'the mission could not be cancelled', 'a mission cancellation failed') })
        }
      }

      if (request.method === 'POST' && path.startsWith('/missions/') && path.endsWith('/retry')) {
        const id = path.slice('/missions/'.length, -'/retry'.length)
        const closed = await missionsClosed(identity)
        if (closed !== undefined) return closed
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const original = await service.getMission(id)
        if (original === undefined || !canReadMission(await readerOf(identity), original)) return respond(404, { error: `no mission ${id}` })
        if (original.status !== 'failed') {
          return respond(409, { error: `mission ${id} is ${original.status}; only a failed mission can be retried` })
        }
        const mandateId = original.mandateId
        if (mandateId !== undefined) {
          const mandate = await service.mandate(mandateId)
          if (mandate === undefined) return respond(404, { error: `no mandate ${mandateId}` })
          const usedToday = await service.missionsToday(mandateId, mandate.delegataire)
          const refusal = missionRefusal(mandate, { identity, kind: original.kind, usedToday }, today())
          if (refusal !== undefined) {
            await service.recordRefusal(identity, original.kind, refusal, mandateId)
            return respond(403, { error: refusal })
          }
        }
        const mission = await service.createMission({
          kind: original.kind,
          prompt: original.prompt,
          createdBy: identity,
          visibility: original.visibility,
          ...(mandateId === undefined ? {} : { mandateId }),
        })
        return await launch(mission)
      }
      if (request.method === 'GET' && path.startsWith('/missions/')) {
        const id = path.slice('/missions/'.length)
        const mission = await service.getMission(id)
        if (mission === undefined) return respond(404, { error: `no mission ${id}` })
        // Unreadable reads as absent, never as « private to someone ».
        if (!canReadMission(await readerOf(identity), mission)) return respond(404, { error: `no mission ${id}` })
        const brief = mission.briefId === undefined ? undefined : await service.getBrief(mission.briefId)
        return respond(200, { mission, brief })
      }

      if (request.method === 'GET' && path === '/briefs') {
        const briefs = await service.listBriefs()
        const reader = await readerOf(identity)
        return respond(200, { briefs: briefs.filter(brief => canReadMission(reader, brief)) })
      }

      if (request.method === 'GET' && path.startsWith('/briefs/')) {
        const id = path.slice('/briefs/'.length)
        const brief = await service.getBrief(id)
        if (brief === undefined) return respond(404, { error: `no brief ${id}` })
        if (!canReadMission(await readerOf(identity), brief)) return respond(404, { error: `no brief ${id}` })
        return respond(200, { brief })
      }

      if (request.method === 'POST' && /^\/briefs\/[^/]+\/approve$/.test(path)) {
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const id = path.split('/')[2] ?? ''
        const stored = await service.getBrief(id)
        if (stored === undefined || !canReadMission(await readerOf(identity), stored)) return respond(404, { error: `no brief ${id}` })
        const brief = await service.approveBrief(id, identity)
        return respond(200, { brief })
      }

      // Scheduled tasks: read where they publish, by the one who asked them, and by
      // a decider when their destination has none (as their card, #153).
      if (request.method === 'GET' && path === '/schedules') {
        const reader = await readerOf(identity)
        const who = await actorOf(identity)
        const snapshot = await service.snapshot()
        const channelId = request.query?.channelId
        const agentId = request.query?.agentId
        const schedules = (await service.listSchedules())
          .filter(schedule => canReadSchedule(reader, schedule, snapshot))
          .filter(schedule => channelId === undefined || scheduleChannel(schedule, snapshot) === channelId)
          .filter(schedule => agentId === undefined || schedule.agentId === agentId)
          .map(schedule => servedSchedule(schedule, snapshot, who))
        // The space's zone beside the list, even empty: the same for everyone, nothing of a task (B's screen).
        return respond(200, { schedules, timeZone: zone })
      }
      const scheduleRoute = /^\/schedules\/([^/]+)(?:\/(pause|resume|run))?$/.exec(path)
      if (scheduleRoute !== null && ((request.method === 'POST' && scheduleRoute[2] !== undefined) || (request.method === 'DELETE' && scheduleRoute[2] === undefined))) {
        const id = scheduleRoute[1] ?? ''
        const reader = await readerOf(identity)
        const snapshot = await service.snapshot()
        const schedule = (snapshot.schedules ?? []).find(candidate => candidate.id === id && candidate.deletedAt === undefined)
        if (schedule === undefined || !canReadSchedule(reader, schedule, snapshot)) return respond(404, { error: `no task ${id}` })
        // One rule for the route and the screen (members/rights.ts taskGestures).
        const who = await actorOf(identity)
        const authority = taskAuthority(schedule, who, snapshot)
        // Set going (run, resume): nothing new starts while the roles cannot be read; withdrawing stays.
        const setting = scheduleRoute[2] === 'run' || scheduleRoute[2] === 'resume'
        if (setting && who.team && who.standing.kind === 'unsure') return rolesUnreadable()
        if (scheduleRoute[2] === 'run') {
          if (options.tasks === undefined) return respond(503, { error: 'this deployment runs no task', code: 'no-tasks' })
          // A decider; or its requester for a task of their own lane (team); solo as before.
          if (!authority.sets) {
            return respond(403, { error: 'only an owner or an admin, or the one who asked a task of their own lane, runs it', code: 'not-allowed' })
          }
          const launched = await options.tasks.launch(id, identity)
          if ('runId' in launched) return respond(202, { runId: launched.runId })
          if (launched.refused === 'gone') return respond(404, { error: `no task ${id}` })
          return respond(409, { error: LAUNCH_REFUSED[launched.refused], code: launched.refused })
        }
        const change = scheduleRoute[2] === 'pause' ? 'pause' : scheduleRoute[2] === 'resume' ? 'resume' : 'delete'
        // The requester (a Lecteur too: it withdraws) or a decider pauses and deletes; a decider
        // resumes (it spends again), or the requester of a task of their own lane.
        const allowed = change === 'resume' ? authority.sets : authority.withdraws
        if (!allowed) {
          return respond(403, { error: change === 'resume' ? 'only an owner or an admin resumes a task' : 'only the one who asked a task, or an owner or an admin, does this', code: 'not-allowed' })
        }
        const changed = await service.changeSchedule(id, change, identity).catch((error: unknown) => {
          if (error instanceof ScheduleRefusal && error.code === 'briefing-is-kept') return error
          throw error
        })
        if (changed instanceof ScheduleRefusal) return respond(409, { error: changed.message, code: changed.code })
        return change === 'delete'
          ? respond(200, { deleted: changed.id })
          : respond(200, { schedule: servedSchedule(changed, await service.snapshot(), who) })
      }

      if (request.method === 'GET' && path === '/approvals') {
        const state = (request.query?.state ?? 'pending') as ApprovalState | 'all'
        await replayWritingCards()
        // A card is read where it was asked (visibility.ts). `canDecide` says, for
        // the reader, whether the card is theirs to decide; `mine=1` keeps exactly
        // those, pending: the « À traiter » queue.
        const reader = await readerOf(identity)
        const snapshot = await service.snapshot()
        const who = await actorOf(identity)
        // Each requester read once for the list, as the decision reads them (members/rights.ts).
        const requesters = new Map<string, Promise<Standing>>()
        const requesterOf = (subject: string): Promise<Standing> => {
          const key = subject.trim().toLowerCase()
          const known = requesters.get(key) ?? standingOf(key)
          requesters.set(key, known)
          return known
        }
        const readable = (await service.listApprovals(state)).filter(approval => canReadApproval(reader, approval))
        const memory = options.memory?.ready()
        const table = await grants.grants()
        const visible = await Promise.all(readable.map(async (approval) => {
          // The decision route's own rule (members/rights.ts), the memory base's included: never
          // yes when the route says no.
          let decision: CardDecision = cardDecision(approval, who, await requesterOf(approval.requestedBy), snapshot)
          let base: { canApprove: boolean; refusedBecause?: string } | undefined
          if ((approval.kind === 'propose_memory' || approval.kind === 'propose_memory_scope') && approval.state === 'pending') {
            base = memory === undefined || options.memory === undefined
              ? { canApprove: false, refusedBecause: 'memory-unavailable' }
              : await memoryCardRight(memory, await memoryReaderOf(options.memory, identity),
                table.ok ? roleOf(table.grants, identity) : undefined, approval)
                .catch(() => ({ canApprove: false, refusedBecause: 'memory-unavailable' as const }))
            decision = memoryCardDecision(decision, approval, who, base)
          }
          return servedCard(reader, {
            ...approval,
            // A connection card is never approved by a decision: canDecide says « Pas maintenant » is theirs.
            canDecide: approval.kind === 'propose_connection' ? decision.reject : decision.approve,
            canReject: decision.reject,
            requesterLeft: decision.requesterLeft,
            ...(decision.decidableBy === undefined ? {} : { decidableBy: decision.decidableBy }),
            ...(base === undefined
              ? {}
              : { canApprove: decision.approve, ...(base.refusedBecause === undefined ? {} : { refusedBecause: base.refusedBecause }) }),
            ...cardRuns(approval, snapshot),
          }, snapshot)
        }))
        const withMemory = visible
        const approvals = request.query?.mine === '1' ? withMemory.filter(approval => approval.canDecide) : withMemory
        return respond(200, { approvals })
      }

      if (request.method === 'POST' && path === '/help') {
        // ask_peers, during the asking agent's own turn: the running turn is the
        // one the approvals connector names (x-mndt-run), never what a body says.
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const run = request.headers?.['x-mndt-run']
        if (await runEnded(request.headers)) return respond(409, RUN_ENDED)
        const turn = options.turns?.current()
        if (turn === undefined || run === undefined || run !== turn.turnId) {
          return respond(400, { error: 'a help is asked during an agent turn', code: 'not-running' })
        }
        const input = parseBody(request.body)
        const said = (key: string): string => (typeof input[key] === 'string' ? (input[key] as string).trim() : '')
        const list = (key: string): string[] => (Array.isArray(input[key]) ? (input[key] as unknown[]).filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(item => item !== '') : [])
        const need = input.need
        try {
          const help = await service.askPeers(turn.messageId, turn.turnId, turn.agent.id, {
            task: said('task'), tried: said('tried'), blocker: said('blocker'), options: list('options'),
            need: need === 'fact' || need === 'opinion' || need === 'check' || need === 'choice' ? need : ('' as never),
          }, list('peers'), await options.turns?.unreachablePeers() ?? [])
          return respond(201, { help: { state: help.state, peers: help.peerIds.length, capEur: help.capEur } })
        } catch (error) {
          if (error instanceof HelpRefusal) return respond(error.code === 'not-running' ? 400 : 409, { error: failure(error, 'refused', 'a help failed'), code: error.code })
          throw error
        }
      }

      // The space's library of skills: read by every member, written by owners and admins.
      if (path === '/skills' || path.startsWith('/skills/')) {
        const skillStatus = (error: unknown): MndtApiResponse | undefined => {
          if (!(error instanceof SkillRefusal)) return undefined
          return respond(skillRefusalStatus(error.code), { error: failure(error, 'refused', 'a skill failed'), code: error.code })
        }
        if (request.method === 'GET' && path === '/skills') return respond(200, { skills: await service.listSkills() })
        if (request.method !== 'POST') return respond(404, { error: `no route ${request.method} ${path}` })
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const input = parseBody(request.body)
        const parts = path.split('/')
        try {
          if (path === '/skills') {
            if (typeof input.markdown !== 'string') return respond(400, { error: 'a skill is the text of a SKILL.md (markdown)', code: 'missing-fields' })
            return respond(201, await service.createSkill(input.markdown, identity))
          }
          if (parts.length === 4 && parts[3] === 'delete') return respond(200, await service.deleteSkill(parts[2] ?? '', identity))
          if (parts.length === 3) {
            const version = input.version
            if (typeof input.markdown !== 'string' || typeof version !== 'number' || !Number.isInteger(version)) {
              return respond(400, { error: 'a change needs markdown and version (the version read)', code: 'missing-fields' })
            }
            return respond(200, await service.updateSkill(parts[2] ?? '', input.markdown, version, identity))
          }
          return respond(404, { error: `no route ${request.method} ${path}` })
        } catch (error) {
          const refused = skillStatus(error)
          if (refused !== undefined) return refused
          throw error
        }
      }

      if (request.method === 'GET' && path === '/escalations') {
        // A person sees the open questions of the channels they are a member of; nothing else.
        return respond(200, { escalations: await service.openEscalations(identity) })
      }

      if (request.method === 'POST' && path === '/approvals') {
        const input = parseBody(request.body)
        // A connection card is its actor's own account: any member may be offered to connect theirs (checked below).
        if (input.kind !== 'propose_connection') {
          const denied = await authorise(identity, 'workflows.write')
          if (denied !== undefined) return denied
        }
        const kind = input.kind
        // The one list of actions (APPROVAL_ACTIONS): a new kind is known here and in DIRECT_CARDS at once.
        if (typeof kind !== 'string' || !needsApproval(kind)) {
          return respond(400, { error: `unknown approval kind: ${String(kind)}` })
        }
        // A propose_agent card carries the agent to create: the fields of POST /agents,
        // checked now as POST /agents checks them (the connectors must be mounted).
        const raw = typeof input.proposal === 'object' && input.proposal !== null ? input.proposal as Record<string, unknown> : undefined
        const field = (key: string): string | undefined => (typeof raw?.[key] === 'string' ? raw[key] as string : undefined)
        const proposal = kind !== 'propose_agent' || raw === undefined
          ? undefined
          : {
            handle: field('handle') ?? '',
            name: field('name') ?? '',
            provider: field('provider') ?? '',
            model: field('model') ?? '',
            ...(field('instructions') === undefined ? {} : { instructions: field('instructions') as string }),
            ...(raw.connectors === undefined ? {} : { connectors: Array.isArray(raw.connectors) ? raw.connectors.filter((server): server is string => typeof server === 'string') : [] }),
            ...(typeof raw.eurPerMonth === 'number' ? { eurPerMonth: raw.eurPerMonth } : {}),
          }
        if (proposal?.connectors !== undefined) {
          const missing = await unmounted(proposal.connectors)
          if (missing !== undefined) return missing
        }
        if (proposal !== undefined) {
          const offered = await unlistedModel(proposal.provider, proposal.model)
          if (offered !== undefined) return offered
        }
        // A card asked during an agent turn belongs to that turn's thread: the
        // approvals connector names the run it acts for (x-mndt-run).
        const run = request.headers?.['x-mndt-run']
        if (await runEnded(request.headers)) return respond(409, RUN_ENDED)
        const turn = options.turns?.current()
        const thread = turn !== undefined && run !== undefined && run === turn.turnId ? turn : undefined
        // A direct holds only the cards DIRECT_CARDS allows (C on #213): refused here, and again at approval.
        if (thread !== undefined && DIRECT_CARDS[kind] === 'refused' && (await service.channel(thread.channelId))?.kind === 'direct') {
          return respond(400, { error: 'cette carte ne se propose pas dans un message direct : propose-la dans un canal ou une lane', code: 'not-in-direct' })
        }
        // A propose_context card carries the new text and the version it was
        // written from; its channel is the running turn's, never what a request says.
        const rawContext = typeof input.contextProposal === 'object' && input.contextProposal !== null ? input.contextProposal as Record<string, unknown> : undefined
        const contextProposal = kind !== 'propose_context' || rawContext === undefined
          || typeof rawContext.text !== 'string' || typeof rawContext.baseVersion !== 'number'
          || !Number.isInteger(rawContext.baseVersion) || rawContext.baseVersion < 0
          ? undefined
          : { text: rawContext.text, baseVersion: rawContext.baseVersion }
        if (kind === 'propose_context' && contextProposal === undefined) {
          return respond(400, { error: 'a propose_context card needs contextProposal { text, baseVersion }', code: 'missing-fields' })
        }
        if (kind === 'propose_context' && thread === undefined) {
          return respond(400, { error: 'a propose_context card is asked from a channel turn' })
        }
        // A channel's context is decided by one of its members only: a decider
        // from outside must not write the content of a channel they do not read
        // (decision of 25/11). In a channel with no decider among its members,
        // such a card would never be decided: it is refused before it is born.
        if (kind === 'propose_context' && thread !== undefined) {
          const table = await grants.grants()
          const channel = ((await service.snapshot()).channels ?? []).find(candidate => candidate.id === thread.channelId)
          const decided = channel !== undefined && table.ok && channel.members.some(member => can(table.grants, member, 'rights.write').allowed)
          if (!decided) {
            return respond(409, {
              error: 'le contexte de ce canal se décide par un owner ou un admin membre du canal ; ajoutes-en un au canal',
              code: 'no-context-decider',
            })
          }
        }
        // A propose_schedule card: its agent is the turn's, its destination the
        // turn's channel (a lane: its person's), never what the request says.
        let scheduleProposal: ScheduleProposal | undefined
        if (kind === 'propose_schedule') {
          if (thread === undefined) return respond(400, { error: 'a propose_schedule card is asked from a channel turn' })
          const where = await service.channel(thread.channelId)
          const destination: ScheduleDestination = where?.kind === 'solo' && where.members[0] !== undefined
            ? { kind: 'lane', member: where.members[0] }
            : { kind: 'channel', channelId: thread.channelId }
          try {
            scheduleProposal = checkedScheduleProposal(input.schedule, thread.agent.id, destination)
          } catch (error) {
            if (error instanceof ScheduleRefusal) return respond(400, { error: failure(error, 'refused', 'a task proposal failed'), code: error.code })
            throw error
          }
        }
        // A memory card: from a channel turn, its scope the host's (the turn's asker, channel, agent, the company).
        let memoryProposal: MemoryProposal | undefined
        let memoryScopeProposal: MemoryScopeProposal | undefined
        if (kind === 'propose_memory' || kind === 'propose_memory_scope') {
          // From a direct: its people's notes and this direct's alone, never the company's nor an agent's (C on #213).
          const askedScope = typeof input.memory === 'object' && input.memory !== null ? (input.memory as Record<string, unknown>).scope : undefined
          if (thread !== undefined && typeof askedScope === 'string' && !DIRECT_MEMORY_SCOPES.has(askedScope)
            && (await service.channel(thread.channelId))?.kind === 'direct') {
            return respond(400, { error: 'depuis un message direct, une note reste personnelle ou de cette conversation', code: 'not-in-direct' })
          }
          if (options.memory === undefined) return respond(503, { error: 'cet espace n’a pas de mémoire', code: 'no-memory' })
          if (thread === undefined) return respond(400, { error: `a ${kind} card is asked from a channel turn` })
          const asked = ((await service.messages(thread.channelId)).find(m => m.id === thread.messageId))?.author
          const asker = typeof asked === 'object' && asked !== null && 'email' in asked && typeof asked.email === 'string' ? asked.email.trim().toLowerCase() : undefined
          const turnScope = { asker, channelId: thread.channelId, agentId: thread.agent.id, company: options.memory.company }
          try {
            if (kind === 'propose_memory') memoryProposal = memoryProposalOf(input.memory, turnScope)
            else memoryScopeProposal = memoryScopeProposalOf(input.memory, turnScope)
          } catch (error) {
            if (error instanceof MemoryCardRefusal) return respond(400, { error: CARD_REFUSALS[error.code], code: 'memory-card-invalid', field: error.code })
            throw error
          }
          if (memoryScopeProposal !== undefined) {
            const invalid = (field: 'note-unreadable' | 'same-scope' | 'lane-target' | 'not-personal' | 'author-only') =>
              respond(400, { error: CARD_REFUSALS[field], code: 'memory-card-invalid', field })
            const here = await service.channel(thread.channelId)
            if (here === undefined) return respond(400, { error: `a ${kind} card is asked from a channel turn` })
            // A lane is no channel to share with: the scope « group » of a lane turn is the lane itself (recette, 22/12).
            if (memoryScopeProposal.scope.kind === 'group' && here.kind === 'solo') return invalid('lane-target')
            const available = memoryBase(options.memory)
            if ('refused' in available) return available.refused
            // The note as THIS turn's reader may read it (agent-reader.ts): a note it cannot read is refused, never carded.
            // Readable is the rule (not « served in this turn's block »: the block holds a few notes only).
            const table = await grants.grants()
            const domainsOf = await domainsOfMembers()
            const turnReader = agentReader(thread.agent, here, person => (table.ok ? roleOf(table.grants, person) : undefined), domainsOf)
            let read
            try {
              read = await available.base.note(turnReader, memoryScopeProposal.noteId)
            } catch (error) {
              return memoryRefusal(error, 'a scope card\'s note')
            }
            if (read === undefined) return invalid('note-unreadable')
            if (read.scope.kind !== 'person') return invalid('not-personal')
            // The one author check of a note-moving card (C on #213): its requester must be the note's
            // author, who alone decides it; never a card about someone else's note.
            if (read.createdBy !== (asker ?? '')) return invalid('author-only')
            if (read.scope.kind === memoryScopeProposal.scope.kind && read.scope.id === memoryScopeProposal.scope.id) return invalid('same-scope')
          }
        }
        // A connection card (contract of 04/12, §4): the turn's actor's own account, filed in their lane.
        let connectionProposal: ConnectionProposal | undefined
        let connectionLane: string | undefined
        let connectionAsker: string | undefined
        if (kind === 'propose_connection') {
          const connections = options.connections
          if (connections === undefined) return respond(404, { error: 'cet espace n’a pas de connexions personnelles', code: 'not-in-catalog' })
          if (thread === undefined) return respond(400, { error: 'a propose_connection card is asked from a channel turn' })
          const rawConnection = typeof input.connectionProposal === 'object' && input.connectionProposal !== null ? input.connectionProposal as Record<string, unknown> : {}
          const entry = typeof rawConnection.connector === 'string' ? connectionEntry(rawConnection.connector) : undefined
          if (entry === undefined) return connectionRefusal('not-in-catalog')
          const action = rawConnection.action
          if (action !== 'connect' && action !== 'disconnect') return respond(400, { error: 'action must be connect or disconnect', code: 'missing-fields' })
          const asked = ((await service.messages(thread.channelId)).find(m => m.id === thread.messageId))?.author
          connectionAsker = asked?.kind === 'human' ? asked.email.trim().toLowerCase() : undefined
          if (connectionAsker === undefined) return respond(400, { error: 'a propose_connection card is asked for the person of the turn', code: 'no-actor' })
          // Asked as the turn's actor (the approvals connector acts as them), never for someone else.
          if (connectionAsker !== identity.trim().toLowerCase()) return connectionRefusal('not-allowed')
          // The same check as the key's route: a person of the space, with a role.
          const table = await grants.grants()
          if (!table.ok) return unreadableGrants(table.reason)
          if (roleOf(table.grants, connectionAsker) === undefined) return connectionRefusal('not-allowed')
          // A Lecteur adds no connection: no card offers them one either.
          const asking = await actorOf(connectionAsker)
          if (action === 'connect' && !addsConnection(asking)) return readOnly(asking)
          // Nothing to propose: already connected (connect), or not connected (disconnect). Said to the agent.
          const state = stateOf((await connections.vault.connectionsOf(connectionAsker)).get(entry.connector), new Date())
          if (action === 'connect' && state === 'connected') return respond(409, { error: `${entry.label} est déjà connecté pour cette personne`, code: 'already-connected' })
          if (action === 'disconnect' && state === 'missing') return respond(409, { error: `${entry.label} n’est pas connecté pour cette personne`, code: 'not-connected' })
          const asker = connectionAsker
          const cards = (await service.listApprovals('all')).filter(card => card.kind === 'propose_connection' && card.requestedBy === asker
            && card.connectionProposal?.connector === entry.connector && card.connectionProposal.action === action)
          if (cards.some(card => card.state === 'pending')) return respond(409, { error: 'cette carte attend déjà sa personne', code: 'already-proposed' })
          // « Pas maintenant » holds 24 h: no identical card again before.
          const day = Date.now() - 24 * 3600_000
          if (cards.some(card => card.state === 'rejected' && Date.parse(card.decidedAt ?? '') > day)) {
            return respond(409, { error: 'cette personne a répondu « pas maintenant » il y a moins de 24 h', code: 'recently-declined' })
          }
          connectionProposal = { connector: entry.connector, action }
          connectionLane = (await service.laneOf(asker)).id
        }
        // A personal note's card: in its person's lane, never in a team channel where others would read its text.
        const personalLane = memoryProposal?.scope.kind === 'person' ? (await service.laneOf(memoryProposal.scope.id)).id : undefined
        // Filed in a lane from a channel's turn: where it was asked, from the running turn, for its person alone.
        const lane = connectionLane ?? personalLane
        const askedFrom = thread !== undefined && lane !== undefined && thread.channelId !== lane
          ? { channelId: thread.channelId, messageId: thread.messageId }
          : undefined
        // Where the card waits, said to the agent that asked it (14th D): a personal card asked
        // from a channel waits in its person's lane, and the agent tells them so.
        const filed = thread === undefined ? undefined : askedFrom !== undefined ? 'person-lane' : 'this-channel'
        const asked = service.requestApproval({
          kind,
          title: typeof input.title === 'string' && input.title.trim() !== ''
            ? input.title
            : proposal !== undefined ? `Créer l'agent ${proposal.name}` : kind === 'propose_context' ? 'Contexte du canal' : kind === 'propose_schedule' ? 'Tâche'
              : connectionProposal !== undefined ? `${connectionProposal.action === 'connect' ? 'Connecter' : 'Déconnecter'} ${connectionEntry(connectionProposal.connector)?.label ?? ''}`
                : memoryProposal !== undefined ? `Mémoire : ${memoryProposal.text.slice(0, 60)}` : memoryScopeProposal !== undefined ? 'Déplacer une note' : '',
          payload: typeof input.payload === 'object' && input.payload !== null ? input.payload : {},
          // A connection card is asked for the turn's actor: their account, theirs to settle.
          requestedBy: connectionAsker ?? identity,
          ...(typeof input.missionId === 'string' ? { missionId: input.missionId } : {}),
          // The turn's agent, from the running turn itself: never what a request says. A card for someone's
          // personal note goes to their lane alone, never in the channel's thread (C on #195).
          ...(thread === undefined ? {} : connectionLane !== undefined
            ? { channelId: connectionLane, requestedByAgent: thread.agent }
            : personalLane !== undefined
              ? { channelId: personalLane, requestedByAgent: thread.agent }
              : { channelId: thread.channelId, messageId: thread.messageId, requestedByAgent: thread.agent }),
          ...(proposal === undefined ? {} : { proposal }),
          ...(contextProposal === undefined ? {} : { contextProposal }),
          ...(scheduleProposal === undefined ? {} : { scheduleProposal }),
          ...(memoryProposal === undefined ? {} : { memoryProposal }),
          ...(memoryScopeProposal === undefined ? {} : { memoryScopeProposal }),
          ...(connectionProposal === undefined ? {} : { connectionProposal }),
          ...(askedFrom === undefined ? {} : { askedFrom }),
        })
        // A card refused as asked (an invalid proposal, no title) is the caller's mistake.
        try {
          return respond(201, { approval: withoutKept(await asked), ...(filed === undefined ? {} : { filed }) })
        } catch (error) {
          return respond(400, { error: failure(error, 'the card could not be asked', 'a card failed'), ...(error instanceof ContextRefusal ? { code: error.code } : {}) })
        }
      }

      if (request.method === 'POST' && /^\/approvals\/[^/]+\/decide$/.test(path)) {
        const id = path.split('/')[2] ?? ''
        // A card is decided where it is read: a channel's card by a member of that
        // channel who may decide, or by any decider when no member of its channel
        // may (visibility.ts). Unreadable reads as absent, never as forbidden.
        const card = (await service.snapshot()).approvals.find(candidate => candidate.id === id)
        // A card that moves a note is its author's alone (visibility.ts); left pending, a decider
        // (rights.write) may still reject it, never read the note it names (C on #213).
        const decides = async (): Promise<boolean> => {
          const table = await grants.grants()
          return table.ok && can(table.grants, identity, 'rights.write').allowed
        }
        const abandoned = card?.kind === 'propose_memory_scope' && parseBody(request.body).decision === 'rejected' && await decides()
        if (card === undefined || (!abandoned && !canReadApproval(await readerOf(identity), card))) return respond(404, { error: `no approval ${id}` })
        // A connection card (contract of 04/12, §4): never approved by a decision (it is when the host sees the
        // connection made or removed); « Pas maintenant » by its requester alone, with no reason needed.
        if (card.kind === 'propose_connection') {
          const input = parseBody(request.body)
          if (input.decision !== 'approved' && input.decision !== 'rejected') return respond(400, { error: 'decision must be approved or rejected' })
          // Never approved by a decision; rejected by its requester, or a decider once they left (decide-check.ts).
          if (input.decision === 'approved') return connectionRefusal('not-allowed')
          if (card.state !== 'pending') return respond(409, { error: 'cette carte est déjà décidée', code: 'decided' })
          if (await checkDecision(decisionDeps, card, identity, 'rejected') !== undefined) return connectionRefusal('not-allowed')
          try {
            const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason : undefined
            return respond(200, { approval: withoutKept(await service.decideApproval(id, identity, 'rejected', reason)) })
          } catch (error) {
            const decided = isRefusal(error) && /already/.test(error.message)
            if (decided) return respond(409, { error: 'cette carte est déjà décidée', code: 'decided' })
            throw error
          }
        }
        // The rights (members/rights.ts), the same rule as the card's canDecide: its requester read
        // again now, and the decider's role; the memory cards' base comes on top.
        const deciding = parseBody(request.body).decision
        const isMemoryCard = card.kind === 'propose_memory' || card.kind === 'propose_memory_scope'
        // An already decided card keeps its own answer (409 decided), below; a memory card is checked
        // whole in its branch, once its base is known to answer (decide-check.ts, the one check).
        if (!isMemoryCard && card.state === 'pending' && (deciding === 'approved' || deciding === 'rejected')) {
          const refused = await checkDecision(decisionDeps, card, identity, deciding, abandoned)
          if (refused !== undefined) return decisionRefused(refused)
        }
        // A memory card: decided by whoever the base lets write its note, in their own name (B's canApprove).
        if (card.kind === 'propose_memory' || card.kind === 'propose_memory_scope') {
          // Every refusal of a memory card's decision is said to the operator (the recipe of 11/12:
          // a first « Valider » without effect, and nothing in the log): its status, code and card, never a note's text.
          const memoryAnswer = await (async (): Promise<MndtApiResponse> => {
            const memory = options.memory
            if (memory === undefined) return respond(503, { error: 'cet espace n’a pas de mémoire', code: 'no-memory' })
            const available = memoryBase(memory)
            if ('refused' in available) return available.refused
            const input = parseBody(request.body)
            if (input.decision !== 'approved' && input.decision !== 'rejected') return respond(400, { error: 'decision must be approved or rejected' })
            if (card.state === 'writing') await finishMemoryCard(card)
            if (card.state !== 'pending') return respond(409, { error: 'cette carte est déjà décidée', code: 'decided' })
            const table = await grants.grants()
            if (input.decision === 'approved' && request.headers?.['x-mndt-shows-proposal'] !== '1') {
              return respond(409, { error: 'this card proposes a note: approve it from a screen that shows the whole proposal (x-mndt-shows-proposal)', code: 'shows-proposal-required' })
            }
            // The one check (decide-check.ts): the rights, then the base's rule, as the list serves it.
            const refused = await checkDecision(withMemory(available.base), card, identity, input.decision, abandoned)
            if (refused !== undefined) return decisionRefused(refused)
            const readable = (state: WorkbenchState, approval: Approval): boolean =>
              abandoned || canReadApproval(readerIn(state, table, identity), approval)
            // The card's transition first, inside the state's own write (a card no longer pending is refused):
            // two approvals at once make one decision, then one note (C on #195). Approved, it is first
            // `writing`: decided, its note to write; replayed until it is written or the card pending again.
            let decided: Approval
            try {
              const decision = input.decision === 'approved' ? 'writing' : 'rejected'
              decided = await service.decideApproval(id, identity, decision, typeof input.reason === 'string' ? input.reason : undefined, readable)
            } catch (error) {
              if (error instanceof UnreadableApproval) return respond(404, { error: `no approval ${id}` })
              if (isRefusal(error) && /already/.test((error as Error).message)) return respond(409, { error: 'cette carte est déjà décidée', code: 'decided' })
              throw error
            }
            // A decider rejecting someone's abandoned note-moving card learns its outcome alone, never
            // who asked it nor which note (C on the integration).
            if (input.decision === 'rejected' && abandoned) return respond(200, { approval: { id: decided.id, kind: decided.kind, state: decided.state } })
            if (input.decision === 'rejected') return respond(200, { approval: withoutKept(decided) })
            const ended = await finishMemoryCard(decided)
            return ended.refused ?? respond(200, { approval: ended.approval === undefined ? undefined : withoutKept(ended.approval) })
          })()
          if (memoryAnswer.status === 403 || memoryAnswer.status === 409 || memoryAnswer.status === 503) {
            const code = (memoryAnswer.body as { code?: unknown } | undefined)?.code
            warnInternal(`mndt memory: a memory card's decision refused ${memoryAnswer.status} (${typeof code === 'string' ? code : 'no code'}; card ${card.id})`)
          }
          return memoryAnswer
        }
        // Who may decide was checked above (members/rights.ts): a decider, or a lane's own Opérateur for its task.
        const read = await grants.grants()
        if (!read.ok) return unreadableGrants(read.reason)
        const input = parseBody(request.body)
        const decision = input.decision
        if (decision !== 'approved' && decision !== 'rejected') {
          return respond(400, { error: 'decision must be approved or rejected' })
        }
        if (card.kind === 'propose_agent' && decision === 'approved') {
          // An agent wrote this proposal: it is approved only from a screen that shows
          // all of it (name, model, connectors, ceiling, instructions), which says so.
          // A screen guard, NOT a security barrier: any client can send the header.
          // What protects the decision is rights.write above and, at creation, the
          // owner alone above the default ceiling (approveAgentProposal).
          if (request.headers?.['x-mndt-shows-proposal'] !== '1') {
            return respond(409, {
              error: 'this card proposes an agent: approve it from a screen that shows the whole proposal (x-mndt-shows-proposal)',
              code: 'shows-proposal-required',
            })
          }
          // The agent is created from the proposal recorded on the card, by whoever
          // approves it (an owner or an admin, rights.write above), with their role.
          const missing = await unmounted(card.proposal?.connectors ?? [])
          if (missing !== undefined) return missing
          const offered = await unlistedModel(card.proposal?.provider ?? '', card.proposal?.model ?? '')
          if (offered !== undefined) return offered
          const table = await grants.grants()
          const role = table.ok ? roleOf(table.grants, identity) : undefined
          // As above: the table read before the write, the state read again in it.
          const readable = (state: WorkbenchState, card: Approval): boolean => canReadApproval(readerIn(state, table, identity), card)
          try {
            return respond(200, await service.approveAgentProposal(id, identity, role, readable))
          } catch (error) {
            if (error instanceof UnreadableApproval) return respond(404, { error: `no approval ${id}` })
            return respond(400, { error: failure(error, 'the agent could not be created', 'an agent proposal failed') })
          }
        }
        if (card.kind === 'propose_schedule' && decision === 'approved') {
          // As for an agent: approved only from a screen that shows the whole task.
          if (request.headers?.['x-mndt-shows-proposal'] !== '1') {
            return respond(409, {
              error: 'this card proposes a task: approve it from a screen that shows the whole proposal (x-mndt-shows-proposal)',
              code: 'shows-proposal-required',
            })
          }
          const table = await grants.grants()
          const readable = (state: WorkbenchState, approval: Approval): boolean =>
            canReadApproval(readerIn(state, table, identity), approval)
          try {
            const created = await service.approveScheduleProposal(id, identity, readable)
            const served = servedSchedule(created.schedule, await service.snapshot(), await actorOf(identity))
            return respond(200, { approval: withoutKept(created.approval), schedule: served })
          } catch (error) {
            if (error instanceof UnreadableApproval) return respond(404, { error: `no approval ${id}` })
            return respond(400, { error: failure(error, 'the task could not be created', 'a task proposal failed') })
          }
        }
        if (card.kind === 'propose_context' && decision === 'approved') {
          // As for an agent: approved only from a screen that shows the whole text
          // (and the version it replaces). A screen guard, not a barrier.
          if (request.headers?.['x-mndt-shows-proposal'] !== '1') {
            return respond(409, {
              error: 'this card proposes a channel context: approve it from a screen that shows the whole proposal (x-mndt-shows-proposal)',
              code: 'shows-proposal-required',
            })
          }
          try {
            return respond(200, await service.approveContextProposal(id, identity))
          } catch (error) {
            const said = failure(error, 'the context could not be changed', 'a context proposal failed')
            if (error instanceof ContextRefusal) return respond(error.code === 'context-changed' ? 409 : 400, { error: said, code: error.code })
            return respond(400, { error: said })
          }
        }
        // Read again inside the write that decides: a card whose channel gained a
        // decider meanwhile, or that the reader lost, is not decided from outside.
        // The role table is read just before the write (an HTTP call: read inside,
        // it would hold every write of the space); the write reads the state it
        // decides on again with it (the channel's members, the card's status).
        const table = await grants.grants()
        const readable = (state: WorkbenchState, approval: Approval): boolean => canReadApproval(readerIn(state, table, identity), approval)
        try {
          const approval = await service.decideApproval(id, identity, decision, typeof input.reason === 'string' ? input.reason : undefined, readable)
          return respond(200, { approval: withoutKept(approval) })
        } catch (error) {
          if (error instanceof UnreadableApproval) return respond(404, { error: `no approval ${id}` })
          throw error
        }
      }

      if (request.method === 'POST' && /^\/missions\/[^/]+\/visibility$/.test(path)) {
        const id = path.split('/')[2] ?? ''
        const mission = await service.getMission(id)
        if (mission === undefined || !canReadMission(await readerOf(identity), mission)) return respond(404, { error: `no mission ${id}` })
        if (mission.createdBy !== identity) {
          const denied = await authorise(identity, 'sharing.write')
          if (denied !== undefined) return denied
        }
        const input = parseBody(request.body)
        if (input.visibility !== 'team' && input.visibility !== 'private') {
          return respond(400, { error: 'visibility must be team or private' })
        }
        const updated = await service.setMissionVisibility(id, input.visibility)
        return respond(200, { mission: updated })
      }

      // With a base, an agent moves a note by a card (memory PR 3, C on #189); its AUTHOR shares it with a
      // channel directly (ticket 8, « Partager avec un canal » in Mémoire): the author is who approves such a
      // card anyway (author-only), so the gesture asks nobody else. A channel's group only, never a lane.
      if (request.method === 'POST' && /^\/memory\/[^/]+\/scope$/.test(path) && options.memory !== undefined) {
        const memory = options.memory
        let input: Record<string, unknown>
        try {
          input = parseBody(request.body)
        } catch {
          return respond(400, { error: 'scope is { kind: "group", id: <canal> }', code: 'invalid' })
        }
        const target = typeof input.scope === 'object' && input.scope !== null ? input.scope as Record<string, unknown> : {}
        if (target.kind !== 'group' || typeof target.id !== 'string' || target.id === '') {
          return respond(400, { error: 'scope is { kind: "group", id: <canal> }', code: 'invalid' })
        }
        const available = memoryBase(memory)
        if ('refused' in available) return available.refused
        const id = path.split('/')[2] ?? ''
        try {
          const reader = await memoryReaderOf(memory, identity)
          const note = await available.base.note(reader, id)
          if (note === undefined) return respond(404, { error: 'note introuvable', code: 'not-found' })
          if (note.createdBy !== reader.actor) return respond(403, { error: 'seul l’auteur d’une note la partage', code: 'not-author' })
          // A personal note alone is shared this way: a company note's audience (minRole, domains) and a
          // channel's note stay where they are, never widened by their author alone (C on #215).
          if (note.scope.kind !== 'person') return respond(403, { error: 'seule une note personnelle se partage ainsi', code: 'not-personal' })
          // The rule the list serves (can.share, members/rights.ts sharesNote): an Opérateur or above, the roles read.
          const sharer = await actorOf(identity)
          if (!sharesNote(sharer, note)) return sharer.standing.kind === 'unsure' ? rolesUnreadable() : readOnly(sharer)
          const channel = await service.channel(target.id)
          if (channel === undefined || channel.kind === 'solo') return respond(404, { error: 'ce canal n’existe pas', code: 'unknown-channel' })
          if (!channel.members.some(member => member.trim().toLowerCase() === reader.actor)) {
            return respond(403, { error: 'tu n’es pas membre de ce canal', code: 'not-a-member' })
          }
          const moved = await available.base.replace(reader, id, { id: newNoteId(), scope: { kind: 'group', id: channel.id } })
          if (moved === undefined) return respond(404, { error: 'note introuvable', code: 'not-found' })
          return respond(200, { note: servedNote(moved) })
        } catch (error) {
          return memoryRefusal(error, 'a share with a channel')
        }
      }

      // The erasure, an owner's (RGPD): any note, its whole chain, in the base and out of state.json.
      if (request.method === 'DELETE' && /^\/memory\/[^/]+$/.test(path) && options.memory !== undefined) {
        const table = await grants.grants()
        if (!table.ok || roleOf(table.grants, identity) !== 'owner') return respond(403, { error: 'seul un owner efface une note', code: 'not-allowed' })
        const available = memoryBase(options.memory)
        if ('refused' in available) return available.refused
        try {
          const gone = await options.memory.erase(await memoryReaderOf(options.memory, identity), path.split('/')[2] ?? '', ids => service.forgetMemories(ids))
          return gone === 0 ? respond(404, { error: 'note introuvable', code: 'not-found' }) : respond(200, { erased: gone })
        } catch (error) {
          return memoryRefusal(error, 'an erasure')
        }
      }

      if (request.method === 'POST' && /^\/memory\/[^/]+\/scope$/.test(path)) {
        const id = path.split('/')[2] ?? ''
        const notes = await service.recall({ limit: 500 })
        const note = notes.find(candidate => candidate.id === id)
        // A note the caller may not read is absent to them: holding sharing.write
        // lets a person share what they read, never publish another's private note.
        if (note === undefined || (note.scope !== 'team' && note.createdBy !== identity)) return respond(404, { error: `no memory ${id}` })
        if (note.createdBy !== identity) {
          const denied = await authorise(identity, 'sharing.write')
          if (denied !== undefined) return denied
        }
        const input = parseBody(request.body)
        if (input.scope !== 'team' && input.scope !== 'user') {
          return respond(400, { error: 'scope must be team or user' })
        }
        const updated = await service.setMemoryScope(id, input.scope)
        return respond(200, { memory: updated })
      }

      if (request.method === 'GET' && path === '/memory' && options.memory !== undefined) {
        const memory = options.memory
        const available = memoryBase(memory)
        if ('refused' in available) return available.refused
        // B's names (01/12): person, group, company, agent; the previous ones (team, user) still read.
        const asked = request.query?.scope
        const scope: MemoryScopeKind | undefined = asked === 'team' ? 'company' : asked === 'user' ? 'person'
          : asked === 'person' || asked === 'group' || asked === 'company' || asked === 'agent' ? asked : undefined
        if (asked !== undefined && asked !== '' && scope === undefined) return respond(400, { error: 'scope must be person, group, company or agent' })
        const channelId = request.query?.channelId
        const agentId = request.query?.agentId
        let read
        try {
          read = await available.base.notes(await memoryReaderOf(memory, identity), {
            ...(scope === undefined ? {} : { scope }), ...(request.query?.q === undefined ? {} : { q: request.query.q }), limit: 500,
          })
        } catch (error) {
          return memoryRefusal(error, 'GET /memory')
        }
        const rows = read.filter(row => (channelId === undefined || (row.scope.kind === 'group' && row.scope.id === channelId))
          && (agentId === undefined || (row.scope.kind === 'agent' && row.scope.id === agentId)))
        // Who may erase a note: an owner, any note (the DELETE's own guard, B's canErase).
        const table = await grants.grants()
        const canErase = table.ok && roleOf(table.grants, identity) === 'owner'
        // Whether « Partager » is theirs: the route's own rule (sharesNote), not which channel.
        const sharer = await actorOf(identity)
        return respond(200, {
          notes: rows.map(row => ({ ...servedNote(row), canErase, can: { share: sharesNote(sharer, row) } })),
          memories: legacy(rows),
          eraseRetentionDays: options.memoryBackupDays ?? MEMORY_BACKUP_DAYS_DEFAULT,
        })
      }

      if (request.method === 'GET' && path === '/memory') {
        const scope = request.query?.scope
        const notes = await service.recall(scope === undefined ? {} : { scope: scope as never })
        return respond(200, {
          memories: notes.filter(note => note.scope === 'team' || note.createdBy === identity),
        })
      }

      if (request.method === 'POST' && path === '/memory') {
        const denied = await authorise(identity, 'agents.write')
        if (denied !== undefined) return denied
        const input = parseBody(request.body)
        const kind = input.kind
        // A note a person writes is personal until they share it; naming the
        // team scope explicitly is the act of sharing.
        const scope = input.scope === 'team' || input.scope === 'mission' ? input.scope : 'user'
        if (kind !== 'fact' && kind !== 'decision' && kind !== 'preference') return respond(400, { error: 'kind must be fact, decision or preference' })
        if (options.memory !== undefined) {
          const memory = options.memory
          const available = memoryBase(memory)
          if ('refused' in available) return available.refused
          const asked = input.scope === 'group' || input.scope === 'person' || input.scope === 'company' ? input.scope : scope
          const target = memory.scopeOf(asked, identity, typeof input.channelId === 'string' ? input.channelId : undefined)
          if (target === undefined) return respond(400, { error: 'a group note names its channelId' })
          const text = typeof input.text === 'string' ? input.text.trim() : ''
          if (text === '' || text.length > 4000) return respond(400, { error: 'text must be 1 to 4000 characters' })
          try {
            const writer = await memoryReaderOf(memory, identity)
            const note = await available.base.write(writer, { id: newNoteId(), ...target, kind, text, createdBy: identity })
            return respond(201, { ...(legacy([note])[0] === undefined ? {} : { memory: legacy([note])[0] }), note: servedNote(note) })
          } catch (error) {
            return memoryRefusal(error, 'POST /memory')
          }
        }
        const note = await service.remember({
          scope,
          kind,
          text: typeof input.text === 'string' ? input.text : '',
          createdBy: identity,
        })
        return respond(201, { memory: note })
      }

      // A member's own connections (contract of 04/12, §1-§3): states and gestures, never a value.
      if (path === '/me/connections' || path.startsWith('/me/connections/')) {
        const connections = options.connections
        if (connections === undefined) return respond(404, { error: `no route ${request.method} ${path}` })
        if (request.method === 'GET' && path === '/me/connections') {
          return respond(200, { connections: await myConnections(connections.vault, identity) })
        }
        const parts = path.split('/')
        let connector: string
        try {
          connector = decodeURIComponent(parts[3] ?? '')
        } catch {
          // A malformed escape (%E0): no connector of anyone is named so.
          return connectionRefusal('not-in-catalog')
        }
        const keyRoute = request.method === 'POST' && parts.length === 5 && parts[4] === 'key'
        const removeRoute = request.method === 'DELETE' && parts.length === 4
        if (!keyRoute && !removeRoute) return respond(404, { error: `no route ${request.method} ${path}` })
        // A file of a connector out of the catalog (dropped from it since, written by hand) is still
        // removed by its member: its damage would otherwise refuse every message of theirs (keysOf
        // reads every file held), with no way out (C on #209). Its name is one of their own files'.
        const held = removeRoute && connectionEntry(connector) === undefined
          && await connections.vault.connectionsOf(identity).then(files => files.has(connector), (error: unknown) => {
            warnInternal(`mndt: a member's connections could not be listed for a removal (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`)
            return 'unreadable' as const
          })
        if (held === 'unreadable') return connectionRefusal('connections-unreadable')
        const entry = connectionEntry(connector) ?? (held ? { connector, label: connector, kind: 'key' as const } : undefined)
        if (entry === undefined) return connectionRefusal('not-in-catalog')
        // A person of the space connects their own accounts: anyone with a role, never a stranger the proxy let through.
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        if (roleOf(table.grants, identity) === undefined) return connectionRefusal('not-allowed')
        // A Lecteur adds no connection; removing their own stays theirs (members/rights.ts).
        const connecting = await actorOf(identity)
        if (keyRoute && !addsConnection(connecting)) return readOnly(connecting)
        try {
          if (keyRoute) {
            if (entry.kind !== 'key') return connectionRefusal('not-allowed')
            if (!connections.vault.usable()) return connectionRefusal('vault-unavailable')
            // Sealed under a key version not read now: refused until it is (its row offers no gesture either).
            if ((await connections.vault.connectionsOf(identity)).get(entry.connector)?.locked === true) return connectionRefusal('vault-unavailable')
            const key = keyShape(parseBody(request.body).key)
            if (key === undefined) return connectionRefusal('key-rejected')
            await connections.vault.put(identity, entry.connector, key)
            await service.recordConnection(identity, entry.connector, 'connected')
            await service.settleConnectionCards(identity, entry.connector, 'connect')
            return respond(204, undefined)
          }
          // The vault's file goes even when its key is not read: removing needs no key.
          // A failure is said to the operator and journalled, never swallowed.
          try {
            await connections.vault.remove(identity, entry.connector)
          } catch (error) {
            if (error instanceof ConnectionBusy) throw error
            const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
            warnInternal(`mndt: a connection could not be removed (${code}): its file stays in the vault`)
            await service.recordConnection(identity, entry.connector, 'removal-failed')
            return respond(500, { error: 'la déconnexion a échoué' })
          }
          await service.recordConnection(identity, entry.connector, 'removed')
          await service.settleConnectionCards(identity, entry.connector, 'disconnect')
          return respond(204, undefined)
        } catch (error) {
          if (error instanceof ConnectionBusy) return connectionRefusal('connector-busy')
          if (error instanceof VaultUnavailable) return connectionRefusal('vault-unavailable')
          throw error
        }
      }

      // The team's grid (contract of 04/12, §7): who connected what, for those who decide. No account, no value, no gesture.
      if (request.method === 'GET' && path === '/connections' && options.connections !== undefined) {
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        if (!can(table.grants, identity, 'rights.write').allowed) return connectionRefusal('not-allowed')
        const members = table.grants.map(grant => grant.subject)
        return respond(200, { connections: await teamConnections(options.connections.vault, members, warnInternal) })
      }

      // « Mon ordinateur », for the agents: one action on the computer of the person
      // the running turn acts for. The machine connector calls it as that person;
      // the published actor must be that person, so a turn acts on its actor's
      // computer and never on another's, and no screen acts through it. The
      // connector holds no machine token: the API alone asks the sidecar.
      if (request.method === 'POST' && path === '/me/machine/act') {
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service', code: 'no-machines' })
        // Each action carries the token of the run its tool call started in (read once by
        // the connector, x-mndt-run-token): only the running run's token is served, so a
        // call left in flight after its turn ended starts no computer and notes nothing,
        // whoever runs next. Checked here, before the sidecar, at every action.
        const running = await runOfToken(request.headers?.['x-mndt-run-token'])
        if (running === undefined) {
          return respond(403, { error: 'ce tour est terminé : il n’agit plus sur aucun ordinateur', code: 'machine-run-ended' })
        }
        if (running.actor.trim().toLowerCase() !== identity.trim().toLowerCase()) {
          return respond(403, { error: 'seul un tour agit sur un ordinateur, celui de la personne pour qui il agit', code: 'machine-not-yours' })
        }
        const input = parseBody(request.body)
        const kind = input.kind
        if (kind !== 'browser' && kind !== 'desktop' && kind !== 'terminal') {
          return respond(400, { error: 'kind must be browser, desktop or terminal', code: 'machine-invalid' })
        }
        // The operation's own fields only: never an identity, never a kind smuggled twice.
        const operation: Record<string, unknown> = {}
        for (const key of MACHINE_OPERATION_FIELDS) if (input[key] !== undefined) operation[key] = input[key]
        let answer: Response
        try {
          answer = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/pcs/act`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
            body: JSON.stringify({ ...operation, identity: running.actor, kind }),
          })
        } catch (error) {
          return respond(502, { error: failure(error, 'the machine service is unreachable', 'the machine service is unreachable') })
        }
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        if (answer.status === 409 && body.busy === true) {
          const capacity = servedCapacity(body.capacity)
          noteToolRefusal(running.missionId, { server: 'machine', reasonKind: 'busy' })
          return respond(409, { error: `les ${capacity?.max ?? MACHINE_MAX} ordinateurs sont occupés`, code: 'machines-busy', ...(capacity === undefined ? {} : { capacity }) })
        }
        // The route's list of fields, servedAction (no internal host, no query, a plain
        // bounded title), each text clipped; a refusal is the host's sentence.
        const acted = machineAnswer(answer, boundedComputer(body), MACHINE_FIELDS.COMPUTER)
        // Noted as served (no query, no internal host), for the turn the published actor names.
        if (acted.status < 300) {
          noteMachineAction(running.missionId, kind, operation, acted.body as Record<string, unknown>, new Date().toISOString())
        }
        return acted
      }

      // « Mon ordinateur » (option B, 26/11): each member's own computer, started on
      // demand, four at most. The sidecar holds the Docker socket; the API asks it,
      // as the person, and serves the computer's state only (never its host, its
      // token nor what it does).
      if (path === '/me/machine' || path === '/me/machine/start' || path === '/me/machine/stop' || (request.method === 'GET' && path === '/machines/members')) {
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service', code: 'no-machines' })
        if (path === '/machines/members') {
          const denied = await authorise(identity, 'rights.write')
          if (denied !== undefined) return denied
        }
        // Starting a computer spends one of the space's four places: a person of the space,
        // with a role in grants.json (rights.read, every role holds it), never an identity alone.
        if (path === '/me/machine/start' && request.method === 'POST') {
          const denied = await authorise(identity, 'rights.read')
          if (denied !== undefined) return denied.status === 403 ? respond(403, { ...(denied.body as Record<string, unknown>), code: 'not-allowed' }) : denied
          // A Lecteur starts no computer; the roles unread, nobody does (members/rights.ts).
          const starter = await actorOf(identity)
          if (!startsComputer(starter)) return readOnly(starter)
        }
        const base = machines.baseUrl.replace(/\/$/, '')
        const verb = path === '/me/machine/start' ? 'start' : path === '/me/machine/stop' ? 'stop' : undefined
        if (verb !== undefined && request.method !== 'POST') return respond(404, { error: `no route ${request.method} ${path}` })
        if (verb === undefined && request.method !== 'GET') return respond(404, { error: `no route ${request.method} ${path}` })
        let answer: Response
        try {
          answer = await fetch(
            path === '/machines/members' ? `${base}/pcs` : verb === undefined ? `${base}/pcs/state?identity=${encodeURIComponent(identity)}` : `${base}/pcs/${verb}`,
            {
              method: verb === undefined ? 'GET' : 'POST',
              headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
              ...(verb === undefined ? {} : { body: JSON.stringify({ identity }) }),
              // A sidecar that never answers must not hold the request: the error is served as a fixed sentence.
              signal: AbortSignal.timeout(machines.timeoutMs ?? MACHINE_CALL_MS),
            },
          )
        } catch (error) {
          return respond(502, { error: failure(error, 'the machine service is unreachable', 'the machine service is unreachable') })
        }
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        const capacity = servedCapacity(body.capacity)
        if (answer.status === 409 && body.busy === true) {
          return respond(409, { error: `les ${capacity?.max ?? MACHINE_MAX} ordinateurs sont occupés`, code: 'machines-busy', ...(capacity === undefined ? {} : { capacity }) })
        }
        if (!answer.ok) {
          warnInternal(`mndt: the machine service answered ${answer.status} on ${path}: ${JSON.stringify(body).slice(0, 300)}`)
          return respond(502, { error: 'the machine service refused the request', code: 'machine-refused' })
        }
        if (path === '/machines/members') {
          const rows = Array.isArray(body.machines) ? body.machines : []
          const served = rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && typeof (row as { member?: unknown }).member === 'string')
            .map(row => ({ member: row.member as string, ...servedMachine(row) }))
          return respond(200, { machines: served, ...(capacity === undefined ? {} : { capacity }) })
        }
        const machine = { ...servedMachine(body), ...(capacity === undefined ? {} : { capacity }) }
        // Whether they may start it: the start route's own rule (members/rights.ts).
        return respond(200, verb === undefined ? { ...machine, can: { start: startsComputer(await actorOf(identity)) } } : { machine })
      }

      if (request.method === 'GET' && path === '/machines') {
        const denied = await authorise(identity, 'rights.read')
        if (denied !== undefined) return denied
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service' })
        const answer = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/sessions`, {
          headers: { 'x-machine-token': machines.token },
        }).catch(() => undefined)
        if (answer === undefined) return respond(502, { error: 'the machine service is unreachable' })
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        return machineAnswer(answer, body, MACHINE_FIELDS.SESSIONS)
      }

      if (request.method === 'POST' && path === '/machines/desktop/start') {
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service' })
        const answer = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/desktops/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
          body: JSON.stringify({ identity }),
        }).catch(() => undefined)
        if (answer === undefined) return respond(502, { error: 'the machine service is unreachable' })
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        if (!answer.ok) return machineAnswer(answer, body, MACHINE_FIELDS.STARTED)
        return respond(200, { ok: true, started: true })
      }

      if (request.method === 'POST' && path === '/machines/desktop/act') {
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service' })
        const input = parseBody(request.body)
        const started = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/desktops/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
          body: JSON.stringify({ identity }),
        }).then(async answer => ({ ok: answer.ok, body: await answer.json().catch(() => ({})) as Record<string, unknown> }))
          .catch(() => undefined)
        if (started === undefined) return respond(502, { error: 'the machine service is unreachable' })
        // The machine service's own answer is not relayed: a fixed sentence and a code.
        if (!started.ok) return machineRefused('the desktop')
        const host = typeof started.body.host === 'string' ? started.body.host : ''
        const token = typeof started.body.token === 'string' ? started.body.token : ''
        if (host === '') return respond(502, { error: 'the desktop agent did not provide a host' })
        const op = typeof input.op === 'string' ? input.op : ''
        if (op === '') return respond(400, { error: 'op is required' })
        let answer: Response
        try {
          answer = await fetch(`http://${host}:9224/`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-agent-token': token },
            body: JSON.stringify(input),
          })
        } catch (error) {
          return respond(502, { error: failure(error, 'the desktop agent is unreachable', 'the desktop agent is unreachable') })
        }
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        return machineAnswer(answer, body, MACHINE_FIELDS.ACTED, host)
      }

      if (request.method === 'POST' && path === '/machines/desktop/stop') {
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service' })
        const answer = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/desktops/stop`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
          body: JSON.stringify({ identity }),
        }).catch(() => undefined)
        if (answer === undefined) return respond(502, { error: 'the machine service is unreachable' })
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        return machineAnswer(answer, body, MACHINE_FIELDS.STOPPED)
      }

      if (request.method === 'POST' && path === '/machines/browser/start') {
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service' })
        const answer = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/browsers/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
          body: JSON.stringify({ identity }),
        }).catch(() => undefined)
        if (answer === undefined) return respond(502, { error: 'the machine service is unreachable' })
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        if (!answer.ok) return machineAnswer(answer, body, MACHINE_FIELDS.STARTED)
        return respond(200, { ok: true, started: true })
      }

      if (request.method === 'POST' && path === '/machines/browser/act') {
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service' })
        const input = parseBody(request.body)
        const started = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/browsers/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
          body: JSON.stringify({ identity }),
        }).then(async answer => ({ ok: answer.ok, body: await answer.json().catch(() => ({})) as Record<string, unknown> }))
          .catch(() => undefined)
        if (started === undefined) return respond(502, { error: 'the machine service is unreachable' })
        // The machine service's own answer is not relayed: a fixed sentence and a code.
        if (!started.ok) return machineRefused('the browser')
        const host = typeof started.body.host === 'string' ? started.body.host : ''
        const token = typeof started.body.token === 'string' ? started.body.token : ''
        if (host === '') return respond(502, { error: 'the browser agent did not provide a host' })
        const op = typeof input.op === 'string' ? input.op : ''
        if (op === '') return respond(400, { error: 'op is required' })
        let answer: Response
        try {
          answer = await fetch(`http://${host}:9223/`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-agent-token': token },
            body: JSON.stringify(input),
          })
        } catch (error) {
          return respond(502, { error: failure(error, 'the browser agent is unreachable', 'the browser agent is unreachable') })
        }
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        return machineAnswer(answer, body, MACHINE_FIELDS.ACTED, host)
      }

      if (request.method === 'POST' && path === '/machines/browser/stop') {
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service' })
        const answer = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/browsers/stop`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
          body: JSON.stringify({ identity }),
        }).catch(() => undefined)
        if (answer === undefined) return respond(502, { error: 'the machine service is unreachable' })
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        return machineAnswer(answer, body, MACHINE_FIELDS.STOPPED)
      }

      if (request.method === 'POST' && path === '/machines/capture') {
        const denied = await authorise(identity, 'workflows.write')
        if (denied !== undefined) return denied
        const machines = options.machines
        if (machines === undefined) return respond(503, { error: 'this deployment has no machine service' })
        const input = parseBody(request.body)
        const url = typeof input.url === 'string' ? input.url.trim() : ''
        if (!/^https?:\/\/[^\s]+$/.test(url)) return respond(400, { error: 'url must start with http:// or https://' })
        let answer: Response
        try {
          answer = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/capture`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
            body: JSON.stringify({ identity, url }),
          })
        } catch (error) {
          return respond(502, { error: failure(error, 'the machine service is unreachable', 'the machine service is unreachable') })
        }
        const body = await answer.json().catch(() => ({})) as Record<string, unknown>
        if (!answer.ok) return machineAnswer(answer, body, MACHINE_FIELDS.CAPTURED)
        return respond(200, {
          ok: true,
          bytes: body.bytes,
          seconds: body.seconds,
          png: body.png,
        })
      }

      if (request.method === 'GET' && path === '/schedule') {
        const closedToTeam = await missionsClosed(identity)
        if (closedToTeam !== undefined) return closedToTeam
        let at: string | undefined = process.env.DSH_MNDT_BRIEFING_AT
        if (options.automationsPath !== undefined) {
          const items = await readAutomations(options.automationsPath).catch(() => [])
          const briefing = items.find(item => item.id === 'auto_briefing')
          if (briefing !== undefined) at = briefing.at
        }
        if (at === undefined && options.schedulePath !== undefined) {
          const raw = await readFile(options.schedulePath, 'utf8').catch(() => '')
          if (raw.trim() !== '') {
            const record = JSON.parse(raw) as { at?: unknown; lastFiredDate?: unknown }
            if (typeof record.at === 'string') at = record.at
          }
        }
        return respond(200, { at: at ?? null })
      }

      if (request.method === 'POST' && path === '/schedule') {
        const closedToTeam = await missionsClosed(identity)
        if (closedToTeam !== undefined) return closedToTeam
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const input = parseBody(request.body)
        const at = typeof input.at === 'string' ? input.at.trim() : ''
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) {
          return respond(400, { error: 'at must be a time like 06:30' })
        }
        // Once the briefing is a task (briefing-task.ts), its hour is the task's.
        if (options.automationsPath !== undefined && (await service.snapshot()).schedules?.some(task => task.kind === 'briefing') === true) {
          return respond(409, { error: 'le briefing est une tâche planifiée : son heure se change là', code: 'briefing-is-a-task' })
        }
        if (options.schedulePath === undefined) {
          return respond(503, { error: 'this deployment has no writable schedule' })
        }
        await writeFile(options.schedulePath, JSON.stringify({ at }), 'utf8')
        if (options.automationsPath !== undefined) {
          await updateAutomations(options.automationsPath, items => items.map(item => (item.id === 'auto_briefing' ? { ...item, at } : item)))
        }
        return respond(200, { at })
      }

      if (request.method === 'GET' && path === '/automations') {
        const closedToTeam = await missionsClosed(identity)
        if (closedToTeam !== undefined) return closedToTeam
        if (options.automationsPath === undefined) return respond(503, { error: 'this deployment has no writable automation registry' })
        const items = await readAutomations(options.automationsPath)
        const table = await grants.grants()
        const canAdmin = table.ok ? can(table.grants, identity, 'rights.write').allowed : false
        // When each starts next, in the instance's zone; and the scheduler's last pass.
        const now = new Date()
        const served = items.map((item) => {
          const next = nextRunAt(item, now, zone)
          return next === undefined ? item : { ...item, nextRunAt: next }
        })
        const schedulerAt = options.schedulerAt?.()
        return respond(200, { items: served, canAdmin, timeZone: zone, ...(schedulerAt === undefined ? {} : { schedulerAt }) })
      }

      if (request.method === 'POST' && path === '/automations') {
        const closedToTeam = await missionsClosed(identity)
        if (closedToTeam !== undefined) return closedToTeam
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        if (options.automationsPath === undefined) return respond(503, { error: 'this deployment has no writable automation registry' })
        const input = parseBody(request.body)
        // A time given must be a time: never turned into 07:30 without a word.
        if (input.at !== undefined && !isClock(input.at)) {
          return respond(400, { error: 'the time must read HH:MM, like 07:30', code: 'bad-time' })
        }
        const id = typeof input.id === 'string' ? input.id : undefined
        // Read, decided and written as one step among the registry's writers (the scheduler's too).
        let saved: { readonly recorded: Automation; readonly created: boolean } | undefined
        await updateAutomations(options.automationsPath, (items) => {
          const existing = id === undefined ? undefined : items.find(item => item.id === id)
          // Its time or its switch only (the page's « heure » in place): nothing of
          // what it runs changes, so nobody takes it over. Its author stays (a system
          // automation stays « as shipped », under that guard), and so does who
          // enabled it, unless it is switched on now.
          const scheduleOnly = existing !== undefined && Object.keys(input).every(key => key === 'id' || key === 'at' || key === 'enabled')
          const proposed = normalise({
            ...(existing ?? {}),
            ...input,
            ...(id === undefined ? {} : { id }),
            // On a team instance the owner who saves an automation takes it over,
            // a system one included: they have read its prompt.
            createdBy: scheduleOnly ? existing.createdBy : teamInstance ? identity : existing?.createdBy ?? identity,
          })
          if (proposed === undefined) return items
          // Who enabled it is the server's record, never the request's.
          const { enabledBy: _claimed, ...rest } = proposed
          const keptEnabler = scheduleOnly && existing.enabled && existing.enabledBy !== undefined ? existing.enabledBy : identity
          const recorded: Automation = proposed.enabled ? { ...rest, enabledBy: keptEnabler } : rest
          saved = { recorded, created: existing === undefined }
          return existing === undefined ? [...items, recorded] : items.map(item => (item.id === recorded.id ? recorded : item))
        })
        if (saved === undefined) return respond(400, { error: 'a name, a prompt, a valid kind and a time like 07:30 are required' })
        return respond(saved.created ? 201 : 200, { automation: saved.recorded })
      }

      if (request.method === 'POST' && /^\/automations\/[^/]+\/toggle$/.test(path)) {
        const closedToTeam = await missionsClosed(identity)
        if (closedToTeam !== undefined) return closedToTeam
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        if (options.automationsPath === undefined) return respond(503, { error: 'this deployment has no writable automation registry' })
        const id = path.split('/')[2] ?? ''
        const input = parseBody(request.body)
        if (typeof input.enabled !== 'boolean') return respond(400, { error: 'enabled must be true or false' })
        const next = await updateAutomations(options.automationsPath, items => items.map((item) => {
          if (item.id !== id) return item
          const { enabledBy: _previous, ...rest } = item
          return input.enabled === true ? { ...rest, enabled: true, enabledBy: identity } : { ...rest, enabled: false }
        }))
        const toggled = next.find(item => item.id === id)
        if (toggled === undefined) return respond(404, { error: `no automation ${id}` })
        return respond(200, { automation: toggled })
      }

      if (request.method === 'POST' && /^\/automations\/[^/]+\/run$/.test(path)) {
        const closedToTeam = await missionsClosed(identity)
        if (closedToTeam !== undefined) return closedToTeam
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        if (options.automationsPath === undefined) return respond(503, { error: 'this deployment has no writable automation registry' })
        const id = path.split('/')[2] ?? ''
        const items = await readAutomations(options.automationsPath)
        const item = items.find(candidate => candidate.id === id)
        if (item === undefined) return respond(404, { error: `no automation ${id}` })
        const startedAt = new Date().toISOString()
        const outcome = await runAutomation(service, runner, item, teamInstance ? identity : undefined)
        const failures = outcome.outcome === 'done' ? 0 : (item.failures ?? 0) + 1
        // A run by hand is written too (lastRunAt); lastFiredDate stays the scheduler's.
        const patch: Partial<Automation> = {
          lastRunAt: startedAt,
          lastMissionId: outcome.missionId,
          lastOutcome: outcome.outcome,
          failures,
          ...(failures >= 3 ? { enabled: false } : {}),
        }
        // Written as one step among the registry's writers: the run lasts minutes,
        // and the scheduler may have written meanwhile.
        await updateAutomations(options.automationsPath,
          current => current.map(candidate => (candidate.id === id ? { ...candidate, ...patch } : candidate)))
        const mission = await service.getMission(outcome.missionId)
        return respond(200, { mission, outcome: outcome.outcome })
      }

      if (request.method === 'GET' && path === '/usage') {
        const missions = await service.listMissions({})
        const rows = new Map<string, UsageTotals>()
        for (const mission of missions) {
          const user = mission.createdBy
          const row = rows.get(user) ?? { user, missions: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
          row.missions += 1
          row.input += mission.tokens?.input ?? 0
          row.output += mission.tokens?.output ?? 0
          row.cacheRead += mission.tokens?.cacheRead ?? 0
          row.cacheWrite += mission.tokens?.cacheWrite ?? 0
          rows.set(user, row)
        }
        const table = await grants.grants()
        const canAdmin = table.ok && can(table.grants, identity, 'rights.write').allowed
        const all = [...rows.values()].sort((a, b) => b.input + b.output - (a.input + a.output))
        const mine: UsageTotals = all.find(row => row.user === identity) ?? {
          user: identity, missions: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        }
        return respond(200, { mine, team: canAdmin ? all : [], canAdmin })
      }

      if (request.method === 'GET' && path === '/members') {
        const denied = await authorise(identity, 'rights.read')
        if (denied !== undefined) return denied
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        const canAdmin = can(table.grants, identity, 'rights.write').allowed
        // What the reader may do to each line, decided here with the rules the writer applies:
        // nothing when the roles cannot be written from the page.
        const writable = options.authority !== undefined || options.rolesFrom === 'members'
        const instanceOwner = options.instanceOwner?.trim().toLowerCase()
        const canOn = (subject: string): { role: Role[]; revoke: boolean } => {
          if (!writable || !canAdmin) return { role: [], revoke: false }
          const now = roleOf(table.grants, subject)
          const role = (['viewer', 'operator', 'admin', 'owner'] as const).filter(next => next !== now
            && (subject !== instanceOwner || next === 'owner') && roleChangeRefusal(table.grants, identity, subject, next) === undefined)
          return { role, revoke: subject !== instanceOwner && roleChangeRefusal(table.grants, identity, subject, undefined) === undefined }
        }
        const names = (await grants.names?.()) ?? {}
        // Who the proxy lets in now (members service): read, never written, here.
        const signIn = options.signInFile === undefined ? undefined : await readFile(options.signInFile, 'utf8')
          .then(text => new Set(text.split('\n').map(line => line.trim().toLowerCase()).filter(line => line !== '' && !line.startsWith('#'))))
          .catch(() => undefined)
        const held = options.domainsFiles === undefined
          ? undefined
          : await membersDomains(options.domainsFiles.members).catch(() => new Map<string, MemberDomains>())
        // One line per person, at their highest role.
        const subjects = [...new Set(table.grants.map(grant => grant.subject))]
        return respond(200, {
          members: subjects.map((subject) => {
            const mine = held?.get(subject)
            return {
              subject,
              role: roleOf(table.grants, subject),
              ...(names[subject] === undefined ? {} : { name: names[subject] }),
              ...(held === undefined ? {} : { domains: mine?.domains ?? [], domainsVersion: mine?.version ?? 0 }),
              ...(options.signInFile === undefined ? {} : { canSignIn: signIn === undefined ? null : signIn.has(subject) }),
              can: canOn(subject),
            }
          }),
          canAdmin,
          // The roles the reader may give to someone new: none when the roles cannot be written here.
          grantable: writable ? grantableRoles(table.grants, identity) : [],
          // The people without a role whose connections are not erased: the page offers to
          // remove them again (POST /members/revoke with `erase: true`), which records the removal.
          unerased: writable && canAdmin && options.memberChanges !== undefined ? await options.memberChanges.unerased() : [],
        })
      }

      // The domains (memory PR 3): the catalog, who holds each, and a member's own.
      if (path === '/domains' || path.startsWith('/domains/') || /^\/members\/[^/]+\/domains$/.test(path)) {
        const reading = request.method === 'GET' && path === '/domains'
        const denied = await authorise(identity, reading ? 'rights.read' : 'rights.write')
        if (denied !== undefined) return denied
        const files = options.domainsFiles
        if (files === undefined) return respond(503, { error: 'les domaines ne sont pas tenus par cet espace (rôles hors fichier)', code: 'no-domains' })
        try {
          if (reading) {
            const catalog = await readCatalog(files.catalog)
            const held = await membersDomains(files.members)
            return respond(200, {
              domains: catalog.map(domain => ({
                ...domain, members: [...held].filter(([, mine]) => mine.domains.includes(domain.id)).map(([subject]) => subject).sort(),
              })),
              suggestions: SUGGESTED_DOMAINS.filter(suggested => !catalog.some(domain => domain.id === suggested.id)),
            })
          }
          if (request.method === 'POST' && path === '/domains') {
            const input = parseBody(request.body)
            return respond(201, { domains: await addDomain(files.catalog, { id: input.id, label: input.label }) })
          }
          const impact = /^\/domains\/([^/]+)\/impact$/.exec(path)
          if (request.method === 'GET' && impact !== null) {
            // How many company notes this domain gates, at the reader's own level (their role, the domain
            // assumed held): an admin does not count the notes kept for the owners (C on #195).
            const id = impact[1] ?? ''
            const base = options.memory?.ready()
            if (base === undefined) return respond(503, { error: MEMORY_UNAVAILABLE, code: 'memory-unavailable' })
            const table = await grants.grants()
            const readerRole = table.ok ? roleOf(table.grants, identity) : undefined
            const notes = await base.notes({ actor: identity, domains: [id], ...(readerRole === undefined ? {} : { role: readerRole }) }, { scope: 'company', limit: 500 })
            return respond(200, { notes: notes.filter(note => note.audience?.domains.includes(id)).length })
          }
          const removed = /^\/domains\/([^/]+)$/.exec(path)
          if (request.method === 'DELETE' && removed !== null) {
            return (await removeDomain(files.catalog, files.members, removed[1] ?? ''))
              ? respond(200, { removed: removed[1] })
              : respond(404, { error: `no domain ${removed[1] ?? ''}`, code: 'not-found' })
          }
          const member = /^\/members\/([^/]+)\/domains$/.exec(path)
          if (request.method === 'POST' && member !== null) {
            const input = parseBody(request.body)
            let subject: string
            try {
              subject = decodeURIComponent(member[1] ?? '')
            } catch {
              return respond(400, { error: DOMAINS_SENTENCES.invalid, code: 'invalid' })
            }
            const set = await setMemberDomains(files.members, files.catalog, subject, input.domains, input.version, async (who) => {
              const now = await grants.grants()
              return now.ok && roleOf(now.grants, who) !== undefined
            })
            return respond(200, { domains: set.domains, domainsVersion: set.version })
          }
          return respond(404, { error: `no route ${request.method} ${path}` })
        } catch (error) {
          return error instanceof DomainsRefusal ? domainsRefusal(error) : memoryRefusal(error, 'the domains')
        }
      }

      if (canonicalPath(request.path) === '/members/applied') {
        // Said by the gateway in its own name, once the members service applied a change:
        // journalled here, and what a person who leaves takes with them is removed. Every
        // spelling of the path lands here (canonicalPath, as the gateway compares it), and
        // only the gateway's own proof opens it: the secret it adds to every request it
        // relays proves nothing here. Believed only when the role table already says the same.
        if (!teamInstance || request.method !== 'POST') return respond(404, { error: 'not found' })
        if (!fromGatewayItself(request, options.identity.gatewaySecret, '/members/applied', identity, Date.now())) {
          return respond(403, { error: 'only the gateway says a change was applied', code: 'not-the-gateway' })
        }
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const input = parseBody(request.body)
        const subject = typeof input.subject === 'string' && isPlainAscii(input.subject) ? input.subject.trim().toLowerCase() : ''
        const before = asRole(input.before)
        const after = input.after === null ? undefined : asRole(input.after)
        if (subject === '' || (input.after !== null && after === undefined)) return respond(400, { error: 'subject and after are required', code: 'invalid-body' })
        const table = await grants.grants()
        if (!table.ok) return unreadableGrants(table.reason)
        if (roleOf(table.grants, subject) !== after) {
          return respond(409, { error: 'the role table does not say so: nothing journalled', code: 'not-applied' })
        }
        // Journalled and tidied by the members' changes follower (members/changes.ts), from the
        // ledger the members service writes: durably, tried again until done, never twice.
        // This call only hurries it; lost, the next pass finds the change all the same.
        if (options.memberChanges === undefined) {
          await service.recordRoleChange(identity, subject, { before, after, outcome: 'applied' })
          return respond(200, { recorded: true, followed: 'none' })
        }
        // `recorded` only once journalled and tidied; « pending »: the follower tries again.
        const followed = await options.memberChanges.follow({ subject })
        return respond(200, { recorded: followed === 'done', followed })
      }

      if (request.method === 'POST' && (path === '/members/grant' || path === '/members/revoke')) {
        const denied = await authorise(identity, 'rights.write')
        if (denied !== undefined) return denied
        const authority = options.authority
        if (authority === undefined) {
          return respond(503, { code: 'no-authority', error: 'this deployment has no team authority to write to' })
        }
        const input = parseBody(request.body)
        // Printable ASCII only, as for a proven identity: toLowerCase() folds a few
        // Unicode characters onto ASCII ones (the Kelvin sign becomes k).
        if (typeof input.subject === 'string' && input.subject.trim() !== '' && !isPlainAscii(input.subject)) {
          return respond(400, { error: 'subject must be a plain ASCII e-mail' })
        }
        const subject = typeof input.subject === 'string' ? input.subject.trim().toLowerCase() : ''
        if (subject === '') return respond(400, { error: 'subject is required' })
        const body: Record<string, unknown> = { subject }
        let next: 'viewer' | 'operator' | 'admin' | 'owner' | undefined
        if (path === '/members/grant') {
          if (input.role !== 'viewer' && input.role !== 'operator' && input.role !== 'admin' && input.role !== 'owner') {
            return respond(400, { error: 'role must be viewer, operator, admin or owner' })
          }
          next = input.role
          body.role = input.role
        }
        // Reading the table, checking and forwarding are one section, one change
        // at a time for the team: two owners removing each other at once would
        // otherwise each read two owners and leave none.
        return serialRoleChange(async () => {
          // The authority is called with this deployment's token, not the caller's:
          // who may change whose role is decided here, on the current table.
          const table = await grants.grants()
          if (!table.ok) return unreadableGrants(table.reason)
          const before = roleOf(table.grants, subject)
          const refusal = roleChangeRefusal(table.grants, identity, subject, next)
          if (refusal !== undefined) {
            await service.recordRoleChange(identity, subject, { before, after: next, outcome: `refused: ${refusal.reason}` })
            return respond(refusal.status, { error: refusal.reason, code: refusal.code })
          }
          let answer: { status: number; body: unknown }
          try {
            // The authority names its write routes /governance/grant and
            // /governance/revoke; the product exposes them under /members.
            const target = path === '/members/grant' ? '/governance/grant' : '/governance/revoke'
            const url = `${authority.baseUrl.replace(/\/$/, '')}${target}`
            // Bounded: changes wait in one line, so an authority that does not
            // answer must not hold every role change behind it.
            const response = await fetch(url, {
              method: 'POST',
              headers: { authorization: `Bearer ${authority.token}`, 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(authority.timeoutMs ?? AUTHORITY_TIMEOUT_MS),
            })
            answer = { status: response.status, body: await response.json().catch(() => ({})) }
          } catch (error) {
            const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
            await service.recordRoleChange(identity, subject, {
              before, after: next, outcome: timedOut ? 'not applied: authority did not answer in time' : 'not applied: authority unreachable',
            })
            return timedOut
              ? respond(504, { error: `the authority did not answer within ${(authority.timeoutMs ?? AUTHORITY_TIMEOUT_MS) / 1000} s: the role is unchanged` })
              : respond(502, { error: failure(error, 'authority unreachable: the role is unchanged', 'the role authority is unreachable') })
          }
          await service.recordRoleChange(identity, subject, {
            before,
            after: next,
            outcome: answer.status === 200 ? 'applied' : `not applied: authority answered ${answer.status}`,
          })
          // The authority's own answer is not relayed: its status, with the host's words.
          if (answer.status === 200) {
            // A member who leaves takes no connection with them, and leaves none behind (conception §2).
            if (next === undefined && options.connections !== undefined) {
              // Its whole folder goes, whatever its files hold; a failure is said to the operator and journalled.
              try {
                const removed = await options.connections.vault.removeMember(subject)
                if (removed > 0) await service.recordConnection(subject, '*', 'removed-with-member')
              } catch (error) {
                const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
                warnInternal(`mndt: the connections of a member who left could not be removed (${code}): remove their vault folder by hand`)
                await service.recordConnection(subject, '*', 'removal-failed')
              }
            }
            return respond(200, { applied: true, subject, role: next })
          }
          warnInternal(`mndt: the role authority answered ${answer.status}: ${JSON.stringify(answer.body).slice(0, 300)}`)
          return respond(answer.status, { error: 'the authority refused the change: the role is unchanged', code: 'authority-refused' })
        })
      }

      if (request.method === 'GET' && path === '/models') {
        // The models an agent may be given, for the agent form: the priced routes only.
        return respond(200, { models: options.models === undefined ? [] : await options.models() })
      }

      if (request.method === 'GET' && path === '/connectors') {
        const mounted = options.connectors === undefined ? [] : await options.connectors()
        // Whether the space has a memory base: the approvals connector offers the memory's cards then alone.
        // Whether its members connect their own accounts: the approvals connector offers propose_connection then alone.
        return respond(200, { connectors: mounted, memory: options.memory !== undefined, connections: options.connections !== undefined })
      }

      if (path === '/agents' || path.startsWith('/agents/') || path === '/channels' || path.startsWith('/channels/')) {
        const answered = await conversationRoute(request, path, identity)
        if (answered !== undefined) return answered
      }

      if (request.method === 'GET' && path === '/events') {
        // The journal of what happened, each line only where its subject is readable.
        const reader = await readerOf(identity)
        const snapshot = await service.snapshot()
        const limit = Number(request.query?.limit ?? 100)
        const events = snapshot.events.filter(event => canReadEvent(reader, event, snapshot))
          .map(event => servedEvent(reader, event, snapshot))
        return respond(200, { events: events.slice(-(Number.isFinite(limit) && limit > 0 ? limit : 100)) })
      }

      return respond(404, { error: `no route ${request.method} ${path}` })
    } catch (error) {
      // A refusal of the host is the caller's: said, with its words. Anything
      // else is ours: « internal error », its detail in the operator's log.
      if (!isRefusal(error)) return respond(500, { error: failure(error, 'internal error', `internal error on ${request.method} ${request.path}`) })
      const reason = failure(error, 'internal error', `internal error on ${request.method} ${request.path}`)
      const client = /needs|unknown|already|only|cannot|does not/.test(reason)
      return respond(client ? 409 : 400, { error: reason })
    }
  }
}

/**
 * @param body - an answer's body. @returns it without any `sessionId` field, at any depth
 * (turns, missions, lists of them): plumbing of who may open the shell, not a judgement.
 */
function withoutSessions(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(withoutSessions)
  if (typeof body !== 'object' || body === null) return body
  const kept = Object.entries(body).filter(([key]) => key !== 'sessionId')
  return Object.fromEntries(kept.map(([key, value]) => [key, withoutSessions(value)]))
}

/** A route's served fields: each a scalar kept when of its type, or a list of rows kept field by field. */
type MachineFields = Readonly<Record<string, 'string' | 'number' | 'boolean' | Readonly<Record<string, 'string' | 'number' | 'boolean'>>>>

/**
 * What each machine route serves of a success: what the page reads (face.ts
 * MachineShot, BrowserAnswer), nothing else. A start serves no host and no
 * token: they stay in the host, which acts with them.
 */
/** The most computers the page announces when the sidecar does not say (MNDT_MACHINE_MAX, default 4). */
export const MACHINE_MAX = 4
/** The longest a call of « Mon ordinateur » to the sidecar may take, a start included (its docker run is bounded at 60 s). */
const MACHINE_CALL_MS = 90_000

/** The fields of one action a turn sends its actor's computer (browser, desktop or terminal). */
const MACHINE_OPERATION_FIELDS = ['op', 'url', 'selector', 'text', 'key', 'x', 'y', 'full', 'command', 'timeoutSeconds'] as const
const MACHINE_STATES = ['stopped', 'starting', 'running', 'stopping'] as const

/**
 * @param body - the sidecar's answer about one computer.
 * @returns what is served of it: its state and its times, nothing else.
 */
function servedMachine(body: Record<string, unknown>): Record<string, unknown> {
  const state = MACHINE_STATES.find(candidate => candidate === body.state) ?? 'stopped'
  const time = (value: unknown): string | undefined => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : undefined)
  const startedAt = time(body.startedAt)
  const lastUsedAt = time(body.lastUsedAt)
  const stopsAt = time(body.stopsAt)
  return {
    state,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
    ...(stopsAt === undefined ? {} : { stopsAt }),
  }
}

/** Why a task was not launched by hand, in the host's words. */
const LAUNCH_REFUSED: Readonly<Record<Exclude<LaunchRefusal, 'gone'>, string>> = {
  'schedule-running': 'un passage de cette tâche est déjà en cours',
  'agent-busy': 'son agent est déjà occupé par une autre tâche : réessaie dans un instant',
  'agent-retired': 'l’agent de cette tâche a été retiré',
  'agent-left': 'l’agent de cette tâche n’est plus dans sa destination',
  'requester-left': 'la personne pour qui cette tâche agit n’a plus les droits nécessaires',
  'ceiling-reached': 'le plafond mensuel de son agent ne couvre pas ce passage, ou son modèle n’a pas de prix',
  'in-flight': 'une autre demande de cet agent est en cours et peut atteindre son plafond : réessaie quand elle aura fini',
  'grants-unreadable': 'la table des rôles est illisible',
  'route-unreachable': ROUTE_UNREACHABLE,
  'policy-unreadable': 'la politique des modèles de l’espace ne se lit pas',
}

/** @param value - the sidecar's capacity. @returns it, when well formed. */
function servedCapacity(value: unknown): { used: number; max: number } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { used, max } = value as { used?: unknown; max?: unknown }
  return Number.isInteger(used) && Number.isInteger(max) ? { used: used as number, max: max as number } : undefined
}

export const MACHINE_FIELDS = {
  SESSIONS: { sessions: { name: 'string', status: 'string' } },
  STARTED: { ok: 'boolean' },
  ACTED: { ok: 'boolean', png: 'string', text: 'string', url: 'string', title: 'string' },
  STOPPED: { ok: 'boolean' },
  CAPTURED: { ok: 'boolean', bytes: 'number', seconds: 'number', png: 'string' },
  /** An action on a member's computer (« Mon ordinateur »): the page, the capture, the command's result. */
  COMPUTER: {
    png: 'string', text: 'string', url: 'string', title: 'string',
    exitCode: 'number', timedOut: 'boolean', stdout: 'string', stderr: 'string', truncated: 'boolean',
  },
} as const satisfies Readonly<Record<string, MachineFields>>

/** The longest text of a computer's answer the connector relays (a page, a stream). */
export const MAX_COMPUTER_TEXT = 16_000
/** The largest capture it relays, base64 characters (about 6 MB of PNG). */
export const MAX_COMPUTER_PNG = 8_000_000

/**
 * @param body - a computer's answer.
 * @returns it with each text clipped (and said truncated), and a capture too large left out.
 */
export function boundedComputer(body: Record<string, unknown>): Record<string, unknown> {
  const bounded: Record<string, unknown> = { ...body }
  for (const field of ['text', 'stdout', 'stderr']) {
    const value = bounded[field]
    if (typeof value === 'string' && value.length > MAX_COMPUTER_TEXT) {
      bounded[field] = value.slice(0, MAX_COMPUTER_TEXT)
      bounded.truncated = true
    }
  }
  if (typeof bounded.png === 'string' && bounded.png.length > MAX_COMPUTER_PNG) delete bounded.png
  return bounded
}

/**
 * @param body - a successful answer of the machine service.
 * @param fields - the route's list.
 * @returns only those fields, of their type: the result asked for, never another
 * field of the service (a host, a token, a detail).
 */
export function machinePayload(body: Record<string, unknown>, fields: MachineFields): Record<string, unknown> {
  const kept: Record<string, unknown> = {}
  for (const [name, type] of Object.entries(fields)) {
    const value = body[name]
    if (typeof type === 'string') {
      if (typeof value === type) kept[name] = value
      continue
    }
    if (!Array.isArray(value)) continue
    kept[name] = value.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null)
      .map(row => Object.fromEntries(Object.entries(type)
        .filter(([field, kind]) => typeof row[field] === kind)
        .map(([field]) => [field, row[field]])))
  }
  return kept
}

/** The longest page title served: plain text, one line. */
export const MAX_SERVED_TITLE = 200

/**
 * @param host - a URL's host name (IPv6 between brackets as the URL gives it).
 * @returns whether it names this machine or a private network: never served
 * as the address of a visited page (it may be the agent itself, or a service
 * behind it).
 */
function internalHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1' || name === '0.0.0.0' || name === '') return true
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(name)
  if (v4 !== null) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
  }
  // IPv6: unique local (fc00::/7), link-local (fe80::/10), an IPv4 mapped one.
  if (name.includes(':')) return /^f[cd]/.test(name) || /^fe[89ab]/.test(name) || /^::ffff:/.test(name)
  return false
}

/**
 * An action's result as served: the visited page's address without its query
 * nor its fragment, omitted when it names an internal host or the agent itself;
 * its title as plain text, one line, MAX_SERVED_TITLE characters at most.
 * @param payload - the fields of the route's list.
 * @param agentHost - the agent's own host, when known.
 * @returns what is served.
 */
export function servedAction(payload: Record<string, unknown>, agentHost?: string): Record<string, unknown> {
  const { url, title, ...rest } = payload
  const served: Record<string, unknown> = { ...rest }
  if (typeof url === 'string') {
    try {
      const parsed = new URL(url)
      const own = agentHost !== undefined && agentHost !== '' && parsed.hostname.toLowerCase() === agentHost.toLowerCase()
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !internalHost(parsed.hostname) && !own && parsed.username === '' && parsed.password === '') {
        served.url = `${parsed.origin}${parsed.pathname}`
      }
    } catch {
      // Not an address: not served.
    }
  }
  if (typeof title === 'string') {
    const plain = title.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
    if (plain !== '') served.title = [...plain].slice(0, MAX_SERVED_TITLE).join('')
  }
  return served
}

/**
 * @param state - the state.
 * @param scheduleId - a task.
 * @param now - the moment.
 * @param timeZone - the instance's zone: its month.
 * @returns what the task's runs published this month cost, in euros.
 */
export function scheduleSpentThisMonth(state: WorkbenchState, scheduleId: string, now: Date, timeZone: string): number {
  const month = (date: Date): string => {
    const wall = wallClock(date, timeZone)
    return `${wall.year}-${wall.month}`
  }
  const current = month(now)
  let eur = 0
  for (const message of state.messages ?? []) {
    const run = message.mission
    if (run?.kind === 'scheduled' && run.scheduleId === scheduleId && run.eur !== undefined && month(new Date(message.createdAt)) === current) eur += run.eur
  }
  return Math.round(eur * 1_000_000) / 1_000_000
}

/** What a member reads of a role table that cannot be read: its file and its error stay in the operator's log. */
export const GRANTS_UNREADABLE = 'la table des rôles est illisible'

/**
 * @param reader - who reads.
 * @param snapshot - the state.
 * @returns the last event this reader may read, as served to them.
 */
function servedLast(reader: Reader, snapshot: WorkbenchState): WorkbenchEvent | undefined {
  const found = snapshot.events.findLast(event => canReadEvent(reader, event, snapshot))
  return found === undefined ? undefined : servedEvent(reader, found, snapshot)
}

/**
 * @param code - a skill refusal's code.
 * @returns its one HTTP status, on every route: 404 for a skill not in the
 * library, 409 for a conflict with what is written (the ceiling of three, a
 * moved version, a name taken), 400 for a malformed request.
 */
function skillRefusalStatus(code: string): number {
  if (code === 'unknown-skill') return 404
  if (code === 'too-many-skills' || code === 'skill-changed' || code === 'skill-exists') return 409
  return 400
}

/**
 * Parse a JSON body.
 * @param body - raw text.
 * @returns the object, or an empty one when there is nothing to parse.
 */
function parseBody(body?: string): Record<string, unknown> {
  if (body === undefined || body.trim() === '') return {}
  const parsed: unknown = JSON.parse(body)
  return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
}

/** What starting the server needs. */
export interface MndtListenOptions extends MndtApiOptions {
  readonly port: number
  readonly host?: string
}

/** A request of a run that ended (a connector's call left in flight): refused, never filed. */
const RUN_ENDED = { error: 'ce tour est terminé : sa demande n’est plus reçue', code: 'run-ended' } as const

/**
 * @param headers - a request's headers.
 * @returns whether it names a run token (x-mndt-run-token, sent by the connectors with
 * the run they read once per call) that is not the running run's, or that belongs to
 * another run than the one it names (x-mndt-run); or that names a run without a token
 * while a run is published. Neither named (a screen: the gateway drops both): false.
 */
async function runEnded(headers: Headers | undefined): Promise<boolean> {
  const token = headers?.['x-mndt-run-token']
  // A connector names a run (x-mndt-run) without its token while a run runs: an older
  // copy of the approvals connector (create-tenant.sh not run). Refused, never filed.
  if (token === undefined) return headers?.['x-mndt-run'] !== undefined && (await readActor()) !== undefined
  const running = await runOfToken(token)
  if (running === undefined) return true
  const run = headers?.['x-mndt-run']
  return run !== undefined && run !== running.missionId
}

/** What a body too long is answered (413), here and by the message route. */
const MESSAGE_TOO_LONG = { error: 'message trop long', code: 'message-too-long' } as const

/**
 * The largest request body read, in bytes: the gateway's own bound (deploy/gateway/server.mjs,
 * MAX_BODY), so nothing it lets through is refused here. The largest body a page sends is a
 * message of 64 Ki code units (MAX_MASKED_LENGTH), 384 KiB when each is escaped (\uXXXX).
 * The gateway's 20 MiB are for a deposit route this API does not have.
 */
export const MAX_REQUEST_BYTES = 1024 * 1024

/**
 * Read a request's body: whole bytes first, decoded once, so a character split between two
 * chunks stays itself.
 * @param request - the incoming request.
 * @returns the body; `too-large` as soon as it passes MAX_REQUEST_BYTES, declared or not (the
 * rest is read and dropped, so the caller gets its answer); `gone` when the caller left before
 * its end (never a rejection: nothing would catch it, and the process stops on one).
 */
function readBody(request: IncomingMessage): Promise<{ readonly text: string } | 'too-large' | 'gone'> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) {
        chunks.length = 0
        resolve('too-large')
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => { resolve({ text: Buffer.concat(chunks).toString('utf8') }) })
    request.on('error', () => { resolve('gone') })
    request.on('close', () => { resolve('gone') })
  })
}

/**
 * Put the handler on the network.
 * @param options - handler options plus bind address.
 * @returns the listening server.
 */
export function startMndtApi(options: MndtListenOptions): Server {
  const handle = createMndtApi(options)
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const body = request.method === 'POST' ? await readBody(request) : undefined
      if (body === 'gone') return
      if (body === 'too-large') {
        // The message route's own answer: a page already says it in its language.
        response.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify(MESSAGE_TOO_LONG))
        return
      }
      const result = await handle({
        method: request.method ?? 'GET',
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        ...(request.headers.authorization === undefined ? {} : { authorization: request.headers.authorization }),
        headers: Object.fromEntries(
          Object.entries(request.headers).map(([name, value]) => [name, Array.isArray(value) ? value[0] : value]),
        ),
        ...(body === undefined ? {} : { body: body.text }),
      })
      if (result.file !== undefined) {
        response.writeHead(result.status, {
          'content-type': result.file.contentType,
          'x-content-type-options': 'nosniff',
          // The page names its assets by content hash: they never change; the page itself is always re-read.
          'cache-control': result.file.private === true ? 'private, no-store' : result.file.contentType.startsWith('text/html') ? 'no-cache' : 'public, max-age=31536000, immutable',
        })
        response.end(result.file.data)
        return
      }
      response.writeHead(result.status, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify(result.body))
    })()
  }).listen(options.port, options.host ?? '127.0.0.1')
}

/** @param event - a product event. @returns one line for a log. */
export function eventLine(event: WorkbenchEvent): string {
  return `${event.at} ${event.actor} ${event.action} ${event.subject}`
}

/** @param brief - a produced brief. @returns its title. */
export function briefTitle(brief: Brief): string {
  return brief.title
}
