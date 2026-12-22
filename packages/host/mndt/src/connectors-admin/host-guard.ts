/**
 * Which address an admin's connector may name, and which one the host may connect to.
 *
 * The workbench reaches the inside of the instance (its sidecar, its memory base, the
 * cloud's metadata): an address typed on a screen must never lead there (SSRF).
 * - https on its default port, no credential, no query (a key pasted in the address
 *   would be written to state.json), no fragment;
 * - the host is resolved, and refused when ANY of its addresses is not a public one;
 *   the numeric spellings of an IPv4 (`2130706433`, `0x7f.1`) are read by the URL
 *   parser as the address they are;
 * - the caller connects to the address returned here, never to the name again: a name
 *   that answers a public address then a private one (DNS rebinding) gains nothing.
 *
 * Never looser than the members' computers' proxy (deploy/sandbox/egress-proxy.mjs),
 * which runs as plain Node outside the package: connectorsHostGuard.spec.ts compares them.
 */
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { ConnectorRefusal } from './types.ts'

/** The longest address accepted. */
const MAX_URL_LENGTH = 2048

const V4_REFUSED: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]
/** Inside 2000::/3, what is not a plain public address: IETF protocols and Teredo, documentation, 6to4. */
const V6_REFUSED: readonly (readonly [string, number])[] = [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]

const refusedV4 = new BlockList()
for (const [base, bits] of V4_REFUSED) refusedV4.addSubnet(base, bits, 'ipv4')
const refusedV6 = new BlockList()
for (const [base, bits] of V6_REFUSED) refusedV6.addSubnet(base, bits, 'ipv6')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

/**
 * @param text - addresses and ranges, separated by commas (the instance's own public addresses).
 * @returns them as a list to refuse, or undefined when it names none or one is neither: a typo never opens an address.
 */
export function deniedList(text: string): BlockList | undefined {
  const list = new BlockList()
  const items = text.split(',').map(part => part.trim()).filter(part => part !== '')
  if (items.length === 0) return undefined
  for (const item of items) {
    const [base = '', bits, extra] = item.split('/')
    const family = isIP(base)
    const width = family === 4 ? 32 : 128
    if (family === 0 || base.includes('%') || extra !== undefined || (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > width))) return undefined
    list.addSubnet(base, bits === undefined ? width : Number(bits), family === 4 ? 'ipv4' : 'ipv6')
  }
  return list
}

/**
 * @param ip - an address, as resolved. @param denied - the instance's own.
 * @returns whether the host may connect to it: a public address only. An IPv6 outside
 * 2000::/3 is refused whole: loopback, link-local, unique local, multicast, and the
 * IPv4 written as IPv6 (mapped, compatible, NAT64).
 */
export function isPublicAddress(ip: string, denied?: BlockList): boolean {
  const family = isIP(ip)
  if (family === 4) return !refusedV4.check(ip, 'ipv4') && denied?.check(ip, 'ipv4') !== true
  if (family !== 6 || ip.includes('%')) return false
  return globalV6.check(ip, 'ipv6') && !refusedV6.check(ip, 'ipv6') && denied?.check(ip, 'ipv6') !== true
}

/** @param url - a checked address. @returns its host, without the brackets of an IPv6. */
export function hostOf(url: string): string {
  return new URL(url).hostname.replace(/^\[|\]$/g, '')
}

/**
 * @param raw - what an admin typed.
 * @returns the address as kept (origin and path).
 * @throws ConnectorRefusal invalid-url; private-host when it names a private address outright.
 */
export function checkedUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH) throw new ConnectorRefusal('invalid-url')
  let url: URL
  try { url = new URL(raw) } catch { throw new ConnectorRefusal('invalid-url') }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== ''
    || raw.includes('?') || raw.includes('#') || url.hostname === '' || url.hostname.endsWith('.')) throw new ConnectorRefusal('invalid-url')
  const kept = `${url.origin}${url.pathname}`
  const host = hostOf(kept)
  if (isIP(host) !== 0 && !isPublicAddress(host)) throw new ConnectorRefusal('private-host')
  return kept
}

/** Resolves a name to all its addresses. */
export type Resolve = (host: string) => Promise<readonly string[]>

/** The system's resolver: every address of the name. */
export const systemResolve: Resolve = async host => (await lookup(host, { all: true, order: 'verbatim' })).map(entry => entry.address)

/**
 * @param host - a name or an address. @param resolve - the resolver. @param denied - the instance's own addresses.
 * @returns the address to connect to (an IPv4 first, a container often has no IPv6).
 * @throws ConnectorRefusal private-host when any of its addresses is not public; host-unresolved when it has none.
 */
export async function publicAddressOf(host: string, resolve: Resolve, denied?: BlockList): Promise<string> {
  const addresses = isIP(host) !== 0 ? [host] : await resolve(host).catch((): readonly string[] => [])
  const [first] = addresses
  if (first === undefined) throw new ConnectorRefusal('host-unresolved')
  if (!addresses.every(address => isPublicAddress(address, denied))) throw new ConnectorRefusal('private-host')
  return addresses.find(address => isIP(address) === 4) ?? first
}
