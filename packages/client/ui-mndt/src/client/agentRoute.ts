/**
 * Whether an agent's model route is said unreachable (`routeUnreachable`, `GET /agents`). The core
 * serves the mark only while it lasts, so the page compares no clock: served and readable, it is
 * shown; absent or of another shape, nothing is claimed. It moves from the agent to its route inside
 * the core: what the page reads is the mark served on the agent, whichever way it was set.
 */
import type { ChatAgent } from './chat.ts'

/** @param agent - an agent as served. @returns whether its model route is said unreachable. */
export function routeDown(agent: Pick<ChatAgent, 'routeUnreachable'>): boolean {
  const mark = agent.routeUnreachable
  if (typeof mark !== 'object' || mark === null) return false
  const { until } = mark as { readonly until?: unknown }
  return typeof until === 'string' && !Number.isNaN(Date.parse(until))
}
