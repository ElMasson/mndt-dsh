/** The routes of Administration → Connecteurs, once their caller is allowed (rights.write, asked by api.ts). */
import type { ConnectorsAdmin } from './admin.ts'
import { CONNECTOR_REFUSALS, ConnectorRefusal } from './types.ts'

/** An answer: its status and its JSON body. */
export interface ConnectorsAnswer {
  readonly status: number
  readonly body: unknown
}

/** @param code - a refusal. @param reason - a failed probe's reason. @returns its answer: the host's fixed words. */
export function connectorRefusal({ code, reason }: Pick<ConnectorRefusal, 'code' | 'reason'>): ConnectorsAnswer {
  const { status, error } = CONNECTOR_REFUSALS[code]
  return { status, body: { error, code, ...(reason === undefined ? {} : { reason }) } }
}

/** @param body - a request's text, which may hold a key: never quoted in an error. @returns its object. */
function inputOf(body: string | undefined): Readonly<Record<string, unknown>> {
  let parsed: unknown
  try { parsed = JSON.parse(body ?? '') } catch { throw new ConnectorRefusal('invalid-input') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new ConnectorRefusal('invalid-input')
  return parsed as Record<string, unknown>
}

/** @param path - a request's path. @returns whether it is one of these routes'. */
export function isConnectorsPath(path: string): boolean {
  return path === '/admin/connectors' || path.startsWith('/admin/connectors/')
}

/**
 * @param admin - the space's connectors. @param request - the request. @param actor - its caller, already allowed.
 * @returns the answer, or undefined when there is no such route.
 */
export async function connectorsRoute(
  admin: ConnectorsAdmin,
  request: { readonly method: string; readonly path: string; readonly body?: string },
  actor: string,
): Promise<ConnectorsAnswer | undefined> {
  const [id, verb, ...rest] = request.path.split('/').slice(3)
  if (rest.length > 0) return undefined
  const route = `${request.method} ${id === undefined ? '' : ':id'}${verb === undefined ? '' : `/${verb}`}`
  try {
    switch (route) {
      case 'GET ': return { status: 200, body: await admin.list() }
      case 'POST ': return { status: 201, body: { connector: await admin.create(inputOf(request.body), actor) } }
      case 'POST :id/auth': return { status: 200, body: { connector: await admin.authenticate(id ?? '', inputOf(request.body), actor) } }
      case 'POST :id/probe': return { status: 200, body: await admin.probe(id ?? '', actor) }
      case 'PATCH :id': return { status: 200, body: { connector: await admin.update(id ?? '', inputOf(request.body), actor) } }
      case 'DELETE :id': await admin.remove(id ?? '', actor); return { status: 204, body: undefined }
      default: return undefined
    }
  } catch (error) {
    if (error instanceof ConnectorRefusal) return connectorRefusal(error)
    throw error
  }
}
