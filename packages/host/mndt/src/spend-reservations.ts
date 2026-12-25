/**
 * What each agent's turns and task runs in flight may still spend, in memory.
 *
 * An agent's monthly ceiling is read from what was published (spentThisMonth):
 * a conversation's turn and a task's run of one agent, checked on the same
 * snapshot, could each pass and together go over it. Each one reserves its
 * bound when it starts (a run: its eurPerRun; a turn: an estimate, its cost
 * being unknown before it ends) and releases it when it ends; the ceiling is
 * checked against what was spent plus what is reserved. One process holds the
 * turns and the runs (the workbench), so this map is the whole truth.
 */

/** What a conversation's turn reserves: an estimate (a turn has no bound of its own), never more than what remains. */
export const TURN_RESERVE_EUR = 0.5

const reserved = new Map<string, number>()

/** @param agentId - an agent. @returns what its turns and runs in flight have reserved, in euros. */
export function reservedFor(agentId: string): number {
  return reserved.get(agentId) ?? 0
}

/**
 * @param agentId - an agent.
 * @param eur - what this turn or run reserves.
 * @returns its release, to call once when it ends (a second call does nothing).
 */
export function reserveSpend(agentId: string, eur: number): () => void {
  const amount = Number.isFinite(eur) && eur > 0 ? eur : 0
  reserved.set(agentId, reservedFor(agentId) + amount)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = Math.max(0, reservedFor(agentId) - amount)
    if (left === 0) reserved.delete(agentId)
    else reserved.set(agentId, left)
  }
}

/** What a check made in the same step as its reservation answered. */
export type Reserved =
  | { readonly refused: string }
  | { readonly eur: number; readonly spent: number; readonly release: () => void }

/**
 * Read the published spend and what is in flight, decide, and reserve, in ONE synchronous
 * step: no await between the reading and the reservation, so two contenders of one agent
 * (a turn, a task run) never both pass on the same reading. A reservation is released only
 * after its spend was written (the callers release in their `finally`, after the turn or the
 * run is published): between the two, it may be counted twice, never missed.
 * @param agentId - the agent. @param publishedNow - what it spent this month as published, read synchronously.
 * @param decide - from what it spent plus what is reserved: a refusal, or what to reserve.
 * @returns the refusal, or the reservation with its release.
 */
export function reserveWithin(
  agentId: string,
  publishedNow: () => number,
  decide: (spent: number) => { readonly refused: string } | { readonly eur: number },
): Reserved {
  const spent = publishedNow() + reservedFor(agentId)
  const decided = decide(spent)
  if ('refused' in decided) return decided
  return { eur: decided.eur, spent, release: reserveSpend(agentId, decided.eur) }
}
