/**
 * The space's briefing as a scheduled task of @briefing (tasks PR 3): how it is
 * written, what it reads, and the one-time passage from the automation
 * `auto_briefing` to it. Set by the host, never by a card (Schedule.kind).
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { inAutomations } from './automations.ts'
import type { Automation } from './automations.ts'
import { openTools } from './open-tools.ts'
import { isServerName, readingPolicy } from './tool-policy.ts'
import type { ToolPolicy } from './tool-policy.ts'
import { wallClock } from './core/index.ts'
import type { ScheduleCadence, WorkbenchService } from './core/index.ts'

/** The briefing's agent, its task's title and its bounds. */
export const BRIEFING_AGENT = { handle: 'briefing', name: 'Briefing', provider: 'scaleway-genapi', model: 'glm-5.3', eurPerMonth: 5 } as const
export const BRIEFING_TITLE = 'Briefing du matin'
export const BRIEFING_EUR_PER_RUN = 0.5

/**
 * What @briefing may read when it is made: the catalog's reading connectors
 * (tests/briefingTask.spec.ts holds this list to the catalog). At each run, those
 * actually mounted, by their reading tools only (readingTools).
 */
export const BRIEFING_CONNECTORS = ['dolibarr', 'office365', 'qonto', 'swing'] as const

/** What the task asks, every time. */
export const BRIEFING_INSTRUCTIONS = [
  'Prépare le briefing du jour pour la personne qui te l’a demandé : agenda et réunions du jour, courriers sans réponse, comptes à risque, échéances, décisions en attente.',
  'Va à l’essentiel : ce qui demande une action ou une décision d’abord, le reste en une ligne. N’écris que ce que tu as lu ; cite d’où vient chaque point, par le nom que les gens lui donnent (« messagerie », « banque », « facturation », « tâches »).',
  'N’invente jamais un nom, un montant, une date ni un numéro : un identifiant que tu n’as pas lu n’apparaît pas.',
  'Une rubrique dont la source n’est pas accessible tient en une seule mention (« Courriers : messagerie non accessible »), sans liste vide ni excuse.',
  'Si aucune source n’est accessible, réponds en trois lignes au plus : ce qui manque, ce qu’il faut brancher, et les décisions en attente s’il y en a.',
].join('\n')

/**
 * The reading tools of the mounted connectors: their descriptors' `read` list,
 * which the catalog alone sets (mount-connector.sh --preset). A connector without
 * one brings nothing, whatever its name or its other tools, and neither does the
 * agents' computer. What the briefing, the missions and the automations may call.
 * @param folder - the connectors' descriptors.
 * @returns by server, the patterns (`list_*`) of its reading tools.
 */
export function readingTools(folder: string): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, readonly string[]>()
  let names: string[]
  try {
    names = readdirSync(folder).filter(name => name.endsWith('.json'))
  } catch {
    return found
  }
  for (const name of names) {
    const server = name.slice(0, -'.json'.length)
    if (!isServerName(server) || server === 'machine') continue
    try {
      const { read } = JSON.parse(readFileSync(join(folder, name), 'utf8')) as { read?: unknown }
      // The host's own facts server only reads, and its descriptor is not the catalog's.
      const patterns = server === 'workbench_facts' ? ['workbench_facts'] : read
      if (Array.isArray(patterns) && patterns.length > 0 && patterns.every(pattern => typeof pattern === 'string' && /^[a-z0-9_]+\*?$/.test(pattern))) {
        found.set(server, patterns as string[])
      }
    } catch {
      // A descriptor that does not read brings nothing.
    }
  }
  return found
}

/**
 * The policy of a mission or an automation on a team instance. It has no agent,
 * so no connector ticked for it: the catalog's reading tools of the connectors
 * mounted now, the facts and the cards, by name. Never the agents' computer,
 * never a connector mounted by hand.
 * @param folder - the connectors' descriptors.
 * @returns the policy.
 */
