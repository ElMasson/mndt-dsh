/**
 * The tools offered by name on the « add a connector » screen: remote MCP servers whose
 * address was read in their publisher's own documentation (22/12). An address that is
 * not known for sure is not here: an admin types it. Office 365 has none (its connector
 * is a program of the deployment, not a remote server).
 */
import { ConnectorRefusal } from './types.ts'
import type { ConnectorAuth, ConnectorScope } from './types.ts'

/** One entry of the list. */
export interface OfferedConnector {
  /** Its identifier, and the id of the connector made from it. */
  readonly entry: string
  readonly label: string
  readonly url: string
  readonly auth: ConnectorAuth
  /** The scope proposed first; the admin may choose the other. */
  readonly scope: ConnectorScope
}

const bearer: ConnectorAuth = { kind: 'key', header: 'Authorization' }
const oauth: ConnectorAuth = { kind: 'oauth' }

/** The list, in the order the screen shows it. */
export const OFFERED: readonly OfferedConnector[] = [
  { entry: 'attio', label: 'Attio', url: 'https://mcp.attio.com/mcp', auth: oauth, scope: 'personal' },
  { entry: 'leexi', label: 'Leexi', url: 'https://api.leexi.ai/mcp', auth: oauth, scope: 'team' },
  { entry: 'lemlist', label: 'Lemlist', url: 'https://app.lemlist.com/mcp', auth: { kind: 'key', header: 'X-API-Key' }, scope: 'personal' },
  { entry: 'brevo', label: 'Brevo', url: 'https://mcp.brevo.com/v1/brevo/mcp', auth: bearer, scope: 'personal' },
  { entry: 'linear', label: 'Linear', url: 'https://mcp.linear.app/mcp', auth: bearer, scope: 'team' },
  { entry: 'jira-confluence', label: 'Jira et Confluence', url: 'https://mcp.atlassian.com/v1/mcp', auth: oauth, scope: 'team' },
  { entry: 'gamma', label: 'Gamma', url: 'https://mcp.gamma.app/mcp', auth: oauth, scope: 'team' },
  { entry: 'qonto', label: 'Qonto', url: 'https://mcp.qonto.com/mcp', auth: oauth, scope: 'personal' },
]

/** @param entry - a name from a request or the state. @returns its entry, when it is one. */
export function offeredEntry(entry: unknown): OfferedConnector | undefined {
  return OFFERED.find(candidate => candidate.entry === entry)
}

/** @param entry - a connector's entry, as kept. @returns the address the code has for it. */
export function listedAddress(entry: string): string {
  const offered = offeredEntry(entry)
  if (offered === undefined) throw new ConnectorRefusal('unknown-entry')
  return offered.url
}
