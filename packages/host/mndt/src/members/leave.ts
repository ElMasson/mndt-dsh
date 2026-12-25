/**
 * What a member who leaves takes with them, besides their domains and connections
 * (members/changes.ts): their turns waiting or running stop, their missions stop,
 * their tasks' runs stop and their tasks pause, their computer is turned off. Each
 * step is without effect done twice; one that fails throws, and the members' changes
 * follower tries it again.
 * A turn that slips through is refused at its next step all the same (turns.ts reads
 * its author's role again).
 */

/** The parts of the workbench a departure stops. */
export interface Leaving {
  readonly turns?: { stop(filter: { readonly author: string; readonly before?: number }): number }
  /** The missions they started (runner.ts): each fails « stopped », what it used counted. */
  readonly missions?: { stop(filter: { readonly createdBy: string; readonly before?: number }): number }
  readonly tasks?: { stopRequester(subject: string, before?: number): Promise<{ readonly stopped: number; readonly paused: number }> }
  readonly machines?: { readonly baseUrl: string; readonly token: string; readonly timeoutMs?: number }
  /** Their pending cards that engaged them alone, closed (core/service.ts closeCardsOfRequester): a departure only. */
  readonly cards?: { closeCardsOfRequester(subject: string): Promise<readonly unknown[]> }
  readonly warn: (line: string) => void
}

/** At most this long for a computer to stop: its container removed, nothing more. */
const COMPUTER_STOP_MS = 15_000

/**
 * Why a person's work stops: they left (gone), or they hold the Lecteur's role now and
 * write no more (viewer: their cards stay, the team's to decide or theirs to reject).
 */
export type StopReason = 'gone' | 'viewer'

/** How a departure stops things: the work first, for everyone, then the computers. */
export interface Stopping {
  /**
   * Stop what the person started before `before` (performance.now(), taken just before the
   * role table was read): their turns, their missions, their tasks' runs; their tasks pause.
   * Throws when a part could not: tried again.
   */
  work(subject: string, before: number, why?: StopReason): Promise<void>
  /** Turn their computer off. Throws when it could not: tried again. */
  computer?(subject: string): Promise<void>
  /** A person who left: close their pending cards that engaged them alone. Throws when it could not: tried again. */
  cards?(subject: string): Promise<void>
}

/**
 * @param parts - the turns, the missions, the tasks and the machine service, when the space has them.
 * @returns the stopping of what a person who leaves started.
 */
export function stopWhatTheyStarted(parts: Leaving): Stopping {
  const machines = parts.machines
  return {
    async work(subject, before, why = 'gone') {
      const turns = parts.turns?.stop({ author: subject, before }) ?? 0
      const missions = parts.missions?.stop({ createdBy: subject, before }) ?? 0
      let tasks = ''
      let failed: string | undefined
      if (parts.tasks !== undefined) {
        try {
          const done = await parts.tasks.stopRequester(subject, before)
          tasks = `, ${done.stopped} task run(s) stopped, ${done.paused} task(s) paused`
        } catch (error: unknown) {
          failed = `their tasks (${error instanceof Error ? error.name : 'error'})`
        }
      }
      if (turns > 0 || missions > 0 || tasks !== '') {
        const what = why === 'gone' ? 'left' : 'holds the Lecteur role now'
        parts.warn(`mndt members: ${subject} ${what}: ${turns} turn(s) stopped, ${missions} mission(s) stopped${tasks}`)
      }
      if (failed !== undefined) throw new Error(`${failed} could not be stopped`)
    },
    ...(parts.cards === undefined
      ? {}
      : {
        async cards(subject: string) {
          const closed = await (parts.cards as NonNullable<Leaving['cards']>).closeCardsOfRequester(subject)
          if (closed.length > 0) parts.warn(`mndt members: ${subject} left: ${closed.length} card(s) of theirs closed`)
        },
      }),
    ...(machines === undefined
      ? {}
      : {
        async computer(subject: string) {
          const off = await fetch(`${machines.baseUrl.replace(/\/$/, '')}/pcs/stop`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-machine-token': machines.token },
            body: JSON.stringify({ identity: subject }),
            signal: AbortSignal.timeout(Math.min(machines.timeoutMs ?? COMPUTER_STOP_MS, COMPUTER_STOP_MS)),
          }).then(answer => answer.ok, () => false)
          if (!off) throw new Error('their computer could not be stopped')
        },
      }),
  }
}
