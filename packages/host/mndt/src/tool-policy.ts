/**
 * What an agent of the team may call: one allow-list, data in one place, and
 * everything it does not name is refused.
 *
 * A turn of a channel reaches the MCP servers its channel allows and the
 * approvals server (asking for a card is never an action), and of each server
 * the tools its own list opens (open-tools.ts). Nothing else: no
 * shell, no file, no web, no subagent, no MCP resource browsing, no change of
 * working directory. Those tools come from the engine's default composition
 * and would follow it silently if the rule were a deny-list.
 *
 * Where it applies: the model is called by the workflow CHILD of the agent a
 * turn creates, and an agent's scope does not inherit its parent agent's (its
 * scope parent is its preset generation). A restriction or a guard set on the
 * turn's agent would therefore never reach the child. The policy is scoped to
 * the turn's session lineage instead: a guard on the host context refuses, for
 * any agent whose session is the turn's or descends from it, whatever the
 * policy does not name; and every agent of that lineage, the child included,
 * gets the same `restrict({ allow })` when it is created. The guard is the
 * boundary; hiding keeps the model from asking.
 * @module
 */

import { personalRefusal } from './personal-sources.ts'

/** The servers every agent of the team may reach. */
export const ALWAYS_SERVERS: readonly string[] = ['approvals']

/**
 * Tools outside MCP an agent of the team may call, by exact name. Empty on
 * purpose: adding one here is a decision, reviewed as such.
 */
export const ALLOWED_TOOLS: readonly string[] = []

/**
 * What a refused call answers, whatever was asked: the agent can repeat it, and
 * it promises nothing. The tool's name stays in the run's trace.
 */
export const ACTION_CLOSED = 'Je ne peux pas faire cette action depuis mndt pour le moment.'

/** The tools one server opens: names or prefixes (`list_*`); `deny` wins. */
export interface ServerTools {
  readonly allow: readonly string[]
  readonly deny: readonly string[]
  /** It reads a person's own things: what it reads, in words (personal-sources.ts). */
  readonly personal?: string
  /** It is held as personal for want of an answer: the sentence for an admin. */
  readonly personalNotice?: string
}

/** By server, the tools it opens (open-tools.ts). A server absent here opens none. */
export type OpenTools = ReadonlyMap<string, ServerTools>

/** One agent's allow-list. */
export interface ToolPolicy {
  /** The MCP servers allowed. */
  readonly servers: ReadonlySet<string>
  /** The tools those servers open, by name: a tool no list names is refused, an unknown one included. */
  readonly open: OpenTools
  /** The tools outside MCP allowed, by exact name. */
  readonly tools: ReadonlySet<string>
  /**
   * When given, of each server only the tools these patterns name (`list_*`); a
   * server absent here brings none. The approvals are not held by it.
   */
  readonly only?: ReadonlyMap<string, readonly string[]>
  /**
   * The person the run acts for will be the only reader of its result
   * (readByPersonAlone): only then do the personal sources answer. Read again at
   * each call: a mission may be opened to the team while it runs. Absent: they do not.
   */
  readonly alone?: () => boolean
  /** Told of each call of a personal source let through, before it runs: what it reads, in words. */
  readonly onPersonal?: (words: string) => void
}

/**
 * @param server - a server name.
 * @returns whether it reads back unambiguously from mcp__<server>__<tool>: no
 * `__` inside, no final `_` (render-connectors.py refuses the same names).
 */
export function isServerName(server: string): boolean {
  return /^[a-z][a-z0-9_-]{0,62}$/.test(server) && !server.includes('__') && !server.endsWith('_')
}

/** @param name - a tool name. @returns the MCP server it comes from, if it is an MCP tool of a well-named server. */
export function mcpServerOf(name: string): string | undefined {
  if (!name.startsWith('mcp__')) return undefined
  const end = name.indexOf('__', 'mcp__'.length)
  if (end < 0) return undefined
  const server = name.slice('mcp__'.length, end)
  return isServerName(server) ? server : undefined
}

/**
 * @param servers - the servers of the channel.
 * @param open - the tools the mounted servers open.
 * @returns the policy of a turn in that channel: its servers, the approvals, nothing else.
 */
export function channelPolicy(servers: readonly string[], open: OpenTools): ToolPolicy {
  // A badly named server is never allowed: its tools could not be told apart.
  return { servers: new Set([...servers, ...ALWAYS_SERVERS].filter(isServerName)), open, tools: new Set(ALLOWED_TOOLS) }
}

/**
 * The policy of a step that only reads a text it is given (the verifier of an
 * « auteur puis vérificateur » turn): no server at all, not even the approvals,
 * no tool. A draft can carry a document's words: nothing in it may act.
 */
