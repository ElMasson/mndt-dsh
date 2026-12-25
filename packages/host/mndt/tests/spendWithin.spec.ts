import { describe, expect, it } from 'vitest'
import { reservedFor, reserveWithin } from '../src/spend-reservations.ts'

/**
 * The ceiling is read and the reservation made in one synchronous step, and a
 * reservation is released only once its spend is published. Order forced by hand:
 * whatever falls between two readings, a spend is seen once at least, never lost.
 */
describe('reserveWithin: the published spend and what is in flight, in one step', () => {
  const decide = (want: number, ceiling: number) => (spent: number) =>
    spent + want > ceiling ? { refused: 'plafond' } : { eur: want }

  it('two contenders on one agent: the second sees the first\'s reservation', () => {
    const published = 0
    const first = reserveWithin('a1', () => published, decide(0.4, 0.6))
    const second = reserveWithin('a1', () => published, decide(0.5, 0.6))
    expect('refused' in first).toBe(false)
    expect(second).toEqual({ refused: 'plafond' })
    if (!('refused' in first)) first.release()
    expect(reservedFor('a1')).toBe(0)
  })

  it('a spend published then released between two readings is seen by the next one', () => {
    let published = 0
    const run = reserveWithin('a2', () => published, decide(0.4, 0.6))
    if ('refused' in run) throw new Error('refused')
    // Forced here: the run publishes what it spent, then releases (its `finally`).
    published += 0.4
    const between = reserveWithin('a2', () => published, decide(0.3, 0.6))
    expect(between).toEqual({ refused: 'plafond' })
    run.release()
    const after = reserveWithin('a2', () => published, decide(0.3, 0.6))
    expect(after).toEqual({ refused: 'plafond' })
    expect(reservedFor('a2')).toBe(0)
  })

  it('the reading is made at the call, never before it', () => {
    let published = 0
    const readAt: number[] = []
    const reading = () => { readAt.push(published); return published }
    published = 0.5
    const late = reserveWithin('a3', reading, decide(0.2, 0.6))
    expect(readAt).toEqual([0.5])
    expect(late).toEqual({ refused: 'plafond' })
  })
})
