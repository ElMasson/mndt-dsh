/**
 * The space's connectors, as an owner or an admin sets them up: added, given a key,
 * probed, decided tool by tool, removed.
 *
 * Nothing here gives a tool to an agent: mounting a connector in a turn is not built yet,
 * so every answer says `mounted: false`, and no route a member reads names a connector.
 * A key goes to the vault under `space:<id>`, sealed with the address it was given for,
 * and is only read back for a probe of that address.
 */
import { CONNECTIONS, keyShape } from '../connections/index.ts'
import type { ConnectionVault } from '../connections/index.ts'
import { VaultDamaged, VaultUnavailable } from '../connections/index.ts'
import { freeSlug, slugOf } from '../core/index.ts'
import type { WorkbenchService } from '../core/index.ts'
import { ALWAYS_SERVERS } from '../tool-policy.ts'
import { OFFERED, offeredEntry } from './catalog.ts'
import type { OfferedConnector } from './catalog.ts'
import type { ToolClassifier } from './classify.ts'
import { checkedUrl, hostOf, publicAddressOf, systemResolve } from './host-guard.ts'
import type { Resolve } from './host-guard.ts'
import type { BlockList } from 'node:net'
import type { ToolsProbe } from './probe.ts'
import { ConnectorRefusal } from './types.ts'
import type { ConnectorAuth, ConnectorScope, ConnectorState, SpaceConnector, SpaceConnectorTool, ToolMode } from './types.ts'

const MAX_LABEL = 60

/**
 * Names no added connector may take: the deployment's own servers (deploy/connectors/catalog.json,
 * the facts), and every name a member's own connection is kept under. An address typed by an
 * admin that took the name `lemlist` would be handed the members' Lemlist keys.
 */
export const RESERVED_IDS: ReadonlySet<string> = new Set([
  ...ALWAYS_SERVERS, 'machine', 'dolibarr', 'swing', 'facts', 'workbench-facts',
  ...CONNECTIONS.map(entry => entry.connector), ...OFFERED.map(entry => entry.entry),
])

/** Headers a key may not travel in: those that frame the request or name its target. */
const FRAMING_HEADERS: ReadonlySet<string> = new Set([
  'host', 'connection', 'content-length', 'content-type', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'expect', 'accept',
  'keep-alive', 'proxy-authorization', 'proxy-connection', 'mcp-session-id', 'mcp-protocol-version', 'user-agent',
])

/** One connector as the routes serve it. */
export interface ServedConnector extends Omit<SpaceConnector, 'state' | 'tools'> {
  readonly state: ConnectorState
  readonly tools: readonly { readonly name: string; readonly mode: ToolMode }[]
  /** Whether the space's key is in the vault (never the key). */
  readonly keySet: boolean
  /** Whether the agents can call it: never, until mounting is built. */
  readonly mounted: false
}

/** One tool, as a probe answers it: to be decided on. */
export interface ProbedTool {
  readonly name: string
  readonly description: string
  readonly mode: ToolMode
  /** What the model proposes; absent when it did not class it. */
  readonly suggested?: 'read' | 'write'
  /** Its definition is no longer the one decided on: `off` again. */
  readonly changed?: true
}

/** What Administration → Connecteurs shows. */
export interface ConnectorsList {
  readonly catalog: readonly OfferedConnector[]
  readonly connectors: readonly ServedConnector[]
  /** Whether a key can be kept now. */
  readonly vaultUsable: boolean
}

/** A probe's answer. */
export interface ProbedConnector {
  readonly connector: ServedConnector
  readonly tools: readonly ProbedTool[]
  /** Tools the server lists that cannot be offered (their name). */
  readonly ignored: number
}

/** What the connectors' administration needs. */
export interface ConnectorsAdminOptions {
  readonly service: Pick<WorkbenchService, 'spaceConnectors' | 'changeSpaceConnectors'>
  /** Absent: no key can be kept nor read (vault-unavailable), the rest works. */
  readonly vault?: ConnectionVault
  readonly probe: ToolsProbe
  readonly classify: ToolClassifier
  readonly resolve?: Resolve
  /** The instance's own addresses. */
  readonly denied?: BlockList
  /** The servers the deployment mounts now, whose names are taken. */
  readonly mounted?: () => Promise<readonly string[]>
}

