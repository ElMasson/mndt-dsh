/**
 * What the vault keeps for a space's connectors: the whole address an admin typed (its path may
 * hold a token, and nothing tells one from an ordinary path), and the space's key.
 *
 * Both are sealed with the connector's internal identifier, and a key with the address it was
 * given for: neither opens for a connector created again under the same name, whatever a
 * restored state.json or a leftover file says.
 */
import { connectionEntry, VaultDamaged } from '../connections/index.ts'
import type { ConnectionVault } from '../connections/index.ts'
import { offeredEntry } from './catalog.ts'
import { ConnectorRefusal } from './types.ts'
import type { SpaceConnector } from './types.ts'

/** @param id - a connector. @returns the vault's name for the space's own files of it. */
export function spaceMember(id: string): string {
  return `space:${id}`
}

/** @param id - a connector. @returns the name its address is kept under (an id holds no `_`). */
function addressName(id: string): string {
  return `${id}_url`
}

/** What a sealed file holds, once opened. */
interface Kept {
  readonly uid: string
  readonly url: string
  readonly key?: string
}

/** @param text - an opened secret. @returns what it holds; undefined for a key kept bare (« Mes connecteurs »). */
function keptOf(text: string | undefined): Kept | undefined {
  try {
    const { uid, url, key } = JSON.parse(text ?? '') as { uid?: unknown; url?: unknown; key?: unknown }
    if (typeof uid !== 'string' || typeof url !== 'string') return undefined
    return { uid, url, ...(typeof key === 'string' ? { key } : {}) }
  } catch { return undefined }
}

/** The connectors' secrets, in the vault. Each method says VaultUnavailable when it needs a key not read now. */
export class ConnectorSecrets {
  readonly #vault: ConnectionVault
  /** @param vault - the space's vault. */
  constructor(vault: ConnectionVault) {
    this.#vault = vault
  }

  /** @returns whether it can seal and open now. */
  usable(): boolean {
    return this.#vault.usable()
  }

  /** @param member - whose. @param name - the file. @param uid - the connector's. @returns what it holds, when it is that connector's. */
  async #opened(member: string, name: string, uid: string): Promise<Kept | undefined> {
    const secret = await this.#vault.secret(member, name).catch((error: unknown) => {
      if (error instanceof VaultDamaged) return undefined
      throw error
    })
    const kept = keptOf(secret)
    return kept?.uid === uid ? kept : undefined
  }

  /**
   * Keep the address of a connector being created, alone under its name.
   * @param id - its name. @param uid - its identifier. @param url - the whole address, or undefined for an entry of the list.
   */
  async created(id: string, uid: string, url: string | undefined): Promise<void> {
    // Files left under this name are another connector's.
    await this.#vault.removeMember(spaceMember(id))
    if (url !== undefined) await this.#vault.put(spaceMember(id), addressName(id), JSON.stringify({ uid, url }))
  }

  /** @param connector - one. @returns its whole address: the code's for an entry of the list, else the vault's. */
  async address(connector: Pick<SpaceConnector, 'id' | 'uid' | 'source'>): Promise<string> {
    if (connector.source.kind === 'catalog') {
      const entry = offeredEntry(connector.source.entry)
      if (entry === undefined) throw new ConnectorRefusal('unknown-entry')
      return entry.url
    }
    const kept = await this.#opened(spaceMember(connector.id), addressName(connector.id), connector.uid)
    if (kept === undefined || new URL(kept.url).origin !== connector.source.origin) throw new ConnectorRefusal('address-missing')
    return kept.url
  }

  /** Keep the space's key, for this connector at this address. */
  async putKey({ id, uid }: Pick<SpaceConnector, 'id' | 'uid'>, url: string, key: string): Promise<void> {
    await this.#vault.put(spaceMember(id), id, JSON.stringify({ uid, url, key }))
  }

  /**
   * @param connector - one. @param url - its address. @param actor - who asks, for a personal connector.
   * @returns the key to send there: the space's, or the actor's own.
   */
  async key(connector: SpaceConnector, url: string, actor: string): Promise<string> {
    let key: string | undefined
    if (connector.scope === 'personal' && connector.source.kind === 'catalog' && connectionEntry(connector.id) !== undefined) {
      // A tool of « Mes connecteurs »: the member's key for that service, which the code's address alone receives.
      key = await this.#vault.secret(actor, connector.id).catch((error: unknown) => {
        if (error instanceof VaultDamaged) return undefined
        throw error
      })
    } else {
      const kept = await this.#opened(connector.scope === 'team' ? spaceMember(connector.id) : actor, connector.id, connector.uid)
      if (kept?.url === url) key = kept.key
    }
    if (key === undefined) throw new ConnectorRefusal('key-missing')
    return key
  }

  /** @param id - a connector. @returns whether the space's key is there (a folder that cannot be read: no). */
  async held(id: string): Promise<boolean> {
    const record = (await this.#vault.connectionsOf(spaceMember(id)).catch(() => undefined))?.get(id)
    return record !== undefined && record.damaged !== true
  }

  /** Remove the space's key. @param id - the connector. */
  async removeKey(id: string): Promise<void> {
    await this.#vault.remove(spaceMember(id), id)
  }

  /**
   * Remove all that was kept for a connector: its address, the space's key, the members' own.
   * A member's key of a tool of « Mes connecteurs » stays: they gave it there, with or without
   * this connector, and they remove it there. Needs no vault key.
   * @param id - the connector.
   */
  async removeAll(id: string): Promise<void> {
    await this.#vault.removeMember(spaceMember(id))
    if (connectionEntry(id) === undefined) await this.#vault.removeConnector(id)
  }
}
