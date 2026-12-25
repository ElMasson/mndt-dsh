import type { Server } from 'node:http'
import type { Socket } from 'node:net'

/** @param entry - an item of EGRESS_DENY. @returns whether it is an address or a CIDR range. */
export function validDenial(entry: string): boolean
/** @param ip - an address, as resolved. @param denied - EGRESS_DENY: addresses or CIDR ranges. @returns whether it is a public one. */
export function isPublicAddress(ip: string, denied?: readonly string[]): boolean
/** @returns the public address to connect to, or undefined when any of the host's addresses is not public. */
export function publicTarget(host: string, denied?: readonly string[]): Promise<string | undefined>
/** @param text - the owner's list. @returns its entries; a line that is not one opens nothing. */
export function parseSites(text: string): readonly string[]
/** @returns whether one of the entries names the host. */
export function siteListed(host: string, sites: readonly string[]): boolean
/** What a test replaces of the proxy: how a name is resolved and checked, how the site is reached, how often the open tunnels are checked again. */
export interface EgressParts {
  readonly target?: (host: string, denied: readonly string[]) => Promise<string | undefined>
  readonly dial?: (port: number, address: string, connected: () => void) => Socket
  readonly recheckMs?: number
}
/** @param sites - gives the owner's list, at each connection. @returns the proxy server, not yet listening. */
export function egressProxy(denied?: readonly string[], sites?: () => readonly string[], parts?: EgressParts): Server
