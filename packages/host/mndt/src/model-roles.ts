/**
 * Which model plays each step of a turn, by its role (decision of Stéphane,
 * 26/11 and 27/11): Qwen on our H100 for the volume (workers, peers, scheduled
 * runs, missions), an API for framing, checking and judging (the verifier, the
 * synthesis, the council's framing and synthesis, the briefing); the author,
 * the reading of advice and the council's members keep their own agent's model.
 *
 * The space's policy is a file, `roles.json` beside `grants.json`, read at each
 * turn: route names, each a `provider/model` that may name a variable of the
 * space's model.env (`${VLLM_QWEN_MODEL}`), and for each role a route name or
 * `agent`, and what one mission may cost (`missionEurMax`). No variable naming
 * the file: every step keeps its agent's model, as before. A file that is gone or
 * does not read (an unknown role, an unknown or unpriced route, an author that
 * is not `agent`, a route whose variable is empty) refuses the turn, said; never
 * a silent fallback. A space without Qwen declares no such route: create-tenant.sh
 * renders the default policy from what its model.env configures.
 */
import { readFile } from 'node:fs/promises'
import { MAX_EUR_PER_COORDINATED_TURN, priceOf } from './core/index.ts'
import type { Agent, PriceGrid } from './core/index.ts'

/** The roles a step can play. */
export const STEP_ROLES = [
  'author', 'worker', 'peer', 'helpReading', 'verifier', 'synthesis', 'council', 'councilMember', 'scheduled', 'mission', 'briefing',
] as const
export type StepRole = typeof STEP_ROLES[number]

/** A route a role may take: the model of a provider declared in the space's routes. */
export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

/** The space's policy, once read. */
export interface ModelRoles {
  readonly routes: Readonly<Record<string, ModelRoute>>
  /** By role: a route name, or « agent ». A role absent is « agent ». */
  readonly roles: Readonly<Partial<Record<StepRole, string>>>
  /** The most one mission or briefing may cost, in euros: it has no agent, so no monthly ceiling. Required to run one. */
  readonly missionEurMax?: number
  /**
   * By route name, what a step does while that route is marked unreachable: the
   * name of the route it takes instead (paid, at its price), or « refuse » (no
   * call). A route absent here is called all the same, and fails by itself.
   */
  readonly onUnreachable?: Readonly<Record<string, string>>
}

/** Where a step is played, once its role and its route's state are known. */
export interface Played extends ModelRoute {
  /** The route's name, absent for the agent's own model. */
  readonly route?: string
  /** The unreachable route it is the fallback of. */
  readonly fallbackFrom?: string
  /** Its route is marked and the policy gives no way round: no call is made. */
  readonly unreachable?: true
}

/** No policy: every step keeps its agent's model. */
export const NO_MODEL_ROLES: ModelRoles = { routes: {}, roles: {} }

/** What reading the policy gave. */
export type ModelRolesRead =
  | { readonly ok: true; readonly policy: ModelRoles }
  | { readonly ok: false; readonly reason: string }

const ROUTE_NAME = /^[a-z][a-z0-9-]{0,31}$/
const PROVIDER = /^[a-z0-9][a-z0-9-]{0,62}$/
/** A model's name, as served on a step (Turn.model): never an address, a query or a key. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const VARIABLE = /\$\{([A-Z_][A-Z0-9_]*)\}/g

/**
 * @param text - the file's text, or undefined when there is none.
 * @param env - where the routes' variables are read (the workbench's environment, from model.env).
 * @param prices - the space's price grid: a route without a price is refused.
 * @returns the policy, or why it does not read.
 */