export const NO_TOOLS_POLICY: ToolPolicy = { servers: new Set(), open: new Map(), tools: new Set() }

/**
 * @param servers - the agent's servers that the channel allows.
 * @param open - the tools the mounted servers open.
 * @returns the policy of a step that gathers but asks for nothing: its
 * connectors, without the approvals (a worker of « en parallèle puis
 * synthèse »: up to four workers must not ask four cards for one action).
 */
export function noCardsPolicy(servers: readonly string[], open: OpenTools): ToolPolicy {
  const connectors = servers.filter(isServerName).filter(server => !ALWAYS_SERVERS.includes(server))
  return { servers: new Set(connectors), open, tools: new Set(ALLOWED_TOOLS) }
}

/**
 * @param read - by server, the patterns of its reading tools (readingTools).
 * @param open - the tools the mounted servers open.
 * @returns the policy of a run that only reads (the briefing, a mission, an
 * automation): those tools, and the approvals' cards.
 */
export function readingPolicy(read: ReadonlyMap<string, readonly string[]>, open: OpenTools): ToolPolicy {
  return { ...channelPolicy([...read.keys()], open), only: read }
}

/** @param tool - a tool's own name. @param patterns - names, or prefixes ending with `*`. @returns whether one names it. */
export function names(tool: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => (pattern.endsWith('*') ? tool.startsWith(pattern.slice(0, -1)) : tool === pattern))
}

/** @param entry - a server's lists, if it has any. @param tool - a tool's own name. @returns whether it is open. */
export function opens(entry: ServerTools | undefined, tool: string): boolean {
  return entry !== undefined && names(tool, entry.allow) && !names(tool, entry.deny)
}

/**
 * @param name - a tool name.
 * @param policy - the allow-list.
 * @returns the refusal ({@link ACTION_CLOSED}, or a personal source's own sentence), or undefined when the policy names the tool.
 */
export function toolRefusal(name: string, policy: ToolPolicy): string | undefined {
  if (policy.tools.has(name)) return undefined
  const server = mcpServerOf(name)
  if (server === undefined || !policy.servers.has(server)) return ACTION_CLOSED
  const tool = name.slice(`mcp__${server}__`.length)
  const entry = policy.open.get(server)
  if (!opens(entry, tool)) return ACTION_CLOSED
  if (policy.only !== undefined && !ALWAYS_SERVERS.includes(server) && !names(tool, policy.only.get(server) ?? [])) return ACTION_CLOSED
  return entry?.personal === undefined || policy.alone?.() === true ? undefined : personalRefusal(entry.personal)
}

/** The scoped tools face of an agent being created, structurally. */
export interface ScopedToolsLike {
  /** The tools one scope sees (an agent is its own scope key); without one, the global layer only. */
  schemas(scope?: unknown): readonly { readonly name: string }[]
  restrict(filter: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }): () => void
  guard(guard: (execution: { readonly name: string }) => string | undefined): () => void
}

/**
 * Hide from one agent what a policy does not name.
 * @param tools - the agent's scoped tools.
 * @param policy - the allow-list.
 * @param agent - the agent, the key of its scope: its tools live on the agent
 * plane (its preset), so the global view alone would list none of them and
 * the allow-list would hide everything, the approvals included.
 * @returns the names left visible.
 */
export function hideOutsidePolicy(tools: ScopedToolsLike, policy: ToolPolicy, agent: unknown): readonly string[] {
  const visible = tools.schemas(agent).map(tool => tool.name).filter(name => toolRefusal(name, policy) === undefined)
  tools.restrict({ allow: visible })
  return visible
}

/** An agent as the policy sees it, structurally. */
export interface LineageAgentLike {
  readonly session: { readonly header: { readonly id: string; readonly parentSession?: string | undefined } }
  readonly ctx: {
    readonly tools: ScopedToolsLike
    /** The agent-scoped events: its own prompt assemblies only. Absent on a fake agent. */
    readonly on?: (event: 'system-prompt/assemble', listener: AssembleListener) => () => void
  }
}

/** The assembly of one prompt, as far as the team turns change it. */
export interface PromptAssemblyLike {
  readonly sections: readonly { readonly name: string }[]
  readonly contexts: readonly { readonly name: string }[]
  /** The tools the model is offered, in the order it reads them (absent on a fake assembly). */
  readonly tools?: readonly { readonly name: string }[]
}

/**
 * The order the model reads its tools in: the engine's own tools first, then the
 * MCP tools by server, then by name, by code point. The registry keeps the order
 * the servers registered in (their start, a reconnection): two turns of one
 * agent must offer one list, or the prefix cache serves nothing past the tools.
 * @param a - a tool.
 * @param b - another.
 * @returns their order.
 */