/** @param connector - one. @returns its address: the code's for an entry of the list, else the one typed. */
function urlOf(connector: Pick<SpaceConnector, 'source'>): string {
  if (connector.source.kind === 'remote') return connector.source.url
  const entry = offeredEntry(connector.source.entry)
  if (entry === undefined) throw new ConnectorRefusal('unknown-entry')
  return entry.url
}

/** @param id - a connector. @returns the vault's name for the space's account of it. */
export function spaceMember(id: string): string {
  return `space:${id}`
}

/** @param value - a label asked. @returns it on one line, trimmed. */
function labelOf(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : ''
  if (label === '' || label.length > MAX_LABEL || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(label)) throw new ConnectorRefusal('invalid-input')
  return label
}

/** @param value - a scope asked. @returns it. */
function scopeOf(value: unknown): ConnectorScope {
  if (value !== 'team' && value !== 'personal') throw new ConnectorRefusal('invalid-input')
  return value
}

/** @param value - the authentication asked for a typed address (a Bearer key by default). @returns it. */
function authOf(value: unknown): ConnectorAuth {
  if (value === undefined) return { kind: 'key', header: 'Authorization' }
  const { kind, header } = (typeof value === 'object' && value !== null ? value : {}) as { kind?: unknown; header?: unknown }
  if (kind === 'none' || kind === 'oauth') return { kind }
  if (kind !== 'key' || typeof header !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(header) || FRAMING_HEADERS.has(header.toLowerCase())) {
    throw new ConnectorRefusal('invalid-input')
  }
  return { kind, header }
}

/** @param connector - one. @returns whether it may be `ready`: probed with its current authentication, one tool chosen. */
function mayBeReady(connector: Pick<SpaceConnector, 'probedAt' | 'tools'>): boolean {
  return connector.probedAt !== undefined && connector.tools.some(tool => tool.mode !== 'off')
}

/** @param connector - one. @returns it as never probed: a draft again (its decisions are kept). */
function unprobed(connector: SpaceConnector): SpaceConnector {
  const { probedAt: _probed, ...rest } = connector
  return { ...rest, state: connector.state === 'disabled' ? 'disabled' : 'draft' }
}

/** The space's connectors, for those who administer its rights. */
export class ConnectorsAdmin {
  readonly #options: ConnectorsAdminOptions
  readonly #resolve: Resolve
  /** What is under way, by connector: one change at a time. */
  readonly #busy = new Map<string, 'changing' | 'probing'>()

  /** @param options - the state, the vault, the probe, the classifier. */
  constructor(options: ConnectorsAdminOptions) {
    this.#options = options
    this.#resolve = options.resolve ?? systemResolve
  }

