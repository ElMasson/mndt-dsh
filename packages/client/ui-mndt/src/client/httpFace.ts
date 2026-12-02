/**
 * Browser face backed by the product HTTP API.
 *
 * Behind the single sign-on front, the proxy proves the person on every request,
 * so the API is the only path that can attribute a page action to the right
 * identity. The in-process Remote stays available for local development, where
 * no proxy sits in front of the API.
 */
import { HostTimeout, readWithin } from './deadline.ts'
import type {
  ApprovalRow,
  MemberRow,
  BrowserAnswer,
  MachineShot,
  ScheduleRow,
  UsageReport,
  BriefRow,
  ConnectorRow,
  MemoryRow,
  MissionRow,
  MndtFace,
  OutcomeRow,
  PageStateRow,
  SearchRow,
  MandateRow,
  JournalAnswer,
  AutomationRow,
  AutomationsAnswer,
} from './face.ts'

/** Where the gateway mounts the API on the page origin. */
const BASE = '/mndt-api'

/** @param error - a thrown value. @returns its message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * One API call.
 * @param path - route below the mount point.
 * @param init - fetch options.
 * @returns the response.
 */
async function call(path: string, init?: RequestInit): Promise<Response> {
  if (init?.method !== undefined && init.method !== 'GET') return fetch(`${BASE}${path}`, { credentials: 'include', ...init })
  return readWithin(path, signal => fetch(`${BASE}${path}`, { credentials: 'include', ...init, signal }))
}

/** A call the Host refused: its reason as served, and the HTTP status that tells its kind. */
export class FaceRefusal extends Error {
  /**
   * @param message - the Host's `{ error }`, or the status said in words.
   * @param status - the HTTP status.
   */
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = 'FaceRefusal'
  }
}

/**
 * Read a JSON body and turn a refusal into a thrown error with its reason.
 * @param response - the API response.
 * @returns the parsed body.
 */
async function bodyOf<T>(response: Response): Promise<T> {
  const body: unknown = await response.json().catch(() => ({}))
  if (!response.ok) {
    const reason = typeof body === 'object' && body !== null && 'error' in body && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error
      : `the Host refused the call (${response.status})`
    const code = typeof body === 'object' && body !== null && 'code' in body && typeof (body as { code?: unknown }).code === 'string'
      ? (body as { code: string }).code
      : undefined
    throw new FaceRefusal(reason, response.status, code)
  }
  return body as T
}

/**
 * Run one call and report its outcome instead of throwing.
 * @param work - the call.
 * @returns the outcome the page renders.
 */
async function outcomeOf<T>(work: () => Promise<T>): Promise<OutcomeRow<T>> {
  try {
    return { ok: true, value: await work() }
  } catch (error) {
    if (!(error instanceof FaceRefusal)) return { ok: false, error: messageOf(error) }
    return { ok: false, error: messageOf(error), status: error.status, ...(error.code === undefined ? {} : { code: error.code }) }
  }
}

/** @param path - route. @param payload - JSON body. @returns one JSON POST. */
function post(path: string, payload: unknown, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  })
}

/**
 * Build the HTTP face.
 * @returns the face the page renders against.
 */