export function parseModelRoles(
  text: string | undefined, env: Readonly<Record<string, string | undefined>>, prices: PriceGrid,
): ModelRolesRead {
  if (text === undefined) return { ok: true, policy: NO_MODEL_ROLES }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'roles.json n’est pas un JSON valide' }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'roles.json doit être un objet { routes, roles }' }
  const { routes: rawRoutes = {}, roles: rawRoles = {}, ...rest } = raw as Record<string, unknown>
  const unknownKeys = Object.keys(rest).filter(key => !key.startsWith('_') && key !== 'onUnreachable' && key !== 'missionEurMax')
  if (unknownKeys.length > 0) return { ok: false, reason: `roles.json : clé inconnue ${unknownKeys.join(', ')}` }
  if (rawRoutes === null || typeof rawRoutes !== 'object' || Array.isArray(rawRoutes)) return { ok: false, reason: 'roles.json : routes doit être un objet' }
  if (rawRoles === null || typeof rawRoles !== 'object' || Array.isArray(rawRoles)) return { ok: false, reason: 'roles.json : roles doit être un objet' }
  const routes: Record<string, ModelRoute> = {}
  for (const [name, value] of Object.entries(rawRoutes as Record<string, unknown>)) {
    if (!ROUTE_NAME.test(name) || name === 'agent') return { ok: false, reason: `roles.json : nom de route invalide « ${name} »` }
    if (typeof value !== 'string') return { ok: false, reason: `roles.json : la route ${name} doit être « fournisseur/modèle »` }
    let empty: string | undefined
    const expanded = value.replace(VARIABLE, (_whole, variable: string) => {
      const found = (env[variable] ?? '').trim()
      if (found === '') empty ??= variable
      return found
    })
    if (empty !== undefined) return { ok: false, reason: `roles.json : la route ${name} nomme une variable vide de model.env (${empty})` }
    const slash = expanded.indexOf('/')
    const provider = slash < 0 ? '' : expanded.slice(0, slash)
    const model = slash < 0 ? '' : expanded.slice(slash + 1)
    if (!PROVIDER.test(provider) || !MODEL.test(model) || model.includes('://')) return { ok: false, reason: `roles.json : la route ${name} doit être « fournisseur/modèle », pas « ${value} »` }
    if (priceOf(prices, { provider, model }) === undefined) return { ok: false, reason: `roles.json : la route ${name} (${provider}/${model}) n’a pas de prix dans prices.json` }
    routes[name] = { provider, model }
  }
  const roles: Partial<Record<StepRole, string>> = {}
  for (const [role, value] of Object.entries(rawRoles as Record<string, unknown>)) {
    if (!(STEP_ROLES as readonly string[]).includes(role)) return { ok: false, reason: `roles.json : rôle inconnu « ${role} » (connus : ${STEP_ROLES.join(', ')})` }
    if (typeof value !== 'string' || (value !== 'agent' && !Object.hasOwn(routes, value))) {
      return { ok: false, reason: `roles.json : le rôle ${role} nomme une route inconnue « ${String(value)} »` }
    }
    // The author keeps its agent's model: so does the guard between an author and its verifier (same-model).
    if (role === 'author' && value !== 'agent') return { ok: false, reason: 'roles.json : l’auteur garde le modèle de son agent (author: "agent")' }
    roles[role as StepRole] = value
  }
  const rules = rest.onUnreachable === undefined ? {} : rest.onUnreachable
  if (rules === null || typeof rules !== 'object' || Array.isArray(rules)) return { ok: false, reason: 'roles.json : onUnreachable doit être un objet' }
  for (const [name, value] of Object.entries(rules)) {
    if (!Object.hasOwn(routes, name)) return { ok: false, reason: `roles.json : onUnreachable nomme une route inconnue « ${name} »` }
    if (value === 'refuse') continue
    if (typeof value !== 'string' || !Object.hasOwn(routes, value) || value === name) {
      return { ok: false, reason: `roles.json : onUnreachable.${name} doit être une autre route, ou « refuse »` }
    }
    // One step, never a chain: the route of a fallback must itself be the last.
    if (Object.hasOwn(rules, value)) return { ok: false, reason: `roles.json : onUnreachable.${name} va vers ${value}, qui a lui-même un repli : un seul repli` }
  }
  const bound = rest.missionEurMax
  if (bound !== undefined && (typeof bound !== 'number' || !Number.isFinite(bound) || bound <= 0 || bound > MAX_EUR_PER_COORDINATED_TURN)) {
    return { ok: false, reason: `roles.json : missionEurMax doit être un montant en euros, de 0 (exclu) à ${MAX_EUR_PER_COORDINATED_TURN}` }
  }
  const onUnreachable = rules as Record<string, string>
  return {
    ok: true,
    policy: {
      routes, roles,
      ...(Object.keys(onUnreachable).length === 0 ? {} : { onUnreachable }),
      ...(bound === undefined ? {} : { missionEurMax: bound as number }),
    },
  }
}

