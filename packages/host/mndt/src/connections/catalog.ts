/**
 * The personal connections a member may make from the page (contract of 04/12, §1).
 *
 * The catalog is the code's, versioned and reviewed: a connector is connected from the
 * page only when it is listed here. Its identifier is the MCP server's name in the
 * connectors' catalog (deploy/connectors/catalog.json), so a turn's servers name the
 * connections it needs. The label is the catalog's, never a model's.
 */

/** How a connection is made: a key typed once, or an OAuth authorisation (phase 2, B4). */
export type ConnectionKind = 'key' | 'oauth'

/** One entry of the catalog. */
export interface ConnectionEntry {
  /** The identifier: the connector's server name, used in the routes and in missingConnection. */
  readonly connector: string
  /** The name the screen shows. */
  readonly label: string
  readonly kind: ConnectionKind
}

/**
 * The catalog, in the order the screen shows it. Office 365 and Attio connect by OAuth,
 * which comes with B4: until then their rows read « missing » and offer no gesture.
 */
export const CONNECTIONS: readonly ConnectionEntry[] = [
  { connector: 'qonto', label: 'Qonto', kind: 'key' },
  { connector: 'lemlist', label: 'Lemlist', kind: 'key' },
  { connector: 'brevo', label: 'Brevo', kind: 'key' },
  { connector: 'office365', label: 'Office 365', kind: 'oauth' },
  { connector: 'attio', label: 'Attio', kind: 'oauth' },
]

/** @param connector - a name from a request or a model. @returns its catalog entry, when it is one. */
export function connectionEntry(
  connector: string,
): ConnectionEntry | undefined {
  return CONNECTIONS.find(entry => entry.connector === connector)
}

/** The longest key accepted: a provider's key is a line, never a document. */
export const MAX_KEY_LENGTH = 512

/**
 * The shape of a typed key, checked before it is kept (the provider's own check, when
 * it offers one, comes with each connector's launcher).
 * @param key - what the person typed.
 * @returns the key as kept (its surrounding blanks dropped), or undefined when it cannot be a key.
 */
export function keyShape(key: unknown): string | undefined {
  if (typeof key !== 'string') return undefined
  const kept = key.trim()
  if (kept.length < 8 || kept.length > MAX_KEY_LENGTH) return undefined
  // One line of visible characters: a key carries no blank, no line break, no control character.
  if (!/^[\x21-\x7e]+$/.test(kept)) return undefined
  return kept
}
