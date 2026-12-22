/** Whether this deployment opens the connectors' administration: off unless said, and off when said badly. */
import type { BlockList } from 'node:net'
import { deniedList } from './host-guard.ts'

/**
 * @param env - the workbench's environment: MNDT_CONNECTORS_ADMIN=1 opens the routes, and
 * MNDT_CONNECTORS_DENY names the instance's own addresses (as EGRESS_DENY does for the computers).
 * @param warn - the operator's log.
 * @returns the addresses refused, or undefined when the routes stay closed (404).
 */
export function connectorsAdminSettings(
  env: Readonly<Record<string, string | undefined>>, warn: (line: string) => void,
): { readonly denied: BlockList } | undefined {
  if (env.MNDT_CONNECTORS_ADMIN !== '1') return undefined
  const denied = deniedList(env.MNDT_CONNECTORS_DENY ?? '')
  if (denied === undefined) {
    warn('mndt: MNDT_CONNECTORS_ADMIN is set but MNDT_CONNECTORS_DENY does not name the instance\'s own addresses (addresses or ranges, by commas): the connectors\' administration stays closed')
    return undefined
  }
  return { denied }
}
