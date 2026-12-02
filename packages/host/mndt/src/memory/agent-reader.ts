/**
 * Who an agent's turn reads the team's memory as (memory phase 1, PR 2; C on
 * #189: the rule in the base, not in a filter). The host builds the reader, never
 * the model; the base applies it (deploy/memory/migrations, readable()):
 * - in a TEAM channel the turn reads as NO ONE: mndt.actor is empty, so no
 *   person's note is readable, not even the note of the person who mentioned the
 *   agent; it reads this channel's notes, this agent's, and the company's
 *   within the lowest role of the channel's members (a member without a role:
 *   none at all);
 * - in a LANE (private to one person) it reads as that person: their notes,
 *   this agent's, the company's within their role.
 * Domains: a lane's are its person's; a team channel's, those EVERY member holds (the
 * intersection: a company note of a domain reaches a channel only if all its members may read it).
 */
import type { Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import type { Agent, Channel } from '../core/index.ts'
import { ITEM } from './base.ts'
import type { MemoryReader } from './base.ts'

const RANK: Readonly<Record<Role, number>> = { viewer: 1, operator: 2, admin: 3, owner: 4 }

/**
 * @param agent - the agent whose turn it is. @param channel - where it runs.
 * @param roleOf - a person's role in the space, if any.
 * @returns the reader of its turn.
 */
export function agentReader(
  agent: Pick<Agent, 'id'>, channel: Pick<Channel, 'id' | 'kind' | 'members'>, roleOf: (person: string) => Role | undefined,
  domainsOf: (person: string) => readonly string[] = () => [],
): MemoryReader {
  const agentId = ITEM.test(agent.id) ? agent.id : ''
  if (channel.kind === 'solo') {
    const person = (channel.members[0] ?? '').trim().toLowerCase()
    const role = person === '' ? undefined : roleOf(person)
    const domains = person === '' ? [] : domainsOf(person).filter(domain => ITEM.test(domain))
    return { actor: person, agent: agentId, groups: [], domains: [...domains], ...(role === undefined ? {} : { role }) }
  }
  const roles = channel.members.map(member => roleOf(member.trim().toLowerCase()))
  const lowest = roles.length === 0 || roles.some(role => role === undefined)
    ? undefined
    : roles.reduce<Role | undefined>((low, role) => (low === undefined || RANK[role as Role] < RANK[low] ? role : low), undefined)
  const members = channel.members.map(member => member.trim().toLowerCase())
  const shared = members.length === 0 ? [] : members.map(member => new Set(domainsOf(member)))
    .reduce((common, held) => new Set([...common].filter(domain => held.has(domain))))
  const domains = [...shared].filter(domain => ITEM.test(domain)).sort()
  return { actor: '', agent: agentId, groups: ITEM.test(channel.id) ? [channel.id] : [], domains, ...(lowest === undefined ? {} : { role: lowest }) }
}