export function createHttpFace(): MndtFace {
  return {
    state: async (): Promise<PageStateRow> => (await bodyOf<{ page: PageStateRow }>(await call('/state'))).page,
    runMission: (kind, prompt) => outcomeOf(async () => {
      const body = await bodyOf<Record<string, unknown>>(await post('/missions', { kind, prompt }))
      return body as { readonly mission: never; readonly brief?: never }
    }),
    decide: (approvalId, decision, reason, options) => outcomeOf(async () => {
      // Only a screen that shows the whole proposal says so; a refusal never needs it.
      const shows = options?.showsProposal === true && decision === 'approved' ? { 'x-mndt-shows-proposal': '1' } : undefined
      const body = await bodyOf<{ approval: ApprovalRow }>(await post(`/approvals/${approvalId}/decide`, { decision, reason }, shows))
      return body.approval
    }),
    approveBrief: briefId => outcomeOf(async () => {
      const body = await bodyOf<{ brief: BriefRow }>(await post(`/briefs/${briefId}/approve`, {}))
      return body.brief
    }),
    remember: (scope, kind, text) => outcomeOf(async () => {
      const body = await bodyOf<{ memory: MemoryRow }>(await post('/memory', { scope, kind, text }))
      return body.memory
    }),
    connectors: async (): Promise<readonly ConnectorRow[]> => {
      const body = await bodyOf<{ connectors?: readonly ConnectorRow[] }>(await call('/connectors'))
      return body.connectors ?? []
    },
    members: async () => {
      const body = await bodyOf<{ members?: readonly MemberRow[] }>(await call('/members'))
      return body.members ?? []
    },
    grantMember: (subject, role) => outcomeOf(async () => {
      await call('/members/grant', { method: 'POST', body: JSON.stringify({ subject, role }) })
      return { subject, role }
    }),
    usage: async () => (await bodyOf<UsageReport>(await call('/usage'))),
    schedule: async () => (await bodyOf<ScheduleRow>(await call('/schedule'))),
    machineCapture: async url => (await bodyOf<MachineShot>(await call('/machines/capture', { method: 'POST', body: JSON.stringify({ url }) }))),
    browserAct: async input => (await bodyOf<BrowserAnswer>(await call('/machines/browser/act', { method: 'POST', body: JSON.stringify(input) }))),
    browserStop: async () => (await bodyOf<BrowserAnswer>(await call('/machines/browser/stop', { method: 'POST', body: JSON.stringify({}) }))),
    desktopAct: async input => (await bodyOf<BrowserAnswer>(await call('/machines/desktop/act', { method: 'POST', body: JSON.stringify(input) }))),
    desktopStop: async () => (await bodyOf<BrowserAnswer>(await call('/machines/desktop/stop', { method: 'POST', body: JSON.stringify({}) }))),
    setSchedule: async at => (await bodyOf<ScheduleRow>(await call('/schedule', { method: 'POST', body: JSON.stringify({ at }) }))),
    createMandate: input => outcomeOf(async () => {
      const body = await bodyOf<MandateRow>(await post('/mandates', input))
      return body
    }),
    signMandate: id => outcomeOf(async () => {
      const body = await bodyOf<MandateRow>(await post(`/mandates/${encodeURIComponent(id)}/sign`, {}))
      return body
    }),
    retireMandate: id => outcomeOf(async () => {
      const body = await bodyOf<MandateRow>(await post(`/mandates/${encodeURIComponent(id)}/retire`, {}))
      return body
    }),
    journal: async format => (await bodyOf<JournalAnswer>(await call(`/journal?format=${format}`))),
    automations: async () => {
      const response = await call('/automations')
      const body = await bodyOf<AutomationsAnswer>(response)
      // The server's clock, from the response's Date header (set by Node, passed by the gateway).
      const date = response.headers.get('date')
      return date === null || date === '' ? body : { ...body, serverAt: date }
    },
    saveAutomation: input => outcomeOf(async () => {
      const body = await bodyOf<{ automation: AutomationRow }>(await post('/automations', input))
      return body.automation
    }),
    toggleAutomation: (id, enabled) => outcomeOf(async () => {
      const body = await bodyOf<{ automation: AutomationRow }>(await post(`/automations/${encodeURIComponent(id)}/toggle`, { enabled }))
      return body.automation
    }),
    runAutomationNow: id => outcomeOf(async () => {
      const body = await bodyOf<{ outcome: string; mission?: MissionRow }>(await post(`/automations/${encodeURIComponent(id)}/run`, {}))
      return { outcome: body.outcome, ...(body.mission === undefined ? {} : { mission: body.mission }) }
    }),
    revokeMember: subject => outcomeOf(async () => {
      await call('/members/revoke', { method: 'POST', body: JSON.stringify({ subject }) })
      return { subject, role: 'none' }
    }),
    search: async (query) => {
      const body = await bodyOf<{ hits?: unknown; memoryUnavailable?: unknown }>(await call('/search?q=' + encodeURIComponent(query)))
      if (!Array.isArray(body.hits)) throw new Error('unreadable search')
      return { hits: body.hits as readonly SearchRow[], memoryUnavailable: body.memoryUnavailable === true }
    },
    cancelMission: missionId => outcomeOf(async () => {
      const body = await bodyOf<MissionRow>(await call(`/missions/${encodeURIComponent(missionId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({}),
      }))
      return body
    }),
    retryMission: missionId => outcomeOf(async () => {
      const body = await bodyOf<{ mission: MissionRow }>(await call(`/missions/${encodeURIComponent(missionId)}/retry`, {
        method: 'POST',
        body: JSON.stringify({}),
      }))
      return body.mission
    }),
    shareMission: (missionId, visibility) => outcomeOf(async () => {
      const body = await bodyOf<{ mission: MissionRow }>(await call(`/missions/${encodeURIComponent(missionId)}/visibility`, {
        method: 'POST',
        body: JSON.stringify({ visibility }),
      }))
      return body.mission
    }),
    shareMemory: (memoryId, scope) => outcomeOf(async () => {
      const body = await bodyOf<{ memory: MemoryRow }>(await call(`/memory/${encodeURIComponent(memoryId)}/scope`, {
        method: 'POST',
        body: JSON.stringify({ scope }),
      }))
      return body.memory
    }),
  }
}

/**
 * Ask whether the gateway serves the API on this origin.
 * @returns true when the per-user path is available.
 */
export async function available(): Promise<boolean> {
  return (await probe()) === 'served'
}

/** What the gateway says of the API on this origin. */
export type Probe = 'served' | 'absent' | 'down'

/**
 * Tell a workstation without the API (`absent`) from a workspace that does not answer (`down`):
 * a gateway status, a network failure or no answer within the deadline. A down workspace keeps
 * the HTTP face, so that « Réessayer » reaches it again once it is back.
 * @returns the probe.
 */
export async function probe(): Promise<Probe> {
  try {
    const response = await readWithin('/health', signal => fetch(`${BASE}/health`, { credentials: 'include', signal }))
    if (response.ok) return 'served'
    return response.status === 502 || response.status === 503 || response.status === 504 ? 'down' : 'absent'
  } catch (failure) {
    return failure instanceof TypeError || failure instanceof HostTimeout ? 'down' : 'absent'
  }
}
