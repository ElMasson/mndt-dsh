/** The routes of « Mes PC » (contract §9): the caller's own PCs, and an administrator's three gestures. */
import type { MndtApiRequest, MndtApiResponse } from '../api.ts'
import { PC_REFUSALS, PcRefusal } from './hub.ts'
import type { PcHub, PcRefusalCode } from './hub.ts'
import { MAX_PCS } from './registry.ts'

/** What the space gives of its members' PCs. */
export interface PcLink {
  /** Undefined: asked for, but a setting is missing or does not read (told to the operator at start). */
  readonly hub?: PcHub
}

/** @param code - a refusal. @returns it as served. */
export function pcRefused(code: PcRefusalCode): MndtApiResponse {
  return { status: PC_REFUSALS[code][0], body: { error: PC_REFUSALS[code][1], code } }
}

/** What the routes need of the API. */
export interface PcRouteContext {
  readonly link: PcLink | undefined
  readonly identity: string
  readonly body: () => Record<string, unknown>
  /** @returns the refusal of a caller who does not administer the space. */
  readonly administer: () => Promise<MndtApiResponse | undefined>
}

/**
 * @param request - the request. @param path - its normalised path. @param context - the caller.
 * @returns the answer, or undefined for no such route.
 */
export async function pcRoute(request: MndtApiRequest, path: string, context: PcRouteContext): Promise<MndtApiResponse | undefined> {
  const mine = path === '/me/pcs' || path.startsWith('/me/pcs/')
  if (!mine && path !== '/pcs/summary' && path !== '/pcs/revoke' && path !== '/pcs/reset') return undefined
  const { link, identity } = context
  if (!mine) {
    const denied = await context.administer()
    if (denied !== undefined) return denied
  }
  // Off is a state the page reads, not a failure: it shows nothing of the PCs.
  if (link === undefined) return request.method === 'GET' && path === '/me/pcs' ? ok({ enabled: false, files: false, pcs: [], max: MAX_PCS }) : pcRefused('pc-disabled')
  if (link.hub === undefined) return pcRefused('pc-unavailable')
  try {
    return await served(request, path, context, link.hub, identity)
  } catch (error) {
    if (error instanceof PcRefusal) return { status: error.status, body: { error: error.message, code: error.code } }
    throw error
  }
}

function ok(body: Record<string, unknown>): MndtApiResponse {
  return { status: 200, body }
}

async function served(
  request: MndtApiRequest, path: string, context: PcRouteContext, hub: PcHub, identity: string,
): Promise<MndtApiResponse | undefined> {
  const { method } = request
  if (method === 'GET' && path === '/me/pcs') return ok({ enabled: true, files: false, pcs: hub.list(identity), max: MAX_PCS })
  if (method === 'GET' && path === '/me/pcs/journal') {
    const limit = request.query?.limit === undefined ? undefined : Number(request.query.limit)
    if (limit !== undefined && !(limit >= 1 && limit <= 200)) return { status: 400, body: { error: 'limit va de 1 à 200', code: 'bad-limit' } }
    return ok(await hub.journal(identity, {
      ...(request.query?.before === undefined ? {} : { before: request.query.before }), ...(limit === undefined ? {} : { limit }),
    }))
  }
  if (method === 'POST' && path === '/me/pcs/pairings/claim') return ok({ pairing: hub.claim(identity, context.body().code) })
  const pairing = /^\/me\/pcs\/pairings\/([^/]+)(?:\/(confirm|cancel))?$/.exec(path)
  if (pairing !== null) {
    const id = pairing[1] as string
    if (method === 'GET' && pairing[2] === undefined) return ok({ pairing: hub.pairing(identity, id) })
    if (method === 'POST' && pairing[2] === 'confirm') return ok({ pairing: hub.confirm(identity, id, context.body().name) })
    if (method === 'POST' && pairing[2] === 'cancel') { hub.cancel(identity, id); return ok({ ok: true }) }
    return undefined
  }
  const pc = /^\/me\/pcs\/([^/]+)(?:\/(rename|ping))?$/.exec(path)
  if (pc !== null) {
    const id = pc[1] as string
    if (method === 'DELETE' && pc[2] === undefined) { await hub.unlink(identity, id); return ok({ ok: true }) }
    if (method === 'POST' && pc[2] === 'rename') return ok({ pc: await hub.rename(identity, id, context.body().name) })
    if (method === 'POST' && pc[2] === 'ping') return ok({ ok: true, ...await hub.ping(identity, id) })
    return undefined
  }
  if (method === 'GET' && path === '/pcs/summary') return ok({ members: hub.summary().map(row => ({ ...row, reads30d: 0 })) })
  if (method === 'POST' && path === '/pcs/revoke') {
    const { member } = context.body()
    if (typeof member !== 'string' || member.trim() === '') return { status: 400, body: { error: 'member is required', code: 'bad-member' } }
    return ok({ ok: true, revoked: await hub.revokeAll(member) })
  }
  if (method === 'POST' && path === '/pcs/reset') {
    if (context.body().confirm !== true) return { status: 400, body: { error: 'confirm must be true', code: 'not-confirmed' } }
    return await hub.reset() ? ok({ ok: true }) : { status: 409, body: { error: 'le registre des PC est ouvert : rien à remettre à zéro', code: 'registry-open' } }
  }
  return undefined
}
