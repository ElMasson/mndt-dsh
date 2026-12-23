/** What the window may ask of the program, and what it is told. Nothing else crosses. */
import type { ActivityEntry } from './activity.ts'
import type { LinkView } from './link.ts'

/** What the window shows. */
export interface WindowState {
  readonly link: LinkView
  readonly startsWithSystem: boolean
  readonly version: string
}

/** The window's gestures. */
export interface Bridge {
  state(): Promise<WindowState>
  /** @returns whether the address is one. */
  pair(address: string): Promise<boolean>
  cancelPairing(): Promise<void>
  /** @param member - the person the window showed when the member clicked. */
  accept(member: string): Promise<void>
  pause(paused: boolean): Promise<void>
  unlink(): Promise<void>
  activity(): Promise<ActivityEntry[]>
  clearActivity(): Promise<void>
  startWithSystem(on: boolean): Promise<void>
  onState(listener: (state: WindowState) => void): void
}

/** The gestures, as channels. */
export const GESTURES = ['state', 'pair', 'cancelPairing', 'accept', 'pause', 'unlink', 'activity', 'clearActivity', 'startWithSystem'] as const
