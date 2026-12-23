/**
 * An in-memory channel face that plays the Host's part of the lot 1 contract, for developing the
 * screen and for tests before the routes are served. It is a test double, never the product: the
 * page reads the Host through `httpChat.ts`.
 *
 * It answers a post at once with its turns queued; `tick()` moves every open turn one step
 * (queued, running, then done with the agent's answer, or refused past the monthly ceiling with a
 * system message), as the Host would between two reads.
 */
import { ChatRefusal } from './chat.ts'
import type { ChannelCreate, ChatAgent, ChatCard, ChatChanges, ChatChannel, ChatFace, ChatMessage, ChatSkill, ChatTurn, MountedConnector, OfferedModel, OpenEscalation } from './chat.ts'

/**
 * A promise of what `work` returns, or of the error it throws: the double answers like the Host,
 * asynchronously, without any I/O of its own.
 * @param work - the double's step.
 * @returns its outcome.
 */
function settle<T>(work: () => T): Promise<T> {
  try {
    return Promise.resolve(work())
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
}

/**
 * The Host's derivation of an identifier from a title, played by the double.
 * @param title - the title.
 * @returns the identifier, or `canal` when nothing usable is left.
 */
function deriveName(title: string): string {
  const name = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
    .replace(/-+$/gu, '')
  return name.length >= 2 ? name : 'canal'
}

/** What the double starts from. */
export interface MockSeed {
  readonly you: string
  readonly agents: readonly ChatAgent[]
  readonly channels: readonly ChatChannel[]
  readonly messages?: readonly ChatMessage[]
  /** How many of the last messages the first page serves (the core serves 200); absent, all of them. */
  readonly firstPage?: number
  /** Each turn's trace as the core would serve it to this reader, by turn id; absent, no trace route. */
  readonly traces?: Readonly<Record<string, unknown>>
  readonly cards?: readonly ChatCard[]
  /**
   * Directs as the core would serve them (B5): the space's members one may write to, the agents
   * every participant may use (the intersection, decided by the core), and the most people a direct
   * holds. Absent, the double serves no direct route, as an older core.
   */
  readonly directs?: {
    readonly members: readonly string[]
    readonly agents?: readonly string[]
    readonly maxMembers?: number
  }
  /** The models offered to agents; absent, `models()` answers 404 as an older core does. */
  readonly models?: readonly OfferedModel[]
  /** The connectors mounted on the workbench; a channel may only hold an enabled one. */
  /** The open escalations; absent, `escalations()` answers 404 as an older core does. */
  readonly escalations?: readonly OpenEscalation[]
  /** This month's spend of councils closed without naming their members, for the space. */
  readonly unattributedEur?: number
  /** The space's skills; absent, `skills()` answers 404 as an older core does. */
  readonly skills?: readonly ChatSkill[]
  /** Scheduled tasks as the core serves them (A1's names); the double keeps their `can` as given. */
  readonly schedules?: readonly Record<string, unknown>[]
  /**
   * The tenant's roles as `GET /roles` would serve them (B6), and its starting templates, each with
   * the role a proposal from it would carry. Absent, the double serves no role route.
   */
  readonly roles?: readonly Record<string, unknown>[]
  readonly roleTemplates?: readonly {
    readonly id: string
    readonly name: string
    readonly summary?: string
    readonly role: Record<string, unknown>
  }[]
  /** The memory's notes as the core would serve them; absent, the double serves no memory route. */
  readonly memory?: readonly Record<string, unknown>[]
  readonly mounted?: readonly MountedConnector[]
  /**
   * The reader's connections as the core serves them (`GET /me/connections`); absent, the double
   * serves no connection route. A key starting with `bad` is refused (`key-rejected`); the double
   * never keeps a key.
   */
  readonly connections?: readonly Record<string, unknown>[]
  /** The team's grid as the core serves it to a decider (`GET /connections`); absent, no route. */
  readonly teamConnections?: readonly Record<string, unknown>[]
}

/** The double, with its clock step. */
export interface MockChat extends ChatFace {
  /** Move every open turn one step. */
  tick(): void
  /** The double always serves the single-skill route (#145). */
  changeSkill: NonNullable<ChatFace['changeSkill']>
  /** The double always serves the scheduled tasks' routes (A1's names). */
  schedules: NonNullable<ChatFace['schedules']>
  pauseSchedule: NonNullable<ChatFace['pauseSchedule']>
  resumeSchedule: NonNullable<ChatFace['resumeSchedule']>
  deleteSchedule: NonNullable<ChatFace['deleteSchedule']>
  runSchedule: NonNullable<ChatFace['runSchedule']>
}

/**
 * Build the double.
 * @param seed - its agents, channels and first messages.
 * @param clock - the instant to stamp (tests pass a fixed one).
 * @returns the face.
 */
export function createMockChat(
  seed: MockSeed,
  clock: () => number = Date.now,
): MockChat {
  let seq = 0
  const now = (): string => new Date(clock() + seq++).toISOString()
  const agents = new Map(
    seed.agents.map(a => [a.id, { ...a, eurThisMonth: a.eurThisMonth ?? 0 }]),
  )
  const channels = new Map(seed.channels.map(c => [c.id, c]))
  const skills = new Map((seed.skills ?? []).map(k => [k.slug, k]))
  const memory = new Map((seed.memory ?? []).map(n => [String(n.id), n]))
  const schedules = new Map((seed.schedules ?? []).map(s => [String(s.id), s]))
  // The cards, kept: a proposed connection is marked done once its connection changes, as the core does.
  const cardList: ChatCard[] = [...(seed.cards ?? [])]
  const settleConnectionCards = (connector: string, action: 'connect' | 'disconnect'): void => {
    for (const [index, card] of cardList.entries()) {
      const proposed = card.connectionProposal as { connector?: unknown; action?: unknown } | undefined
      if (card.kind !== 'propose_connection' || card.state !== 'pending' || card.requestedBy.toLowerCase() !== seed.you.toLowerCase()) continue
      if (proposed?.connector !== connector || proposed.action !== action) continue
      cardList[index] = { ...card, state: 'approved', decidedBy: seed.you, decidedAt: now(), canDecide: false }
    }
  }
  const connections = new Map((seed.connections ?? []).map(c => [String(c.connector), c]))
  const connectionOfId = (connector: string): Record<string, unknown> => {
    const row = connections.get(connector)
    if (row === undefined) throw new ChatRefusal(`no connector ${connector}`, 404, 'not-in-catalog')
    return row
  }
  const scheduleOfId = (id: string): Record<string, unknown> => {
    const row = schedules.get(id)
    if (row === undefined) throw new ChatRefusal(`no schedule ${id}`, 404)
    return row
  }
  const messages = new Map((seed.messages ?? []).map(m => [m.id, m]))
  // The cards the double itself put (a role proposed from a template), after the seeded ones.
  const proposedCards: ChatCard[] = []
  const nextId = (prefix: string): string =>
    `${prefix}_${(seq += 1).toString(36)}`

  const inChannel = (channelId: string): ChatMessage[] =>
    [...messages.values()]
      .filter(m => m.channelId === channelId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const channelOf = (channelId: string): ChatChannel => {
    const c = channels.get(channelId)
    if (!c || !c.members.includes(seed.you))
      throw new Error('channel_not_found')
    return c
  }
  /** @param c - a channel. @returns whether it is the agents' space (a kind the type does not list yet). */
  const spaceKind = (c: ChatChannel): boolean => {
    const kind: string = c.kind
    return kind === 'agents'
  }
  /** Pause or resume the agents' space; any other channel is not found (as the core would say). */
  const setPaused = (channelId: string, paused: boolean): void => {
    const c = channelOf(channelId)
    if (!spaceKind(c)) throw new ChatRefusal('not the agents space', 404, 'not-found')
    channels.set(c.id, { ...c, paused })
  }

  const face: MockChat = {
    channels() {
      return settle(() => {
        return [...channels.values()]
          .filter(c => c.members.includes(seed.you))
          .sort((a, b) =>
            a.kind === b.kind
              ? a.createdAt.localeCompare(b.createdAt)
              : a.kind === 'solo'
                ? -1
                : 1,
          )
      })
    },
    ...(seed.directs === undefined ? {} : {
      openDirect(wanted: readonly string[]) {
        return settle(() => {
          const space = seed.directs
          const people = [...new Set([seed.you, ...wanted].map(m => m.trim().toLowerCase()).filter(m => m !== ''))]
          if (people.length < 2) throw new ChatRefusal('no one else', 400, 'no-one-else')
          const known = new Set([seed.you.toLowerCase(), ...(space?.members ?? []).map(m => m.toLowerCase())])
          if (people.some(m => !known.has(m))) throw new ChatRefusal('not a member', 400, 'not-a-member')
          if (people.length > (space?.maxMembers ?? 8)) throw new ChatRefusal('too many', 400, 'too-many-members')
          const same = (c: ChatChannel): boolean => c.kind === 'direct' && c.members.length === people.length
            && c.members.every(m => people.includes(m.toLowerCase()))
          const held = [...channels.values()].find(same)
          if (held !== undefined) return held
          const c: ChatChannel = {
            id: nextId('chn'), name: nextId('d'), title: '', kind: 'direct', members: people,
            agents: [...(space?.agents ?? [])], connectors: [], createdBy: seed.you, createdAt: now(),
          }
          channels.set(c.id, c)
          return c
        })
      },
      directLimits() {
        return settle(() => ({ maxMembers: seed.directs?.maxMembers ?? 8 }))
      },
      leaveChannel(channelId: string) {
        return settle(() => {
          const c = channelOf(channelId)
          if (c.kind !== 'direct') throw new ChatRefusal('only a direct is left', 403, 'not-allowed')
          channels.set(c.id, { ...c, members: c.members.filter(m => m.toLowerCase() !== seed.you.toLowerCase()) })
          const left: ChatMessage = {
            id: nextId('msg'), channelId: c.id, author: { kind: 'system' }, text: '', mentions: [], createdAt: now(), updatedAt: now(),
            systemEvent: { kind: 'left', who: seed.you },
          }
          messages.set(left.id, left)
        })
      },
    }),
    createChannel(input: ChannelCreate) {
      return settle(() => {
        const base = input.name ?? deriveName(input.title)
        if (!/^[a-z0-9][a-z0-9-]{1,31}$/u.test(base)) throw new Error('name_invalid')
        const taken = (name: string): boolean => [...channels.values()].some(c => c.name === name)
        if (input.name !== undefined && taken(base)) throw new Error('name_taken')
        let name = base
        for (let n = 2; input.name === undefined && taken(name); n += 1) name = `${base}-${n}`
        const c: ChatChannel = {
          id: nextId('chn'),
          name,
          title: input.title,
          kind: 'team',
          members: [...new Set([seed.you, ...(input.members ?? [])])],
          agents: [...(input.agents ?? [])],
          connectors: [...(input.connectors ?? [])],
          createdBy: seed.you,
          createdAt: now(),
        }
        channels.set(c.id, c)
        return c
      })
    },
    messages(channelId) {
      return settle(() => {
        channelOf(channelId)
        const page = inChannel(channelId)
        return seed.firstPage === undefined
          ? { messages: page, cursor: now() }
          : { messages: page.slice(-seed.firstPage), cursor: now(), more: page.length > seed.firstPage }
      })
    },
    pauseChannel(channelId: string) {
      return settle(() => { setPaused(channelId, true) })
    },
    resumeChannel(channelId: string) {
      return settle(() => { setPaused(channelId, false) })
    },
    older(channelId, before, limit = 50) {
      return settle(() => {
        channelOf(channelId)
        const all = inChannel(channelId)
        const at = all.findIndex(m => m.id === before)
        if (at < 0) throw new ChatRefusal('no such message', 404, 'message-not-found')
        const earlier = all.slice(0, at)
        return { messages: earlier.slice(-limit), more: earlier.length > limit }
      })
    },
    ...(seed.traces === undefined ? {} : {
      turnTrace(channelId: string, _messageId: string, turnId: string) {
        return settle(() => {
          channelOf(channelId)
          const trace = seed.traces?.[turnId]
          if (trace === undefined) throw new ChatRefusal('no such trace', 404, 'trace-not-found')
          return trace
        })
      },
    }),
    changes(channelId, since): Promise<ChatChanges> {
      return settle(() => {
        channelOf(channelId)
        const changed = inChannel(channelId)
          .filter(m => m.updatedAt >= since)
          .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
        return { messages: changed, cursor: now() }
      })
    },
    post(channelId, text, replyTo) {
      return settle(() => {
        const c = channelOf(channelId)
        // The agents' space (B7): only agents write there; the core refuses a person, the page is not the guard.
        if (spaceKind(c)) throw new ChatRefusal('only agents write here', 403, 'not-allowed')
        if (!text.trim()) throw new Error('text_empty')
        // The Host's part: which of this channel's agents the text mentions.
        const mentioned = c.agents.filter((id) => {
          const a = agents.get(id)
          return a && new RegExp(`(^|\\s)@${a.handle}(?![\\w-])`, 'u').test(text)
        })
        const at = now()
        const m: ChatMessage = {
          id: nextId('msg'),
          channelId,
          author: { kind: 'human', email: seed.you },
          text,
          mentions: mentioned,
          ...(replyTo ? { replyTo } : {}),
          turns: mentioned.map(agentId => ({
            id: nextId('trn'),
            agentId,
            status: 'queued' as const,
          })),
          createdAt: at,
          updatedAt: at,
        }
        messages.set(m.id, m)
        return m
      })
    },
    remove(channelId, messageId) {
      return settle(() => {
        channelOf(channelId)
        const m = messages.get(messageId)
        if (!m) throw new Error('message_not_found')
        if (m.author.kind !== 'human' || m.author.email !== seed.you)
          throw new Error('not_the_author')
        const at = now()
        const removed: ChatMessage = {
          ...m,
          text: '',
          deletedAt: at,
          updatedAt: at,
          ...(m.turns
            ? {
              turns: m.turns.map(t =>
                t.status === 'queued' || t.status === 'running'
                  ? { ...t, status: 'cancelled' as const }
                  : t,
              ),
            }
            : {}),
        }
        messages.set(m.id, removed)
        return removed
      })
    },
    unattributedEur() {
      return settle(() => seed.unattributedEur)
    },
    agents() {
      return settle(() => {
        return [...agents.values()]
      })
    },
    cards() {
      return settle(() => [...cardList, ...proposedCards])
    },
    addAgents(channelId, agentIds) {
      return settle(() => {
        const c = channelOf(channelId)
        for (const id of agentIds)
          if (!agents.has(id)) throw new Error('agent_not_found')
        const next = { ...c, agents: [...new Set([...c.agents, ...agentIds])] }
        channels.set(c.id, next)
        return next
      })
    },
    removeAgents(channelId, agentIds) {
      return settle(() => {
        const c = channelOf(channelId)
        const next = { ...c, agents: c.agents.filter(id => !agentIds.includes(id)) }
        channels.set(c.id, next)
        return next
      })
    },
    setContext(channelId, change) {
      return settle(() => {
        const c = channelOf(channelId)
        // As the core: the body is read before anything is written (an empty one is the page's probe).
        const fields = change as { readonly text?: unknown; readonly version?: unknown }
        if (typeof fields.text !== 'string' || typeof fields.version !== 'number') {
          throw new ChatRefusal('a context needs text and version', 400, 'missing-fields')
        }
        const held = c.context as { readonly version?: number } | undefined
        const version = typeof held?.version === 'number' ? held.version : 0
        // As the core is asked to: a change since the version read is refused, the text bounded.
        if (change.version !== version) throw new ChatRefusal('the context changed meanwhile', 409, 'context-changed')
        const text = change.text.trim()
        if (text.length > 4000) throw new ChatRefusal('a channel context is 4000 characters at most', 400, 'context-too-long')
        const { context: _old, ...rest } = c
        const next = text === '' ? rest : { ...rest, context: { text, version: version + 1, updatedBy: seed.you, updatedAt: now() } }
        channels.set(c.id, next)
        return next
      })
    },
    setCoordination(channelId, change) {
      return settle(() => {
        const c = channelOf(channelId)
        // As the core: an unknown mode is refused before anything is written (the page's probe).
        const mode: unknown = (change as { readonly mode?: unknown }).mode
        if (mode !== 'solo' && mode !== 'council' && mode !== 'parallel-synthesis' && mode !== 'author-verifier') {
          throw new ChatRefusal('mode is solo, author-verifier, council or parallel-synthesis', 400, 'unknown-mode')
        }
        if (change.mode === 'solo') {
          const { coordination: _gone, ...rest } = c
          channels.set(c.id, rest)
          return rest
        }
        if (change.mode === 'parallel-synthesis') {
          // As the core (#85): 2 to 4 distinct workers, a synthesiser not among them, at most 5 EUR a turn.
          const ids = [...change.workers, change.synthesizer]
          if (change.workers.length < 2 || change.workers.length > 4 || new Set(change.workers).size !== change.workers.length) {
            throw new ChatRefusal('a parallel turn has 2 to 4 distinct workers', 400)
          }
          if (ids.some(agentId => agents.get(agentId) === undefined || !c.agents.includes(agentId))) {
            throw new ChatRefusal('the workers and the synthesizer must all be active agents of this channel', 400)
          }
          if (change.workers.includes(change.synthesizer)) throw new ChatRefusal('the synthesizer is not one of the workers', 400)
          const max = change.maxEurPerTurn ?? 1
          if (max <= 0 || max > 5) throw new ChatRefusal('a parallel turn costs 5 € at most (maxEurPerTurn)', 400)
          const parallel = { ...c, coordination: { mode: 'parallel-synthesis', workerIds: [...change.workers], synthesizerId: change.synthesizer, maxEurPerTurn: max } }
          channels.set(c.id, parallel)
          return parallel
        }
        if (change.mode === 'council') {
          // As the core is asked to: 2 to 4 distinct members of the channel, a synthesiser outside them.
          if (change.members.length < 2) throw new ChatRefusal('a council has 2 to 4 members', 400, 'too-few-members')
          if (change.members.length > 4 || new Set(change.members).size !== change.members.length) {
            throw new ChatRefusal('a council has 2 to 4 members', 400, 'too-many-members')
          }
          const ids = [...change.members, ...(change.synthesizer === undefined ? [] : [change.synthesizer])]
          if (ids.some(agentId => agents.get(agentId) === undefined || !c.agents.includes(agentId))) {
            throw new ChatRefusal('the members must be active agents of this channel', 400, 'not-member')
          }
          if (change.decision === 'synthesis' && (change.synthesizer === undefined || change.members.includes(change.synthesizer))) {
            throw new ChatRefusal('the synthesizer is not one of the members', 400, 'synthesizer-is-member')
          }
          const max = change.maxEurPerTurn ?? 1
          if (max <= 0 || max > 5) throw new ChatRefusal('a council turn costs 5 € at most', 400, 'budget-out-of-range')
          const council = {
            ...c,
            coordination: {
              mode: 'council', memberIds: [...change.members], decision: change.decision, maxEurPerTurn: max,
              ...(change.decision === 'synthesis' && change.synthesizer !== undefined ? { synthesizerId: change.synthesizer } : {}),
            },
          }
          channels.set(c.id, council)
          return council
        }
        // As the core (#84): two agents of the channel, on two different models.
        const author = agents.get(change.author)
        const verifier = agents.get(change.verifier)
        if (author === undefined || verifier === undefined || !c.agents.includes(author.id) || !c.agents.includes(verifier.id)) {
          throw new ChatRefusal('author and verifier must be agents of the channel', 400)
        }
        if (author.provider === verifier.provider && author.model === verifier.model) {
          throw new ChatRefusal('the verifier must run on another model than the author', 400)
        }
        const next = { ...c, coordination: { mode: 'author-verifier', authorId: author.id, verifierId: verifier.id } }
        channels.set(c.id, next)
        return next
      })
    },
    setConnectors(channelId, servers) {
      return settle(() => {
        const c = channelOf(channelId)
        const on = new Set((seed.mounted ?? []).filter(m => m.enabled).map(m => m.server))
        const missing = servers.filter(server => !on.has(server))
        // As the API: a connector that is not mounted is refused, with its name.
        if (missing.length > 0) throw new ChatRefusal(`connector not mounted: ${missing.join(', ')}`, 400)
        const next = { ...c, connectors: [...new Set(servers)].sort() }
        channels.set(c.id, next)
        return next
      })
    },
    ...(seed.roles === undefined ? {} : {
      roles() {
        return settle(() => ({ roles: [...(seed.roles ?? [])] }))
      },
      roleTemplates() {
        return settle(() => ({ templates: (seed.roleTemplates ?? []).map(({ role: _role, ...shown }) => shown) }))
      },
      proposeRoleTemplate(templateId: string) {
        return settle(() => {
          const template = (seed.roleTemplates ?? []).find(tpl => tpl.id === templateId)
          if (template === undefined) throw new ChatRefusal('no template', 404, 'not-found')
          // Into the reader's lane, as the core would: a card to read and validate, nothing created.
          const lane = [...channels.values()].find(c => c.kind === 'solo' && c.members[0] === seed.you)
          proposedCards.push({
            id: nextId('card'),
            kind: 'propose_role',
            title: template.name,
            requestedBy: seed.you,
            requestedAt: now(),
            ...(lane === undefined ? {} : { channelId: lane.id }),
            state: 'pending',
            canDecide: true,
            roleProposal: { action: 'create', role: template.role },
          })
        })
      },
    }),
    models() {
      return settle(() => {
        if (seed.models === undefined) throw new ChatRefusal('no route', 404)
        return [...seed.models]
      })
    },
    escalations() {
      return settle(() => {
        if (seed.escalations === undefined) throw new ChatRefusal('no route', 404)
        return [...seed.escalations]
      })
    },
    mounted() {
      return settle(() => [...(seed.mounted ?? [])])
    },
    createAgent(input) {
      return settle(() => {
        // As the core: a slug of 2 to 32 characters, unique, a name and a model.
        if (!/^[a-z0-9][a-z0-9-]{1,31}$/u.test(input.handle)) throw new ChatRefusal(`a handle is a slug of 2 to 32 characters: ${input.handle}`, 400)
        if ([...agents.values()].some(a => a.handle === input.handle)) throw new ChatRefusal(`the handle @${input.handle} is taken`, 409)
        if (input.name.trim() === '') throw new ChatRefusal('an agent needs a name', 400)
        const agent: ChatAgent & { eurThisMonth: number } = {
          id: `agt_${agents.size + 1}_${input.handle}`, handle: input.handle, name: input.name, provider: input.provider, model: input.model,
          ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
          connectors: [...(input.connectors ?? [])], eurPerMonth: input.eurPerMonth ?? 5, eurThisMonth: 0,
          createdBy: seed.you, createdAt: now(),
        }
        agents.set(agent.id, agent)
        return agent
      })
    },
    ...(seed.teamConnections === undefined ? {} : {
      teamConnections() {
        return settle(() => ({ connections: [...(seed.teamConnections ?? [])] }))
      },
    }),
    ...(seed.connections === undefined ? {} : {
      connections() {
        return settle(() => ({ connections: [...connections.values()] }))
      },
      connectKey(connector: string, key: string) {
        return settle(() => {
          const row = connectionOfId(connector)
          const can = row.can as { connect?: boolean } | undefined
          if (row.kind !== 'key' || can?.connect !== true) throw new ChatRefusal('not allowed', 403, 'not-allowed')
          if (key.startsWith('bad')) throw new ChatRefusal('the provider refused the key', 400, 'key-rejected')
          connections.set(connector, { ...row, state: 'connected', at: now(), can: { connect: false, disconnect: true } })
          settleConnectionCards(connector, 'connect')
        })
      },
      disconnect(connector: string) {
        return settle(() => {
          const row = connectionOfId(connector)
          if ((row.can as { disconnect?: boolean } | undefined)?.disconnect !== true) throw new ChatRefusal('not allowed', 403, 'not-allowed')
          const { account: _account, at: _at, expiresAt: _expires, ...kept } = row
          connections.set(connector, { ...kept, state: 'missing', can: { connect: true, disconnect: false } })
          settleConnectionCards(connector, 'disconnect')
        })
      },
    }),
    ...(seed.memory === undefined ? {} : {
      shareNote(noteId: string, channelId: string) {
        return settle(() => {
          const note = memory.get(noteId)
          if (note === undefined) throw new ChatRefusal('note introuvable', 404, 'not-found')
          if (note.createdBy !== seed.you) throw new ChatRefusal('seul l’auteur d’une note la partage', 403, 'not-author')
          if ((note.scope as { kind?: string } | undefined)?.kind !== 'person') {
            throw new ChatRefusal('seule une note personnelle se partage ainsi', 403, 'not-personal')
          }
          const channel = channels.get(channelId)
          if (channel === undefined || channel.kind === 'solo') throw new ChatRefusal('ce canal n’existe pas', 404, 'unknown-channel')
          if (!channel.members.includes(seed.you)) throw new ChatRefusal('tu n’es pas membre de ce canal', 403, 'not-a-member')
          memory.set(noteId, { ...note, scope: { kind: 'group', id: channelId } })
        })
      },
      memory(query: { readonly scope?: string; readonly q?: string }) {
        return settle(() => ({
          // No scope: every note, as the core serves them to a reader who may read them all.
          notes: [...memory.values()].filter(n => (query.scope === undefined
            || (n.scope as { kind?: string } | undefined)?.kind === query.scope)
            && (query.q === undefined || String(n.text).toLowerCase().includes(query.q.toLowerCase()))),
        }))
      },
    }),
    schedules(query) {
      return settle(() => [...schedules.values()].filter((s) => {
        const d = s.destination as { kind?: string; channelId?: string; member?: string } | undefined
        if ('agentId' in query) return s.agentId === query.agentId
        if (!('channelId' in query)) return true
        const lane = channels.get(query.channelId)
        return d?.kind === 'channel' ? d.channelId === query.channelId : lane?.kind === 'solo' && lane.members[0] === d?.member
      }))
    },
    pauseSchedule(id) {
      return settle(() => {
        const row = scheduleOfId(id)
        if ((row.can as { pause?: boolean } | undefined)?.pause !== true) throw new ChatRefusal('not allowed', 403, 'not-allowed')
        schedules.set(id, { ...row, state: 'paused', pausedBecause: 'owner' })
      })
    },
    resumeSchedule(id) {
      return settle(() => {
        const row = scheduleOfId(id)
        if ((row.can as { resume?: boolean } | undefined)?.resume !== true) throw new ChatRefusal('not allowed', 403, 'not-allowed')
        const { pausedBecause: _was, ...rest } = row
        schedules.set(id, { ...rest, state: 'active' })
      })
    },
    runSchedule(id) {
      return settle(() => {
        const row = scheduleOfId(id)
        if ((row.can as { run?: boolean } | undefined)?.run !== true) throw new ChatRefusal('not allowed', 403, 'not-allowed')
        if (row.running === true) throw new ChatRefusal('running', 409, 'schedule-running')
        schedules.set(id, { ...row, running: true })
      })
    },
    deleteSchedule(id) {
      return settle(() => {
        const row = scheduleOfId(id)
        if ((row.can as { delete?: boolean } | undefined)?.delete !== true) throw new ChatRefusal('not allowed', 403, 'not-allowed')
        schedules.delete(id)
      })
    },
    changeSkill(agentId, change) {
      return settle(() => {
        const agent = agents.get(agentId)
        if (agent === undefined || agent.retiredAt !== undefined) throw new ChatRefusal(`no agent ${agentId}`, 404, 'unknown-agent')
        const held = agent.skills ?? []
        // As the core (#145): applied on the agent as it is now; adding a held skill or removing an
        // absent one changes nothing; a fourth is refused.
        if ('add' in change) {
          if (!skills.has(change.add)) throw new ChatRefusal(`no skill ${change.add}`, 404, 'unknown-skill')
          if (held.includes(change.add)) return agent
          if (held.length >= 3) throw new ChatRefusal('an agent uses 3 skills at most', 409, 'too-many-skills')
          const next = { ...agent, skills: [...held, change.add] }
          agents.set(agentId, next)
          return next
        }
        const kept = held.filter(slug => slug !== change.remove)
        const { skills: _old, ...rest } = agent
        const next = kept.length === 0 ? rest : { ...agent, skills: kept }
        agents.set(agentId, next)
        return next
      })
    },
    skills() {
      return settle(() => {
        if (seed.skills === undefined) throw new ChatRefusal('no route', 404)
        return [...skills.values()]
      })
    },
    createSkill(markdown) {
      return settle(() => {
        const read = readSkill(markdown)
        const slug = read.name.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '')
        if (skills.has(slug)) throw new ChatRefusal(`the skill ${slug} exists`, 409, 'skill-exists')
        const skill = {
          slug, name: read.name, description: read.description, body: read.body, version: 1, updatedBy: seed.you, updatedAt: now(),
        }
        skills.set(slug, skill)
        return { skill, ignoredFields: read.ignored }
      })
    },
    updateSkill(slug, change) {
      return settle(() => {
        const held = skills.get(slug)
        if (held === undefined) throw new ChatRefusal(`no skill ${slug}`, 404)
        if (held.version !== change.version) throw new ChatRefusal('the skill changed meanwhile', 409, 'skill-changed')
        const read = readSkill(change.markdown)
        const skill = {
          ...held, name: read.name, description: read.description, body: read.body,
          version: held.version + 1, updatedBy: seed.you, updatedAt: now(),
        }
        skills.set(slug, skill)
        return { skill, ignoredFields: read.ignored }
      })
    },
    deleteSkill(slug) {
      return settle(() => {
        skills.delete(slug)
        for (const [agentId, agent] of agents) {
          if (agent.skills?.includes(slug) === true) agents.set(agentId, { ...agent, skills: agent.skills.filter(s => s !== slug) })
        }
      })
    },
    updateAgent(agentId, patch) {
      return settle(() => {
        const agent = agents.get(agentId)
        if (agent === undefined) throw new ChatRefusal(`no agent ${agentId}`, 404)
        // As the core: three skills at most, each one of the space's.
        if (patch.skills !== undefined && (patch.skills.length > 3 || patch.skills.some(slug => !skills.has(slug)))) {
          throw new ChatRefusal('an agent reads three skills of the space at most', 400, 'too-many-skills')
        }
        const next = {
          ...agent, ...patch,
          ...(patch.connectors === undefined ? {} : { connectors: [...patch.connectors] }),
          ...(patch.skills === undefined ? {} : { skills: [...patch.skills] }),
        }
        agents.set(agentId, next)
        return next
      })
    },
    tick() {
      for (const m of [...messages.values()]) {
        if (
          !m.turns?.some(t => t.status === 'queued' || t.status === 'running')
        )
          continue
        const turns: ChatTurn[] = m.turns.map((t) => {
          const a = agents.get(t.agentId)
          if (t.status === 'queued') {
            if (a && a.eurThisMonth >= a.eurPerMonth) {
              const at = now()
              messages.set(`msg_sys_${t.id}`, {
                id: `msg_sys_${t.id}`,
                channelId: m.channelId,
                author: { kind: 'system' },
                text: `Plafond mensuel atteint pour @${a.handle} : ${a.eurPerMonth.toFixed(2).replace('.', ',')} € sur ${a.eurPerMonth.toFixed(2).replace('.', ',')} €`,
                mentions: [],
                createdAt: at,
                updatedAt: at,
              })
              return {
                ...t,
                status: 'refused' as const,
                reason: 'Plafond mensuel atteint',
                // As the core puts it (packages/host/mndt/src/turns.ts, ceilingRefusal): a category, so its sentence is shown.
                reasonKind: 'refused',
              }
            }
            return {
              ...t,
              status: 'running' as const,
              sessionId: `ses_${t.id}`,
              startedAt: now(),
            }
          }
          if (t.status === 'running') {
            const at = now()
            const answer: ChatMessage = {
              id: `msg_ans_${t.id}`,
              channelId: m.channelId,
              author: { kind: 'agent', agentId: t.agentId },
              text: `Réponse de @${a?.handle ?? t.agentId} [S1].`,
              mentions: [],
              replyTo: m.id,
              createdAt: at,
              updatedAt: at,
            }
            messages.set(answer.id, answer)
            if (a)
              agents.set(a.id, {
                ...a,
                eurThisMonth: a.eurThisMonth + 0.01,
              })
            return {
              ...t,
              status: 'done' as const,
              tokens: { input: 1200, output: 300 },
              eur: 0.01,
              finishedAt: at,
            }
          }
          return t
        })
        messages.set(m.id, { ...m, turns, updatedAt: now() })
      }
    },
  }
  return face
}

/**
 * A pasted SKILL.md, read as the core is asked to (the double's version): the front matter's name
 * and description, the body, and the other front matter fields, which have no effect here.
 * @param markdown - the file. @returns what it says.
 */
function readSkill(markdown: string): { name: string; description: string; body: string; ignored: string[] } {
  const text = markdown.replace(/\r\n/gu, '\n').trim()
  const head = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/u.exec(text)
  if (head === null) throw new ChatRefusal('a SKILL.md opens with a front matter (name, description)', 400, 'missing-fields')
  const fields = new Map<string, string>()
  for (const line of (head[1] ?? '').split('\n')) {
    const at = line.indexOf(':')
    if (at > 0 && !line.startsWith(' ')) fields.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
  }
  const name = fields.get('name') ?? ''
  const description = fields.get('description') ?? ''
  if (name === '' || description === '') throw new ChatRefusal('a SKILL.md needs a name and a description', 400, 'missing-fields')
  return { name, description, body: (head[2] ?? '').trim(), ignored: [...fields.keys()].filter(k => k !== 'name' && k !== 'description') }
}
