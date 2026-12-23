/**
 * The connectors an owner or an admin adds to their space (Administration → Connecteurs).
 *
 * Kept in state.json under `connectors`, never in the versioned catalog of the
 * deployment (deploy/connectors/catalog.json). No secret is ever part of it: a key and
 * a typed address live in the vault, under `space:<id>`.
 */

/**
 * Where a connector comes from: an entry of the code's own list, or an address an admin typed,
 * kept here as its origin alone (its path may hold a token: the whole address is in the vault).
 */
export type ConnectorSource =
  | { readonly kind: 'catalog'; readonly entry: string }
  | { readonly kind: 'remote'; readonly origin: string }

/** How it authenticates. `key`: sent in this header (`Authorization` carries `Bearer <key>`, any other header the key alone). */
export type ConnectorAuth =
  | { readonly kind: 'oauth' }
  | { readonly kind: 'key'; readonly header: string }
  | { readonly kind: 'none' }

/** `team`: one account for the space; `personal`: each member's own. */
export type ConnectorScope = 'team' | 'personal'

/** What an admin decided of a tool. `off` until they say otherwise. */
export type ToolMode = 'read' | 'write' | 'off'

/** One tool of a connector, as the last probe found it. */
export interface SpaceConnectorTool {
  readonly name: string
  readonly mode: ToolMode
  /**
   * Fingerprint of the definition the admin decided on (name, description, input
   * schema, annotations): a tool redefined by its server is a new tool, `off` again.
   */
  readonly digest: string
  /** What the model proposed at the last probe; absent when it did not class it. */
  readonly suggested?: 'read' | 'write'
}

/** `probing` is served while a probe runs, never written: a restart leaves no probe behind. */
export type ConnectorState = 'draft' | 'probing' | 'ready' | 'failed' | 'disabled'

/** One connector of the space, as state.json keeps it. */
export interface SpaceConnector {
  /** The MCP server's name: `[a-z][a-z0-9-]{1,31}`, unique, never a name the deployment uses. */
  readonly id: string
  /** Its own identifier, never given twice: what the vault keeps for it is sealed with it. Never served. */
  readonly uid: string
  readonly label: string
  readonly source: ConnectorSource
  readonly auth: ConnectorAuth
  readonly scope: ConnectorScope
  readonly tools: readonly SpaceConnectorTool[]
  /** The hosts it needs to reach. */
  readonly egress: readonly string[]
  readonly state: Exclude<ConnectorState, 'probing'>
  /** Moved by every change: the guard of the writes (409 connector-changed). */
  readonly version: number
  /** When its tools were last listed with its current authentication; absent: never. */
  readonly probedAt?: string
  readonly createdBy: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** The closed list of refusals, with their statuses. The screen reads the code, never the text. */
export const CONNECTOR_REFUSALS = {
  'unknown-connector': { status: 404, error: 'ce connecteur n’existe pas' },
  'unknown-entry': { status: 400, error: 'cette entrée n’est pas au catalogue' },
  'invalid-input': { status: 400, error: 'demande mal formée' },
  'invalid-url': { status: 400, error: 'il faut une adresse https, sans identifiant, port ni paramètre' },
  'private-host': { status: 400, error: 'cette adresse n’est pas publique' },
  'host-unresolved': { status: 400, error: 'ce nom d’hôte ne se résout pas' },
  'key-rejected': { status: 400, error: 'cette clé est refusée' },
  'connector-exists': { status: 409, error: 'ce connecteur est déjà là' },
  'connector-changed': { status: 409, error: 'ce connecteur a changé : relis-le' },
  'connector-busy': { status: 409, error: 'ce connecteur est en cours de changement' },
  'too-many-connectors': { status: 409, error: 'cet espace a atteint son nombre maximal de connecteurs' },
  'address-missing': { status: 409, error: 'l’adresse de ce connecteur n’est plus au coffre : supprime-le et ajoute-le de nouveau' },
  'read-unconfirmed': { status: 409, error: 'passer cet outil en lecture demande une confirmation' },
  'key-missing': { status: 409, error: 'aucune clé n’est enregistrée pour ce connecteur' },
  'not-ready': { status: 409, error: 'il faut une sonde réussie et au moins un outil choisi' },
  'personal-unavailable': { status: 501, error: 'un compte personnel n’est pas encore possible pour ce connecteur' },
  'oauth-unavailable': { status: 501, error: 'la connexion OAuth n’est pas encore disponible' },
  'probe-failed': { status: 502, error: 'l’outil n’a pas répondu comme attendu' },
  'vault-unavailable': { status: 503, error: 'le coffre des connexions est momentanément indisponible' },
} as const

export type ConnectorRefusalCode = keyof typeof CONNECTOR_REFUSALS

/** Why a probe failed: a closed list, never the server's words. */
export type ProbeFailure = 'unreachable' | 'unauthorized' | 'not-mcp' | 'timeout' | 'redirected'

/** A refusal of these routes: a code of the closed list, and a probe's reason. */
export class ConnectorRefusal extends Error {
  readonly code: ConnectorRefusalCode
  readonly reason: ProbeFailure | undefined
  /** @param code - the refusal. @param reason - why, for probe-failed. */
  constructor(code: ConnectorRefusalCode, reason?: ProbeFailure) {
    super(`connector refused: ${code}${reason === undefined ? '' : ` (${reason})`}`)
    this.name = 'ConnectorRefusal'
    this.code = code
    this.reason = reason
  }
}