export function toolOrder(a: { readonly name: string }, b: { readonly name: string }): number {
  const serverA = mcpServerOf(a.name) ?? ''
  const serverB = mcpServerOf(b.name) ?? ''
  if (serverA !== serverB) return serverA < serverB ? -1 : 1
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/** A waterfall listener on an agent's prompt assembly. */
export type AssembleListener = (
  assembly: PromptAssemblyLike, context: unknown, next: () => Promise<PromptAssemblyLike>,
) => Promise<PromptAssemblyLike>

/**
 * What the engine writes for a person working on DeepSeek Harness itself, and
 * a team's agent never uses: the orientation in the DSH checkout and its Web
 * GUI (harness-dev-context: about a quarter of a « bonjour »'s prompt, measured
 * on 24/11), the presentation of files as cards (ui-deliverables), and the
 * runtime lines naming the checkout and the GUI's URL. The working directory,
 * the file policy and the subagent's limits stay.
 */
export const DEV_PROMPT_SECTIONS: readonly string[] = ['harness:source', 'app:web-surface', 'ui:deliverable-file-references']
export const DEV_PROMPT_CONTEXTS: readonly string[] = ['harness:source', 'app:web-surface']

/**
 * Leave the DSH development prompt out of one agent's assemblies (a team turn's
 * or mission's agent and its descendants), and offer its tools in one order
 * (toolOrder). Registered on the agent's own scope: the owner's shell, outside
 * every run's lineage, keeps both as they are.
 * @param agent - an agent of the run's lineage.
 */
export function withoutDevPrompt(agent: LineageAgentLike): void {
  agent.ctx.on?.('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembled = await next()
    return {
      ...assembled,
      sections: assembled.sections.filter(section => !DEV_PROMPT_SECTIONS.includes(section.name)),
      contexts: assembled.contexts.filter(entry => !DEV_PROMPT_CONTEXTS.includes(entry.name)),
      ...(assembled.tools === undefined ? {} : { tools: [...assembled.tools].sort(toolOrder) }),
    }
  })
}

/** The host context face the policy uses, structurally. */
export interface PolicyHostLike {
  /** The live agents, to walk a session's ancestry up to its root. */
  readonly agents: { get(id: never): LineageAgentLike | undefined }
  readonly tools: {
    guard(guard: (execution: { readonly name: string; readonly agent?: LineageAgentLike | undefined }) => string | undefined): () => void
  }
  on(event: 'agent/created', listener: (payload: { readonly agent: LineageAgentLike }) => void): () => void
}

/**
 * Apply a policy to one session and every session descending from it, for as
 * long as the returned disposer is not called.
 * @param host - the host context (not an agent's: the guard must see every agent).
 * @param rootSessionId - the session of the agent the run creates.
 * @param policy - the allow-list.
 * @returns the disposer.
 */
export function scopeToolPolicy(host: PolicyHostLike, rootSessionId: string, policy: ToolPolicy): () => void {
  const lineage = new Set([rootSessionId])
  // A descendant may call a tool before it, or its parent, was announced: the
  // whole ancestry is walked through the live agents, so a grandchild whose
  // parent never ran a tool is still recognised. Every agent met on a path that
  // reaches the root joins the lineage. An agent outside every lineage (the
  // owner's own shell, another run) is untouched: this guard is the run's only.
  const inLineage = (agent: LineageAgentLike | undefined): boolean => {
    const path: string[] = []
    let header = agent?.session.header
    for (let depth = 0; header !== undefined && depth < 64; depth += 1) {
      if (lineage.has(header.id)) {
        for (const id of path) lineage.add(id)
        return true
      }
      path.push(header.id)
      const parent = header.parentSession
      if (parent === undefined) return false
      if (lineage.has(parent)) {
        for (const id of path) lineage.add(id)
        return true
      }
      header = host.agents.get(parent as never)?.session.header
    }
    return false
  }
  // A call that names no agent cannot be told from the run's own: refused while a run is on.
  const stopGuard = host.tools.guard((execution) => {
    if (execution.agent === undefined) return ACTION_CLOSED
    if (!inLineage(execution.agent)) return undefined
    const refused = toolRefusal(execution.name, policy)
    const personal = refused === undefined ? policy.open.get(mcpServerOf(execution.name) ?? '')?.personal : undefined
    if (personal !== undefined) policy.onPersonal?.(personal)
    return refused
  })
  // A child is announced before its first step: hide there what it may not call.
  // A throw here fails the child's creation, so the run fails closed.
  const stopCreated = host.on('agent/created', ({ agent }) => {
    if (!inLineage(agent)) return
    hideOutsidePolicy(agent.ctx.tools, policy, agent)
    withoutDevPrompt(agent)
  })
  return () => {
    stopCreated()
    stopGuard()
  }
}
