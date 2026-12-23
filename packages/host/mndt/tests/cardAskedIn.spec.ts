/**
 * Where a personal card was asked (B's contract, fourteenth): `askedIn` is served to the
 * person whose lane holds the card alone, while they are a member of that channel and its
 * message is still there; the kept `askedFrom` is never served.
 */
import { describe, expect, it } from 'vitest'
import type { Approval, WorkbenchState } from '../src/types.ts'
import { servedCard } from '../src/visibility.ts'
import type { Reader } from '../src/visibility.ts'

const person = 'lea@datanalysis.re'
const other = 'max@datanalysis.re'
const at = '2026-12-23T10:00:00.000Z'
const lane = { id: 'ch_lane', name: 'lea', kind: 'solo', members: [person], createdAt: at, createdBy: person }
const team = { id: 'ch_team', name: 'finances', kind: 'group', members: [person, other], createdAt: at, createdBy: other }
const card = {
  id: 'apr_1', kind: 'propose_memory', title: 'Mémoire : x', payload: {}, requestedBy: person, requestedAt: at, state: 'pending',
  channelId: lane.id, askedFrom: { channelId: team.id, messageId: 'msg_1' },
} as unknown as Approval
const message = { id: 'msg_1', channelId: team.id, author: { kind: 'person', email: person }, text: '@compta retiens', createdAt: at }
const stateWith = (messages: readonly unknown[], channels: readonly unknown[] = [lane, team]): WorkbenchState =>
  ({ channels, messages, approvals: [card], missions: [], briefs: [], events: [] }) as unknown as WorkbenchState
const readerOf = (identity: string, channels: readonly string[]): Reader => ({ identity, channels: new Set(channels), decider: false })

describe('askedIn: where a personal card was asked', () => {
  it('its person, a member of that channel, the message there: served, and askedFrom never', () => {
    const served = servedCard(readerOf(person, [lane.id, team.id]), card, stateWith([message])) as Record<string, unknown>
    expect(served.askedIn).toEqual({ channelId: team.id, messageId: 'msg_1' })
    expect(served).not.toHaveProperty('askedFrom')
  })

  it('anyone else reading the card: absent', () => {
    const served = servedCard(readerOf(other, [lane.id, team.id]), card, stateWith([message])) as Record<string, unknown>
    expect(served).not.toHaveProperty('askedIn')
    expect(served).not.toHaveProperty('askedFrom')
  })

  it('no longer a member, the message deleted or gone, the channel gone: absent', () => {
    const absent = (reader: Reader, state: WorkbenchState): void => {
      const served = servedCard(reader, card, state) as Record<string, unknown>
      expect(served).not.toHaveProperty('askedIn')
      expect(served).not.toHaveProperty('askedFrom')
    }
    absent(readerOf(person, [lane.id]), stateWith([message]))
    absent(readerOf(person, [lane.id, team.id]), stateWith([{ ...message, deletedAt: at }]))
    absent(readerOf(person, [lane.id, team.id]), stateWith([]))
    absent(readerOf(person, [lane.id, team.id]), stateWith([message], [lane]))
    // The same id in another channel is not that message.
    absent(readerOf(person, [lane.id, team.id]), stateWith([{ ...message, channelId: 'ch_other' }]))
  })

  it('a card with no askedFrom: nothing added', () => {
    const { askedFrom: _kept, ...plain } = card as Approval & { askedFrom?: unknown }
    expect(servedCard(readerOf(person, [lane.id, team.id]), plain as Approval, stateWith([message]))).not.toHaveProperty('askedIn')
  })
})