/**
 * @param policy - the space's policy.
 * @param role - the step's role.
 * @param agent - the agent that plays it.
 * @returns the model that plays it: the role's route, or the agent's own.
 */
export function resolveModel(policy: ModelRoles, role: StepRole, agent: Pick<Agent, 'provider' | 'model'>): ModelRoute & { readonly route?: string } {
  const name = policy.roles[role] ?? 'agent'
  const route = name === 'agent' ? undefined : policy.routes[name]
  return route === undefined ? { provider: agent.provider, model: agent.model } : { ...route, route: name }
}

/**
 * @param policy - the space's policy. @param role - the step's role. @param agent - the agent that plays it.
 * @param marked - whether a route is marked unreachable now.
 * @returns where the step is played: its role's route; while that route is
 * marked, the one the policy declares instead. An agent's own model is never
 * replaced (it answers on it, or says it cannot).
 */
export function playedOn(
  policy: ModelRoles, role: StepRole, agent: Pick<Agent, 'provider' | 'model'>, marked: (route: ModelRoute) => boolean,
): Played {
  const chosen = resolveModel(policy, role, agent)
  if (chosen.route === undefined || !marked(chosen)) return chosen
  const rule = policy.onUnreachable?.[chosen.route]
  if (rule === undefined) return chosen
  const instead = rule === 'refuse' ? undefined : policy.routes[rule]
  if (instead === undefined || marked(instead)) return { ...chosen, unreachable: true }
  return { ...instead, route: rule, fallbackFrom: chosen.route }
}

/**
 * The role of a step of a turn, from its suffix (turns.ts: '' the author,
 * r its revision, v the verifier, w1… a worker, s the synthesis, h1a… a
 * peer's advice, hr1… the reading of the advice, cf/cs the council's framing
 * and synthesis, cpa…/cca… a member's position and critique).
 * @param suffix - the step's suffix.
 * @returns its role.
 * @throws on a suffix no step uses: a new step must be given its role here.
 */
/**
 * The calls that write the text a person reads (14th A): the answer, the synthesis, a peer's
 * advice, the reading of the advices, a council member's position or critique, the council's
 * decision. They reason « low » where their model offers it; the checks, the correction, the
 * workers, the council's framing (and every service call) stay at none.
 * @param suffix - a call's suffix in the turn (turns.ts). @returns whether it drafts.
 */
export function draftingStep(suffix: string): boolean {
  return suffix === '' || suffix === 's' || suffix === 'cs' || /^hr\d+$/.test(suffix) || /^h\d+[ab]$/.test(suffix) || /^c[pc][a-d]$/.test(suffix)
}

export function stepRole(suffix: string): StepRole {
  if (suffix === '' || suffix === 'r') return 'author'
  // v2: the verifier asked once more when its verdict could not be read (C on #214).
  if (suffix === 'v' || suffix === 'v2') return 'verifier'
  if (suffix === 's') return 'synthesis'
  if (suffix === 'cf' || suffix === 'cs') return 'council'
  if (/^c[pc][a-d]$/.test(suffix)) return 'councilMember'
  if (/^w\d+$/.test(suffix)) return 'worker'
  if (/^hr\d+$/.test(suffix)) return 'helpReading'
  if (/^h\d+[ab]$/.test(suffix)) return 'peer'
  throw new Error(`no step role for the suffix « ${suffix} »`)
}


/**
 * @param file - roles.json, or undefined when the space declares none.
 * @param env - the workbench's environment.
 * @param prices - the price grid.
 * @returns the policy as it reads now (the file is read at each call).
 */
export async function readModelRoles(
  file: string | undefined, env: Readonly<Record<string, string | undefined>>, prices: PriceGrid,
): Promise<ModelRolesRead> {
  if (file === undefined || file === '') return { ok: true, policy: NO_MODEL_ROLES }
  let text: string | undefined
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    // The variable names a policy: a file gone is never « no policy », or every
    // role would silently fall back to its agent's model (C on #178). Only an
    // unset variable means no policy.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: 'roles.json est absent de l’espace' }
    return { ok: false, reason: 'roles.json ne se lit pas' }
  }
  return parseModelRoles(text, env, prices)
}
