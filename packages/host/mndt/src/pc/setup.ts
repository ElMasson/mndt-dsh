/**
 * The settings of the members' PCs (contract §13). Off unless MNDT_PC_LINK=1.
 * Asked for but incomplete, it stays closed, says what is missing to the
 * operator, and the rest of the space starts.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PcHub } from './hub.ts'
import type { PcHubOptions } from './hub.ts'
import { PcJournal } from './journal.ts'
import { keyPairFromPem } from './protocol.ts'
import { PcRegistry } from './registry.ts'
import type { GenerationWitness } from './registry.ts'
import type { PcLink } from './routes.ts'

/** A role missing this many days without a break cuts the member's PCs for good. */
const DEFAULT_REVOKE_DAYS = 7

/** What the space brings. */
export interface PcSetup {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly witness: GenerationWitness
  readonly roleOf: PcHubOptions['roleOf']
  readonly warn: (line: string) => void
}

/** @param path - a secret's file. @returns its text, or undefined when there is none. */
async function secretOf(path: string | undefined): Promise<string | undefined> {
  if (path === undefined || path === '') return undefined
  const text = (await readFile(path, 'utf8').catch(() => '')).trim()
  return text === '' ? undefined : text
}

/** @param setup - what the space brings. @returns the link, undefined when it was not asked for, and how to stop it. */
export async function startPcLink(setup: PcSetup): Promise<{ readonly link: PcLink; readonly stop: () => void } | undefined> {
  const { env, warn } = setup
  if (env.MNDT_PC_LINK !== '1') return undefined
  const closed = (why: string): { readonly link: PcLink; readonly stop: () => void } => {
    warn(`mndt: pc: MNDT_PC_LINK=1 but ${why}: the members' PCs stay closed`)
    return { link: {}, stop: () => undefined }
  }
  const { MNDT_PC_DIR: dir, MNDT_PC_RELAY_URL: relayUrl } = env
  if (dir === undefined || !dir.startsWith('/')) return closed('MNDT_PC_DIR names no folder')
  if (relayUrl === undefined || !/^wss?:\/\/[^/]+(\/.*)?$/.test(relayUrl) || !URL.canParse(relayUrl)) return closed('MNDT_PC_RELAY_URL is no ws:// address')
  const relayToken = await secretOf(env.MNDT_PC_RELAY_TOKEN_FILE)
  if (relayToken === undefined || relayToken.length < 32) return closed('MNDT_PC_RELAY_TOKEN_FILE gives no token of 32 characters')
  const pem = await secretOf(env.MNDT_PC_SIGNING_KEY_FILE)
  const keys = pem === undefined ? undefined : keyPairFromPem(pem)
  if (keys === undefined) return closed('MNDT_PC_SIGNING_KEY_FILE gives no Ed25519 key')
  const days = env.MNDT_PC_REVOKE_AFTER_DAYS === undefined || env.MNDT_PC_REVOKE_AFTER_DAYS === '' ? DEFAULT_REVOKE_DAYS : Number(env.MNDT_PC_REVOKE_AFTER_DAYS)
  if (!Number.isInteger(days) || days < 2 || days > 365) return closed('MNDT_PC_REVOKE_AFTER_DAYS is no number of days from 2 to 365')
  const registry = new PcRegistry(join(dir, 'pcs.json'), setup.witness)
  let reason: Awaited<ReturnType<PcRegistry['load']>>
  try {
    reason = await registry.load()
  } catch {
    return closed('the state could not say its generation')
  }
  if (reason !== undefined) warn(`mndt: pc: the PC registry is ${reason}: closed until an administrator resets it (POST /pcs/reset)`)
  const journal = new PcJournal(join(dir, 'journal'))
  const hub = new PcHub({ relayUrl, relayToken, keys, registry, journal, roleOf: setup.roleOf, warn, revokeAfterMs: days * 86_400_000 })
  const sweep = (): void => { void journal.sweep().catch(() => undefined) }
  sweep()
  const daily = setInterval(sweep, 86_400_000)
  daily.unref()
  hub.start()
  return { link: { hub }, stop: () => { clearInterval(daily); hub.stop(); void registry.flush().catch(() => undefined) } }
}
