/**
 * The sites the agents' computer may open: the ones the owner named, on the
 * server, in a file the workbench mounts read-only (MNDT_MACHINE_SITES_FILE).
 * No file, an unreadable one or an empty one opens nothing.
 *
 * One entry per line, « # » starts a comment: « exemple.fr » is that exact host,
 * « *.exemple.fr » is that domain and its subdomains. The egress proxy holds the
 * same list in front of every connection (deploy/sandbox/egress-proxy.mjs), with
 * the same reading of it: machineSites.spec.ts compares the two.
 */
import { readFileSync } from 'node:fs'

/** Two labels or more, lowercase ASCII, ending like a domain: never an address, never a bare suffix. */
const SITE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/

/** Said when the list is empty, missing or unreadable. */
export const NO_SITE_OPEN = 'Aucun site n’est ouvert aux agents pour le moment : je ne peux ouvrir aucune page depuis mndt.'
/** Said for a site outside the list, whether asked for or reached by a redirect. */
export const SITE_CLOSED = 'Ce site n’est pas dans la liste des sites ouverts aux agents : je ne peux pas l’ouvrir depuis mndt pour le moment.'
/** Said for an address that is not a plain https one. */
export const ADDRESS_REFUSED = 'Je ne peux pas ouvrir cette adresse depuis mndt : il faut une adresse https, sans identifiant ni port.'

/** @param text - the file's content. @returns its entries; a line that is not one opens nothing. */
export function parseSites(text: string): readonly string[] {
  return text.split(/\r?\n/).map(line => line.replace(/#.*$/, '').trim()).filter(line => line.length <= 253 && SITE.test(line))
}

/** @param host - a host name. @param sites - the entries. @returns whether one of them names it. */
export function siteListed(host: string, sites: readonly string[]): boolean {
  const name = host.toLowerCase()
  return sites.some(site => (site.startsWith('*.') ? name === site.slice(2) || name.endsWith(site.slice(1)) : name === site))
}

/** @param file - the list, read at each call so that a change applies at once. @returns its entries, none when it does not read. */
export function readSites(file: string | undefined): readonly string[] {
  if (file === undefined || file === '') return []
  try {
    return parseSites(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}

/**
 * @param value - the address an agent asked for.
 * @param file - the owner's list.
 * @returns the address as parsed here (what is sent on, never the raw text), or the sentence that refuses it.
 */
export function openableAddress(value: unknown, file: string | undefined): { readonly url: string } | { readonly refused: string } {
  const sites = readSites(file)
  if (sites.length === 0) return { refused: NO_SITE_OPEN }
  let url: URL
  try {
    url = new URL(typeof value === 'string' ? value : '')
  } catch {
    return { refused: ADDRESS_REFUSED }
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return { refused: ADDRESS_REFUSED }
  return siteListed(url.hostname, sites) ? { url: url.href } : { refused: SITE_CLOSED }
}