  /** @returns the list offered, and the space's connectors. */
  async list(): Promise<ConnectorsList> {
    const connectors = await this.#options.service.spaceConnectors()
    return {
      catalog: OFFERED,
      connectors: await Promise.all(connectors.map(connector => this.#served(connector))),
      vaultUsable: this.#options.vault?.usable() === true,
    }
  }

  /**
   * Add a connector, as a draft.
   * @param input - source, scope, label, and for a typed address its authentication. @param actor - who adds it.
   * @returns the connector.
   */
  async create(input: Readonly<Record<string, unknown>>, actor: string): Promise<ServedConnector> {
    const source = (typeof input.source === 'object' && input.source !== null ? input.source : {}) as { kind?: unknown; entry?: unknown; url?: unknown }
    let wanted: Pick<SpaceConnector, 'label' | 'source' | 'auth' | 'scope'> & { readonly entry?: string; readonly host: string }
    if (source.kind === 'catalog') {
      const entry = offeredEntry(source.entry)
      if (entry === undefined) throw new ConnectorRefusal('unknown-entry')
      wanted = {
        entry: entry.entry, host: hostOf(entry.url), source: { kind: 'catalog', entry: entry.entry }, auth: entry.auth,
        label: input.label === undefined ? entry.label : labelOf(input.label),
        scope: input.scope === undefined ? entry.scope : scopeOf(input.scope),
      }
    } else if (source.kind === 'remote') {
      const url = checkedUrl(source.url)
      const host = hostOf(url)
      wanted = {
        host, source: { kind: 'remote', url }, auth: authOf(input.auth),
        label: input.label === undefined ? host.slice(0, MAX_LABEL) : labelOf(input.label), scope: scopeOf(input.scope),
      }
      await publicAddressOf(host, this.#resolve, this.#options.denied)
    } else throw new ConnectorRefusal('invalid-input')
    const mounted = await this.#options.mounted?.() ?? []
    const created = await this.#options.service.changeSpaceConnectors(actor, async (connectors, at) => {
      const taken = new Set([...connectors.map(connector => connector.id), ...mounted])
      if (wanted.entry !== undefined && taken.has(wanted.entry)) throw new ConnectorRefusal('connector-exists')
      const slug = slugOf(wanted.label)
      const id = wanted.entry ?? freeSlug(/^[a-z]/.test(slug) ? slug : `c-${slug}`.slice(0, 32).replace(/-+$/, ''), new Set([...taken, ...RESERVED_IDS]))
      // A key left under this name (a state restored from a backup) is another connector's: never this one's.
      await this.#options.vault?.remove(spaceMember(id), id)
      const connector: SpaceConnector = {
        id, label: wanted.label, source: wanted.source, auth: wanted.auth, scope: wanted.scope,
        tools: [], egress: [wanted.host], state: 'draft', version: 1, createdBy: actor, createdAt: at, updatedAt: at,
      }
      return { connectors: [...connectors, connector], value: connector, action: 'connector.created', subject: id, detail: wanted.host }
    })
    return await this.#served(created)
  }

  /**
   * Keep the space's key for a connector, replacing any previous one: it is to be probed again.
   * @param id - the connector. @param input - `{ key }`, or `{ oauth: 'start' }` (not available yet). @param actor - who gives it.
   * @returns the connector.
   */
  async authenticate(id: string, input: Readonly<Record<string, unknown>>, actor: string): Promise<ServedConnector> {
    return await this.#alone(id, 'changing', async (connector) => {
      if (connector.auth.kind === 'oauth' || input.oauth !== undefined) throw new ConnectorRefusal('oauth-unavailable')
      // A member's own key is given by that member, on their own page.
      if (connector.auth.kind !== 'key' || connector.scope !== 'team') throw new ConnectorRefusal('invalid-input')
      const key = keyShape(input.key)
      if (key === undefined) throw new ConnectorRefusal('key-rejected')
      const vault = this.#usableVault()
      // The address is sealed with the key: it opens for that address alone.
      await vault.put(spaceMember(id), id, key, { account: urlOf(connector) })
      return await this.#served(await this.#change(id, actor, 'connector.key-set', unprobed))
    })
  }

  /**
   * List a connector's tools with its key. New and redefined tools are `off`.
   * @param id - the connector. @param actor - who asks: their own account for a personal connector.
   * @returns the connector, its tools to decide on, and how many could not be offered.
   */
  async probe(id: string, actor: string): Promise<ProbedConnector> {
    return await this.#alone(id, 'probing', async (connector) => {
      const url = urlOf(connector)
      const secret = await this.#secretFor(connector, url, actor)
      const auth = connector.auth
      let found
      try {
        found = await this.#options.probe({
          url,
          ...(secret === undefined || auth.kind !== 'key'
            ? {}
            : { secret, header: { name: auth.header, value: auth.header.toLowerCase() === 'authorization' ? `Bearer ${secret}` : secret } }),
        })
      } catch (error) {
        if (!(error instanceof ConnectorRefusal)) throw error
        await this.#change(id, actor, 'connector.probe-failed', current => ({ ...unprobed(current), state: current.state === 'disabled' ? 'disabled' : 'failed' }), error.reason ?? error.code)
        throw error
      }
      const suggestions = await this.#options.classify(found.tools)
      const decided = new Map(connector.tools.map(tool => [tool.name, tool]))
      const tools: SpaceConnectorTool[] = found.tools.map(({ name, digest }) => {
        const before = decided.get(name)
        return { name, digest, mode: before?.digest === digest ? before.mode : 'off' }
      })
      const probedAt = new Date().toISOString()
      const written = await this.#change(id, actor, 'connector.probed', (current) => {
        const next = { ...current, tools, probedAt }
        // Still ready only when a chosen tool is left as it was decided.
        return { ...next, state: current.state === 'disabled' ? 'disabled' : current.state === 'ready' && mayBeReady(next) ? 'ready' : 'draft' }
      }, `${tools.length} tools`)
      return {
        // The probe is done: its outcome, not « probing ».
        connector: { ...await this.#served(written), state: written.state },
        tools: found.tools.map(({ name, description, digest }, index) => {
          const suggested = suggestions.get(name)
          const before = decided.get(name)
          return {
            name, description, mode: tools[index]?.mode ?? 'off',
            ...(suggested === undefined ? {} : { suggested }),
            ...(before !== undefined && before.digest !== digest ? { changed: true as const } : {}),
          }
        }),
        ignored: found.ignored,
      }
    })
  }

  /**
   * Change a connector from the version read: its tools' modes, its label, its scope, whether it is used.
   * @param id - the connector. @param input - baseVersion and what changes. @param actor - who decides.
   * @returns the connector.
   */
  async update(id: string, input: Readonly<Record<string, unknown>>, actor: string): Promise<ServedConnector> {
    const { baseVersion, tools, label, scope, state, ...unknown } = input
    if (!Number.isInteger(baseVersion) || Object.keys(unknown).length > 0 || (state !== undefined && state !== 'ready' && state !== 'disabled')) {
      throw new ConnectorRefusal('invalid-input')
    }
    const wantedLabel = label === undefined ? undefined : labelOf(label)
    const wantedScope = scope === undefined ? undefined : scopeOf(scope)
    const modes = tools === undefined ? new Map<string, ToolMode>() : modesOf(tools)
    return await this.#alone(id, 'changing', async (read) => {
      if (read.version !== baseVersion) throw new ConnectorRefusal('connector-changed')
      const apply = (current: SpaceConnector): SpaceConnector => {
        if ([...modes.keys()].some(name => !current.tools.some(tool => tool.name === name))) throw new ConnectorRefusal('invalid-input')
        let next: SpaceConnector = {
          ...current, label: wantedLabel ?? current.label,
          tools: current.tools.map(tool => ({ ...tool, mode: modes.get(tool.name) ?? tool.mode })),
        }
        // Another scope is another account: what was listed with the first says nothing of it.
        if (wantedScope !== undefined && wantedScope !== current.scope) next = unprobed({ ...next, scope: wantedScope })
        if (state === 'disabled') return { ...next, state }
        if (state === 'ready') {
          if (!mayBeReady(next)) throw new ConnectorRefusal('not-ready')
          return { ...next, state }
        }
        return next.state === 'ready' && !mayBeReady(next) ? { ...next, state: 'draft' } : next
      }
      // Refused before anything is touched; then the space's key goes, when the scope leaves it.
      apply(read)
      if (wantedScope === 'personal' && read.scope === 'team') await this.#options.vault?.remove(spaceMember(id), id)
      return await this.#served(await this.#change(id, actor, 'connector.updated', apply))
    })
  }

  /** Remove a connector: its key, then its row and its name on the channels and agents. @param id - it. @param actor - who removes it. */
  async remove(id: string, actor: string): Promise<void> {
    await this.#alone(id, 'changing', async () => {
      // Needs no vault key: a closed vault never keeps a connector from being removed.
      await this.#options.vault?.remove(spaceMember(id), id)
      const mounted = await this.#options.mounted?.() ?? []
      await this.#options.service.changeSpaceConnectors(actor, connectors => ({
        connectors: connectors.filter(connector => connector.id !== id), value: undefined, action: 'connector.deleted', subject: id,
        // The deployment may have mounted a server of that name since: its attachments stay.
        detach: !mounted.includes(id),
      }))
    })
  }

  /** @returns the vault, when it can seal and open now. */
  #usableVault(): ConnectionVault {
    const vault = this.#options.vault
    if (vault === undefined || !vault.usable()) throw new ConnectorRefusal('vault-unavailable')
    return vault
  }

  /** @returns the key a probe sends: the space's, sealed for this very address, or the asker's own; none for an open server. */
  async #secretFor(connector: SpaceConnector, url: string, actor: string): Promise<string | undefined> {
    if (connector.auth.kind === 'none') return undefined
    if (connector.auth.kind === 'oauth') throw new ConnectorRefusal('oauth-unavailable')
    const vault = this.#usableVault()
    const member = connector.scope === 'team' ? spaceMember(connector.id) : actor
    try {
      const secret = await vault.secret(member, connector.id)
      const sealedFor = (await vault.connectionsOf(member)).get(connector.id)?.account
      // A typed address, and the space's own key, only ever get the key sealed for them; a member's own
      // key of a listed tool (« Mes connecteurs ») goes to the code's address for it.
      const bound = connector.scope === 'team' || connector.source.kind === 'remote'
      if (secret === undefined || (bound && sealedFor !== url)) throw new ConnectorRefusal('key-missing')
      return secret
    } catch (error) {
      if (error instanceof VaultUnavailable) throw new ConnectorRefusal('vault-unavailable')
      if (error instanceof VaultDamaged) throw new ConnectorRefusal('key-missing')
      throw error
    }
  }

  /**
   * Run one change of a connector alone.
   * @param id - it. @param what - served as its state while a probe runs. @param work - the change.
   */
  async #alone<T>(id: string, what: 'changing' | 'probing', work: (connector: SpaceConnector) => Promise<T>): Promise<T> {
    if (this.#busy.has(id)) throw new ConnectorRefusal('connector-busy')
    this.#busy.set(id, what)
    try {
      const connector = (await this.#options.service.spaceConnectors()).find(candidate => candidate.id === id)
      if (connector === undefined) throw new ConnectorRefusal('unknown-connector')
      return await work(connector)
    } catch (error) {
      throw error instanceof VaultUnavailable ? new ConnectorRefusal('vault-unavailable') : error
    } finally {
      this.#busy.delete(id)
    }
  }

  /** Write one connector's change, its version moved. */
  async #change(
    id: string, actor: string, action: string, apply: (connector: SpaceConnector) => SpaceConnector, detail?: string,
  ): Promise<SpaceConnector> {
    return await this.#options.service.changeSpaceConnectors(actor, (connectors, at) => {
      const current = connectors.find(connector => connector.id === id)
      if (current === undefined) throw new ConnectorRefusal('unknown-connector')
      const next = { ...apply(current), version: current.version + 1, updatedAt: at }
      return {
        connectors: connectors.map(connector => (connector.id === id ? next : connector)), value: next, action, subject: id,
        ...(detail === undefined ? {} : { detail }),
      }
    })
  }

  /** @param connector - one. @returns it as served: no fingerprint, no secret. */
  async #served(connector: SpaceConnector): Promise<ServedConnector> {
    // A vault folder that cannot be read says « no key », never breaks the list.
    const held = await this.#options.vault?.connectionsOf(spaceMember(connector.id)).catch(() => undefined)
    const record = held?.get(connector.id)
    return {
      ...connector,
      state: this.#busy.get(connector.id) === 'probing' ? 'probing' : connector.state,
      tools: connector.tools.map(({ name, mode }) => ({ name, mode })),
      keySet: record !== undefined && record.damaged !== true,
      mounted: false,
    }
  }
}

/** @param value - the tools of a change. @returns the mode asked for each. */
function modesOf(value: unknown): Map<string, ToolMode> {
  if (!Array.isArray(value)) throw new ConnectorRefusal('invalid-input')
  const modes = new Map<string, ToolMode>()
  for (const row of value as unknown[]) {
    const { name, mode } = (typeof row === 'object' && row !== null ? row : {}) as { name?: unknown; mode?: unknown }
    if (typeof name !== 'string' || modes.has(name) || (mode !== 'read' && mode !== 'write' && mode !== 'off')) throw new ConnectorRefusal('invalid-input')
    modes.set(name, mode)
  }
  return modes
}