export function missionPolicy(folder: string): ToolPolicy {
  return readingPolicy(readingTools(folder), openTools(folder))
}

/** @param item - the automation. @returns its cadence as a task's, or undefined for a test clock. */
export function cadenceOf(item: Pick<Automation, 'at' | 'days' | 'everyMinutes'>): ScheduleCadence | undefined {
  if (item.everyMinutes !== undefined) return undefined
  // An automation counts its days from Sunday (0), a task from Monday (1) to Sunday (7).
  return item.days === undefined || item.days.length === 0
    ? { every: 'day', at: item.at }
    : { every: 'week', days: item.days.map(day => (day === 0 ? 7 : day)).sort((a, b) => a - b), at: item.at }
}

/**
 * The last slot the automation handled, so that the task neither runs it again
 * nor skips it: today's when it already started today; otherwise the moment just
 * before today's, so that today's is still the task's (run within its window).
 * @param item - the automation. @param now - the moment. @param timeZone - the instance's zone.
 * @returns the moment, ISO.
 */
export function handledSlot(item: Pick<Automation, 'at' | 'lastFiredDate'>, now: Date, timeZone: string): string {
  const wall = wallClock(now, timeZone)
  const [hour, minute] = item.at.split(':').map(Number) as [number, number]
  const today = `${wall.year}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`
  // Today's slot, from now by the clock's difference (no zone changes between the two minutes that matter here).
  const slot = new Date(now.getTime() - (((wall.hour * 60) + wall.minute) - ((hour * 60) + minute)) * 60_000)
  slot.setUTCSeconds(0, 0)
  return (item.lastFiredDate === today ? slot : new Date(slot.getTime() - 60_000)).toISOString()
}

/**
 * Pass the automation `auto_briefing` to a task of @briefing, once. As one step
 * among the registry's writers: the task first (one write, once only), then the
 * automation out of the registry, so that the scheduler can never start both. A
 * stop between the two is finished at the next call. A test clock is left alone.
 * @param service - the product service. @param path - the registry. @param legacyAt - the older briefing hour.
 * @param space - its owners, its zone, the moment.
 * @returns what was done, for the operator's log, or undefined when there was nothing to do.
 */
export function migrateBriefing(
  service: Pick<WorkbenchService, 'createBriefingTask'>,
  path: string,
  legacyAt: string | undefined,
  space: { readonly owners: ReadonlySet<string>; readonly timeZone: string; readonly now: Date },
): Promise<string | undefined> {
  return inAutomations(path, legacyAt, async (items, write) => {
    const item = items.find(candidate => candidate.id === 'auto_briefing')
    const cadence = item === undefined ? undefined : cadenceOf(item)
    const first = [...space.owners].sort()[0]
    if (item === undefined || cadence === undefined || first === undefined) return undefined
    // As it was: active only when an owner enabled it; asked by that owner, else by the first.
    const enabledBy = item.enabledBy !== undefined && space.owners.has(item.enabledBy) ? item.enabledBy : undefined
    const made = await service.createBriefingTask({
      owner: enabledBy ?? first,
      active: item.enabled && enabledBy !== undefined,
      agent: { ...BRIEFING_AGENT, connectors: [...BRIEFING_CONNECTORS] },
      title: BRIEFING_TITLE,
      instructions: BRIEFING_INSTRUCTIONS,
      cadence,
      eurPerRun: BRIEFING_EUR_PER_RUN,
      lastSlotAt: handledSlot(item, space.now, space.timeZone),
    })
    if (made === 'handle-retired') return 'mndt: the briefing stays an automation: an agent @briefing was retired, its handle is taken'
    await write(items.filter(candidate => candidate.id !== 'auto_briefing'))
    return made === 'already' ? 'mndt: auto_briefing taken out of the registry: its task was already made' : `mndt: auto_briefing is now the task ${made.id} of @${BRIEFING_AGENT.handle} (${made.state})`
  })
}
