/**
 * What a member who leaves takes with them, besides their domains and connections
 * (members/changes.ts): their turns waiting or running stop, their missions stop,
 * their tasks' runs stop and their tasks pause, their computer is turned off. Each step is without effect
 * done twice; one that fails throws, and the members' changes follower tries it again.
 * A turn that slips through is refused at its next step all the same (turns.ts reads
 * its author's role again).
 */

/** The parts of the workbench a departure stops. */
export interface Leaving {
  readonly turns?: { stop(filter: { readonly author: string }): number }
  /** The missions they started (runner.ts): each fails « stopped », what it used counted. */
  readonly missions?: { stop(filter: { readonly createdBy: string }): number }
  readonly tasks?: { stopRequester(subject: string): Promise<{ readonly stopped: number; readonly paused: number }> }
  readonly machines?: { readonly baseUrl: string; readonly token: string; readonly timeoutMs?: number }
  readonly warn: (line: string) => void
}

/** At most this long for a computer to stop: its container removed, nothing more. */
const COMPUTER_STOP_MS = 15_000

/**
 * @param parts - the turns, the tasks and the machine service, when the space has them.
 * @returns the stopping of what a person who leaves started; throws when a part could not.
 */
export function stopWhatTheyStarted(parts: Leaving): (subject: string) => Promise<void> {
  return async (subject) => {
    const turns = parts.turns?.stop({ author: subject }) ?? 0
    const missions = parts.missions?.stop({ createdBy: subject }) ?? 0
    const failed: string[] = []
    let tasks = ''
    if (parts.tasks !== undefined) {
      try {
        const done = await parts.tasks.stopRequester(subject)
        tasks = `, ${done.stopped} task run(s) stopped, ${done.paused} task(s) paused`
      } catch (error: unknown) {
        failed.push(`their tasks (${error instanceof Error ? error.name : 'error'})`)
      }
    }
    if (parts.machines !== undefined) {
      const { baseUrl, token, timeoutMs } = parts.machines
      const off = await fetch(`${baseUrl.replace(/\/$/, '')}/pcs/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-machine-token': token },
        body: JSON.stringify({ identity: subject }),
        signal: AbortSignal.timeout(Math.min(timeoutMs ?? COMPUTER_STOP_MS, COMPUTER_STOP_MS)),
      }).then(answer => answer.ok, () => false)
      if (!off) failed.push('their computer')
    }
    if (turns > 0 || missions > 0 || tasks !== '') {
      parts.warn(`mndt members: ${subject} left: ${turns} turn(s) stopped, ${missions} mission(s) stopped${tasks}`)
    }
    if (failed.length > 0) throw new Error(`${failed.join(' and ')} could not be stopped`)
  }
}
