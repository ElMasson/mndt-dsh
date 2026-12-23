/**
 * The channel routes over the workbench HTTP API (lot 1 contract). Behind the single sign-on
 * front, the proxy proves the person on every request. A refusal throws with the Host's reason:
 * an error is never read as an empty list.
 */
import { ChatRefusal } from './chat.ts'
import { readWithin } from './deadline.ts'
import type { ChannelCreate, ChatAgent, ChatCard, ChatChanges, ChatChannel, ChatFace, ChatMessage, ChatSkill, MountedConnector, OfferedModel, OlderMessages, OpenEscalation, SkillWritten } from './chat.ts'

/** Where the gateway mounts the API on the page origin. */
const BASE = '/mndt-api'

/** The fetch the face uses; tests pass their own. */
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Read a JSON body; a refusal throws a `ChatRefusal` with the Host's `{ error }` and its status.
 * @param response - the API response.
 * @returns the parsed body.
 */
async function bodyOf<T>(response: Response): Promise<T> {
  const body: unknown = await response.json().catch(() => ({}))
  if (!response.ok) {
    const reason =
      typeof body === 'object' &&
      body !== null &&
      typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `the Host refused the call (${response.status})`
    const code = typeof body === 'object' && body !== null && typeof (body as { code?: unknown }).code === 'string'
      ? (body as { code: string }).code
      : undefined
    throw new ChatRefusal(reason, response.status, code)
  }
  return body as T
}

/**
 * Build the channel face.
 * @param fetcher - the fetch to use (the browser's by default).
 * @returns the face.
 */
