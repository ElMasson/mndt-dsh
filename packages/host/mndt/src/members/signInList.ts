/**
 * The sign-on proxy's list of who may sign in, derived from the role table.
 *
 * The same rules as tenant/render-authenticated-emails.py, which create-tenant.sh
 * still runs at installation: one invalid row refuses the whole list, every
 * subject must be an address within the space's mail domains (the domains are a
 * second lock, never a way in), and the instance's owner must be in it. A
 * refusal leaves the last good list where it is.
 * @module
 */
import { rowRefusal } from '../grant-rows.ts'

/** The first line of the list: oauth2-proxy reads one address per line, and this one matches none. */
export const SIGN_IN_HEADER = '# generated from grants.json by render-authenticated-emails.py: never edit by hand\n'

/** An e-mail address as the proxy compares it: lower-case ASCII, one @, a dotted domain. */
const ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/

/** Why no list can be written from a table. */
export type SignInRefusal =
  | { readonly code: 'grants-invalid'; readonly row: number; readonly reason: string }
  | { readonly code: 'outside-domains'; readonly row: number; readonly subject: string }
  | { readonly code: 'owner-missing' }

/** @param address - a lower-case address. @returns whether it is an e-mail address the proxy can compare. */
export function isAddress(address: string): boolean {
  return ADDRESS.test(address)
}

/**
 * @param address - a lower-case address. @param domains - the space's mail domains, lower case.
 * @returns whether it is an e-mail address within those domains.
 */
export function withinDomains(address: string, domains: readonly string[]): boolean {
  return ADDRESS.test(address) && domains.includes(address.slice(address.lastIndexOf('@') + 1))
}

/**
 * @param rows - the rows of grants.json, as read.
 * @param domains - the space's mail domains (create-tenant.sh --email-domains), lower case.
 * @param owner - the instance's owner (create-tenant.sh --owner).
 * @returns the list's whole text, or why there is none.
 */
export function signInList(
  rows: readonly unknown[], domains: readonly string[], owner: string,
): { readonly text: string; readonly addresses: readonly string[] } | SignInRefusal {
  const admitted: string[] = []
  for (const [index, row] of rows.entries()) {
    const reason = rowRefusal(row)
    if (reason !== undefined) return { code: 'grants-invalid', row: index + 1, reason }
    const address = (row as { subject: string }).subject.trim().toLowerCase()
    if (!withinDomains(address, domains)) return { code: 'outside-domains', row: index + 1, subject: address }
    if (!admitted.includes(address)) admitted.push(address)
  }
  if (!admitted.includes(owner)) return { code: 'owner-missing' }
  return { text: `${SIGN_IN_HEADER}${admitted.map(address => `${address}\n`).join('')}`, addresses: admitted }
}
