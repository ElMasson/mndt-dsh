/**
 * A connector as the page names it: the agents' computer reads « Ordinateur des agents », as its page;
 * any other keeps its server's name. What is sent to the API stays the server's id.
 */
import type { ChatKey, ChatTranslate } from './chatLocales.ts'

/** The connectors the page names, by server id. */
const LABELS: Readonly<Record<string, ChatKey>> = {
  machine: 'connectorMachine',
}

/**
 * @param server - a connector's server id (« machine », « qonto »).
 * @param t - the copy.
 * @returns its name on the page: the page's word when it has one, else the server id.
 */
export function connectorLabel(server: string, t: ChatTranslate): string {
  const key = Object.hasOwn(LABELS, server) ? LABELS[server] : undefined
  return key === undefined ? server : t(key)
}