export function createHttpChat(
  fetcher: Fetcher = (input, init) => fetch(input, init),
): ChatFace {
  const get = async <T>(path: string): Promise<T> =>
    bodyOf<T>(await readWithin(path, signal => fetcher(`${BASE}${path}`, { credentials: 'include', signal })))
  const post = async <T>(path: string, payload: unknown): Promise<T> =>
    bodyOf<T>(
      await fetcher(`${BASE}${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    )
  const remove = async <T>(path: string): Promise<T> =>
    bodyOf<T>(await fetcher(`${BASE}${path}`, { method: 'DELETE', credentials: 'include' }))
  const id = encodeURIComponent
  return {
    channels: async () =>
      (await get<{ channels: ChatChannel[] }>('/channels')).channels,
    createChannel: async (input: ChannelCreate) =>
      (await post<{ channel: ChatChannel }>('/channels', input)).channel,
    openDirect: async members => (await post<{ channel: ChatChannel }>('/directs', { members })).channel,
    directLimits: async () => get<unknown>('/directs/limits'),
    leaveChannel: async (channelId) => { await post<unknown>(`/channels/${id(channelId)}/leave`, {}) },
    messages: async channelId =>
      get<ChatChanges>(`/channels/${id(channelId)}/messages`),
    changes: async (channelId, since) =>
      get<ChatChanges>(
        `/channels/${id(channelId)}/messages?since=${id(since)}`,
      ),
    older: async (channelId, before, limit) =>
      get<OlderMessages>(
        `/channels/${id(channelId)}/messages?before=${id(before)}${limit === undefined ? '' : `&limit=${String(limit)}`}`,
      ),
    turnTrace: async (channelId, messageId, turnId) =>
      get<unknown>(`/channels/${id(channelId)}/messages/${id(messageId)}/turns/${id(turnId)}/trace`),
    post: async (channelId, text, replyTo) =>
      (
        await post<{ message: ChatMessage }>(
          `/channels/${id(channelId)}/messages`,
          replyTo ? { text, replyTo } : { text },
        )
      ).message,
    remove: async (channelId, messageId) =>
      (
        await post<{ message: ChatMessage }>(
          `/channels/${id(channelId)}/messages/${id(messageId)}/delete`,
          {},
        )
      ).message,
    cards: async () =>
      (await get<{ approvals: ChatCard[] }>('/approvals?state=all')).approvals,
    agents: async () => (await get<{ agents: ChatAgent[] }>('/agents')).agents,
    unattributedEur: async () => {
      const eur = (await get<{ eurUnattributedThisMonth?: unknown }>('/agents')).eurUnattributedThisMonth
      return typeof eur === 'number' && Number.isFinite(eur) && eur >= 0 ? eur : undefined
    },
    addAgents: async (channelId, agentIds) =>
      (
        await post<{ channel: ChatChannel }>(
          `/channels/${id(channelId)}/agents`,
          { add: agentIds },
        )
      ).channel,
    removeAgents: async (channelId, agentIds) =>
      (await post<{ channel: ChatChannel }>(`/channels/${id(channelId)}/agents`, { remove: agentIds })).channel,
    pauseChannel: async (channelId) => { await post<unknown>(`/channels/${id(channelId)}/pause`, {}) },
    resumeChannel: async (channelId) => { await post<unknown>(`/channels/${id(channelId)}/resume`, {}) },
    setContext: async (channelId, change) =>
      (await post<{ channel: ChatChannel }>(`/channels/${id(channelId)}/context`, change)).channel,
    setCoordination: async (channelId, change) =>
      (await post<{ channel: ChatChannel }>(`/channels/${id(channelId)}/coordination`, change)).channel,
    setConnectors: async (channelId, servers) =>
      (await post<{ channel: ChatChannel }>(`/channels/${id(channelId)}/connectors`, { connectors: servers })).channel,
    createAgent: async input => (await post<{ agent: ChatAgent }>('/agents', input)).agent,
    updateAgent: async (agentId, patch) => (await post<{ agent: ChatAgent }>(`/agents/${id(agentId)}`, patch)).agent,
    models: async () => {
      const body = await get<{ models?: unknown }>('/models')
      return (Array.isArray(body.models) ? body.models : []).filter((row): row is OfferedModel => {
        const m = row as Partial<OfferedModel> | null
        return m !== null && typeof m === 'object' && typeof m.provider === 'string' && typeof m.model === 'string'
      }).map(m => ({ provider: m.provider, model: m.model }))
    },
    escalations: async () => {
      const body = await get<{ escalations?: unknown }>('/escalations')
      // A row of another shape is dropped: the page shows only what it can read.
      return (Array.isArray(body.escalations) ? body.escalations : []).flatMap((row: unknown): OpenEscalation[] => {
        const e = row as Partial<Record<keyof OpenEscalation, unknown>> | null
        if (e === null || typeof e !== 'object') return []
        const { channelId, turnId, messageId, questionMessageId, question, summary, at, kind } = e
        if (typeof channelId !== 'string' || typeof turnId !== 'string' || typeof messageId !== 'string'
          || typeof questionMessageId !== 'string' || typeof question !== 'string' || question.trim() === '') return []
        return [{
          channelId, turnId, messageId, questionMessageId, question: question.slice(0, 2000),
          ...(typeof summary === 'string' && summary.trim() !== '' ? { summary: summary.slice(0, 4000) } : {}),
          ...(typeof at === 'string' ? { at } : {}),
          ...(kind === 'help' || kind === 'council' ? { kind } : {}),
        }]
      })
    },
    changeSkill: async (agentId, change) =>
      (await post<{ agent: ChatAgent }>(`/agents/${id(agentId)}/skills`, change)).agent,
    skills: async () => {
      const body = await get<{ skills?: unknown }>('/skills')
      return (Array.isArray(body.skills) ? body.skills : []).flatMap(skillOf)
    },
    createSkill: async markdown => writtenOf(await post<Record<string, unknown>>('/skills', { markdown })),
    updateSkill: async (slug, change) => writtenOf(await post<Record<string, unknown>>(`/skills/${id(slug)}`, change)),
    eraseMemory: async (noteId) => { await remove<unknown>(`/memory/${id(noteId)}`) },
    shareNote: async (noteId, channelId) => {
      await post<unknown>(`/memory/${id(noteId)}/scope`, { scope: { kind: 'group', id: channelId } })
    },
    connections: async () => get<unknown>('/me/connections'),
    connectKey: async (connector, key) => { await post<unknown>(`/me/connections/${id(connector)}/key`, { key }) },
    disconnect: async (connector) => { await remove<unknown>(`/me/connections/${id(connector)}`) },
    teamConnections: async () => get<unknown>('/connections'),
    domains: async () => get<unknown>('/domains'),
    addDomain: async (domain) => { await post<unknown>('/domains', { id: domain }) },
    domainImpact: async domain => get<unknown>(`/domains/${id(domain)}/impact`),
    removeDomain: async (domain) => { await remove<unknown>(`/domains/${id(domain)}`) },
    memberDomains: async () => (await get<{ readonly members?: unknown }>('/members')).members,
    setMemberDomains: async (subject, change) => { await post<unknown>(`/members/${id(subject)}/domains`, change) },
    roles: async () => get<unknown>('/roles'),
    roleTemplates: async () => get<unknown>('/roles/templates'),
    proposeRoleTemplate: async (templateId) => { await post<unknown>(`/roles/templates/${id(templateId)}/propose`, {}) },
    memory: async query => get<unknown>(`/memory?${new URLSearchParams(Object.entries(query)).toString()}`),
    machine: async () => get<unknown>('/me/machine'),
    startMachine: async () => (await post<{ machine?: unknown }>('/me/machine/start', {})).machine,
    stopMachine: async () => (await post<{ machine?: unknown }>('/me/machine/stop', {})).machine,
    machineMembers: async () => get<unknown>('/machines/members'),
    schedules: async (query) => {
      const at = 'channelId' in query ? `?channelId=${id(query.channelId)}` : 'agentId' in query ? `?agentId=${id(query.agentId)}` : ''
      const body = await get<{ schedules?: unknown; timeZone?: unknown }>(`/schedules${at}`)
      const rows: unknown = body.schedules
      // A body that is no list is not served (C, 11/12 and on #211): refused, never read as « no task ».
      if (!Array.isArray(rows)) throw new ChatRefusal('the task list is not readable', 502, 'unreadable')
      // The space's zone, served beside the list (23/12): carried with it, checked where it is read.
      const listed: unknown[] = rows.map((row: unknown) => row)
      return body.timeZone === undefined ? listed : Object.assign(listed, { timeZone: body.timeZone })
    },
    pauseSchedule: async (scheduleId) => { await post<Record<string, unknown>>(`/schedules/${id(scheduleId)}/pause`, {}) },
    resumeSchedule: async (scheduleId) => { await post<Record<string, unknown>>(`/schedules/${id(scheduleId)}/resume`, {}) },
    runSchedule: async (scheduleId) => { await post<Record<string, unknown>>(`/schedules/${id(scheduleId)}/run`, {}) },
    deleteSchedule: async (scheduleId) => { await remove<Record<string, unknown>>(`/schedules/${id(scheduleId)}`) },
    deleteSkill: async (slug) => { await post<Record<string, unknown>>(`/skills/${id(slug)}/delete`, {}) },
    mounted: async () => {
      const body = await get<{ connectors?: unknown }>('/connectors')
      // A row of another shape is dropped: the page never offers what it cannot read.
      return (Array.isArray(body.connectors) ? body.connectors : []).filter((row): row is MountedConnector => {
        const c = row as Partial<MountedConnector> | null
        return c !== null && typeof c === 'object' && typeof c.server === 'string' && typeof c.module === 'string' && typeof c.enabled === 'boolean'
      })
    },
  }
}

/** @param row - a skill as served. @returns it when well-formed, else nothing (never a made-up skill). */
function skillOf(row: unknown): ChatSkill[] {
  const k = row as Partial<Record<keyof ChatSkill, unknown>> | null
  if (k === null || typeof k !== 'object') return []
  const { slug, name, description, body, version, updatedBy, updatedAt } = k
  if (typeof slug !== 'string' || slug === '' || typeof name !== 'string' || typeof description !== 'string'
    || typeof body !== 'string' || typeof version !== 'number' || !Number.isInteger(version)) return []
  return [{
    slug, name, description, body, version,
    ...(typeof updatedBy === 'string' ? { updatedBy } : {}),
    ...(typeof updatedAt === 'string' ? { updatedAt } : {}),
  }]
}

/** @param body - a skill write's answer. @returns the skill and the fields ignored. */
function writtenOf(body: Record<string, unknown>): SkillWritten {
  const skill = skillOf(body.skill)[0]
  if (skill === undefined) throw new ChatRefusal('the skill could not be read', 502)
  const ignored = Array.isArray(body.ignoredFields) ? body.ignoredFields.filter((f): f is string => typeof f === 'string') : []
  return { skill, ignoredFields: ignored }
}
