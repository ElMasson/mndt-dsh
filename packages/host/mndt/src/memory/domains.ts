/**
 * The space's domains (memory phase 1, PR 3; B's names, confirmed 03/12): who may
 * read a company note beyond its minimal role. The catalog lives in domains.json
 * (`{ "domains": [{ "id", "label" }] }`, beside state.json); each member's domains
 * in member-domains.json beside it (`{ "members": [{ subject, domains, domainsVersion }] }`).
 * Not in grants.json any more: the role table is the members service's alone, and
 * the workbench reads it without writing it (contrat-membres.md). A first start
 * takes the domains the role table still carried (seedMemberDomains). The API
 * writes one row at a time, the file replaced at once (a temporary file renamed),
 * one change at a time, and a change made on an older version refused (409
 * domains-changed). Read at each request, like the roles. A person who leaves,
 * or who comes back, has none (forgetMemberDomains).
 */
import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'

/** A domain's id: what the base's settings carry (no comma), short, lower case. */
export const DOMAIN_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

/** A domain of the catalog. */
export interface Domain {
  readonly id: string
  readonly label: string
}

/** A member's domains, and the version a change must name. */
export interface MemberDomains {
  readonly domains: readonly string[]
  readonly version: number
}

/** The host's sentence for each refusal of the domains (served by code, never an error's own text). */
export const DOMAINS_SENTENCES: Readonly<Record<DomainsRefusal['code'], string>> = {
  unreadable: 'le fichier des rôles ou des domaines ne se lit pas',
  invalid: 'il faut la liste des domaines et la version lue ; un domaine : minuscules, chiffres et tirets, 32 caractères au plus',
  'unknown-member': 'cette personne n’a pas de rôle dans l’équipe',
  'unknown-domain': 'un de ces domaines n’existe pas dans l’espace',
  'domains-changed': 'ses domaines ont changé depuis ta lecture : relis-les',
  removed: 'ce domaine a été supprimé : son nom ne se reprend pas, pour ne pas rouvrir ses anciennes notes',
}

/** Why a change of domains did not apply. */
export class DomainsRefusal extends Error {
  readonly code: 'unreadable' | 'invalid' | 'unknown-member' | 'unknown-domain' | 'domains-changed' | 'removed'
  /** @param code - its code. @param message - the host's sentence. */
  constructor(code: DomainsRefusal['code'], message: string) {
    super(message)
    this.name = 'DomainsRefusal'
    this.code = code
  }
}

/** The domains a space is offered before it has any (shown as suggestions, made by an owner). */
export const SUGGESTED_DOMAINS: readonly Domain[] = [
  { id: 'finance', label: 'Finance' }, { id: 'rh', label: 'Ressources humaines' },
  { id: 'commercial', label: 'Commercial' }, { id: 'direction', label: 'Direction' },
]

/** @param path - a JSON file. @returns its content, undefined when it is absent. */
async function readJson(path: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new DomainsRefusal('unreadable', `${path} ne se lit pas`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new DomainsRefusal('unreadable', `${path} n’est pas du JSON`)
  }
}

/** @param path - a file. @param value - its new content, written whole then renamed over it. */
async function replaceJson(path: string, value: unknown): Promise<void> {
  const next = `${path}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(next, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o640 })
  await rename(next, path)
}

let line: Promise<unknown> = Promise.resolve()
/** @param work - one change of the domains' files. @returns its result, once the previous change is done. */
function inLine<T>(work: () => Promise<T>): Promise<T> {
  const run = line.then(work, work)
  line = run.catch(() => undefined)
  return run
}

/** @param path - domains.json. @returns the ids of the domains removed (their tombstones): never taken again. */
async function readRemoved(path: string): Promise<string[]> {
  const read = await readJson(path) as { removed?: unknown } | undefined
  return Array.isArray(read?.removed) ? read.removed.filter((id): id is string => typeof id === 'string' && DOMAIN_ID.test(id)) : []
}

/** @param path - domains.json. @returns the catalog, empty when the file is absent; invalid entries left out. */
export async function readCatalog(path: string): Promise<Domain[]> {
  const read = await readJson(path) as { domains?: unknown } | undefined
  const rows = Array.isArray(read?.domains) ? read.domains : []
  return rows.flatMap((row) => {
    const { id, label } = (row ?? {}) as { id?: unknown; label?: unknown }
    return typeof id === 'string' && DOMAIN_ID.test(id) ? [{ id, label: typeof label === 'string' && label.trim() !== '' ? label.trim().slice(0, 60) : id }] : []
  })
}

/**
 * Add a domain to the catalog (an owner's or an admin's, by the route).
 * @param path - domains.json. @param domain - its id and label. @returns the catalog after.
 */
export function addDomain(path: string, domain: { readonly id: unknown; readonly label?: unknown }): Promise<Domain[]> {
  return inLine(async () => {
    if (typeof domain.id !== 'string' || !DOMAIN_ID.test(domain.id)) {
      throw new DomainsRefusal('invalid', 'un domaine : des minuscules, des chiffres et des tirets, 32 caractères au plus')
    }
    const catalog = await readCatalog(path)
    if (catalog.some(known => known.id === domain.id)) return catalog
    // A removed domain's name is never taken again: it would reopen the notes it gated (C on #195).
    const removed = await readRemoved(path)
    if (removed.includes(domain.id)) throw new DomainsRefusal('removed', 'removed')
    const label = typeof domain.label === 'string' && domain.label.trim() !== '' ? domain.label.trim().slice(0, 60) : domain.id
    const next = [...catalog, { id: domain.id, label }]
    await replaceJson(path, { domains: next, removed })
    return next
  })
}

/**
 * Take a domain out of the catalog and off every member who held it.
 * @param catalogPath - domains.json. @param membersPath - member-domains.json. @param id - the domain.
 * @returns whether it was in the catalog.
 */
export function removeDomain(catalogPath: string, membersPath: string, id: string): Promise<boolean> {
  return inLine(async () => {
    const catalog = await readCatalog(catalogPath)
    if (!catalog.some(known => known.id === id)) return false
    const table = await membersTable(membersPath)
    const rows = table.members.map((row) => {
      if (!isRow(row) || !Array.isArray(row.domains) || !row.domains.includes(id)) return row
      return { ...row, domains: row.domains.filter(domain => domain !== id), domainsVersion: versionOf(row) + 1 }
    })
    await replaceJson(membersPath, { ...table, members: rows })
    // Its tombstone stays: the name is never taken again.
    const removed = [...new Set([...(await readRemoved(catalogPath)), id])].sort()
    await replaceJson(catalogPath, { domains: catalog.filter(known => known.id !== id), removed })
    return true
  })
}

/** @param path - member-domains.json. @returns the whole file, its members a list (none when the file is absent). */
async function membersTable(path: string): Promise<Record<string, unknown> & { members: unknown[] }> {
  const read = await readJson(path)
  if (read === undefined) return { members: [] }
  if (typeof read !== 'object' || read === null || !Array.isArray((read as { members?: unknown }).members)) {
    throw new DomainsRefusal('unreadable', `${path} n’a pas de liste « members »`)
  }
  return read as Record<string, unknown> & { members: unknown[] }
}

/** @param row - a row of member-domains.json (or of grants.json, read once). @returns whether it is an object with a subject. */
function isRow(row: unknown): row is Record<string, unknown> & { subject: string; domains?: unknown } {
  return typeof row === 'object' && row !== null && typeof (row as { subject?: unknown }).subject === 'string'
}

/** @param row - a row. @returns its domains' version (0 before any change). */
function versionOf(row: Record<string, unknown>): number {
  const version = row.domainsVersion
  return typeof version === 'number' && Number.isInteger(version) && version >= 0 ? version : 0
}

/** @param row - a row. @returns its domains, the valid ids only. */
function domainsOfRow(row: Record<string, unknown>): string[] {
  return Array.isArray(row.domains) ? row.domains.filter((id): id is string => typeof id === 'string' && DOMAIN_ID.test(id)) : []
}

/**
 * @param path - member-domains.json. @returns each member's domains and version, by subject (lower case); empty when the file is absent.
 */
export async function membersDomains(path: string): Promise<Map<string, MemberDomains>> {
  const read = await readJson(path) as { members?: unknown } | undefined
  const found = new Map<string, MemberDomains>()
  for (const row of Array.isArray(read?.members) ? read.members : []) {
    if (isRow(row)) found.set(row.subject.trim().toLowerCase(), { domains: domainsOfRow(row), version: versionOf(row) })
  }
  return found
}

/**
 * Set one member's domains, on the version they were read at.
 * @param membersPath - member-domains.json. @param catalogPath - domains.json.
 * @param subject - the member. @param domains - their domains, every one in the catalog. @param version - the version read.
 * @param hasRole - whether the person holds a role now (the role table).
 * @returns their domains after.
 * @throws DomainsRefusal: unknown member or domain, invalid list, or another change since (domains-changed).
 */
export function setMemberDomains(
  membersPath: string, catalogPath: string, subject: string, domains: unknown, version: unknown,
  hasRole: (subject: string) => Promise<boolean>,
): Promise<MemberDomains> {
  return inLine(async () => {
    if (!Array.isArray(domains) || domains.some(id => typeof id !== 'string') || !Number.isInteger(version)) {
      throw new DomainsRefusal('invalid', 'il faut la liste des domaines et la version lue')
    }
    const catalog = new Set((await readCatalog(catalogPath)).map(known => known.id))
    const wanted = [...new Set(domains as string[])].sort()
    const unknown = wanted.filter(id => !catalog.has(id))
    if (unknown.length > 0) throw new DomainsRefusal('unknown-domain', `domaine inconnu : ${unknown.join(', ')}`)
    const who = subject.trim().toLowerCase()
    if (!await hasRole(who)) throw new DomainsRefusal('unknown-member', `${who} n’a pas de rôle dans l’équipe`)
    const table = await membersTable(membersPath)
    const index = table.members.findIndex(row => isRow(row) && row.subject.trim().toLowerCase() === who)
    const row: Record<string, unknown> = index < 0 ? { subject: who } : table.members[index] as Record<string, unknown>
    if (versionOf(row) !== version) throw new DomainsRefusal('domains-changed', 'ses domaines ont changé depuis ta lecture : relis-les')
    const next = { ...row, domains: wanted, domainsVersion: versionOf(row) + 1 }
    const members = index < 0 ? [...table.members, next] : table.members.map((other, i) => (i === index ? next : other))
    await replaceJson(membersPath, { ...table, members })
    return { domains: wanted, version: versionOf(row) + 1 }
  })
}

/**
 * Take a person's domains away: they left, or they come back and start with none.
 * The version goes on (never back to 0): a screen that read the old one is refused.
 * @param membersPath - member-domains.json. @param subject - the person.
 * @returns whether they held any.
 */
export function forgetMemberDomains(membersPath: string, subject: string): Promise<boolean> {
  return inLine(async () => {
    const who = subject.trim().toLowerCase()
    const table = await membersTable(membersPath)
    const theirs = table.members.filter(row => isRow(row) && row.subject.trim().toLowerCase() === who) as Record<string, unknown>[]
    if (theirs.length === 0) return false
    const held = theirs.some(row => domainsOfRow(row).length > 0)
    const version = Math.max(...theirs.map(versionOf))
    const others = table.members.filter(row => !theirs.includes(row as Record<string, unknown>))
    const kept = held ? [{ subject: who, domains: [], domainsVersion: version + 1 }] : theirs
    await replaceJson(membersPath, { ...table, members: [...others, ...kept] })
    return held
  })
}

/**
 * The first start without member-domains.json: the domains the role table still
 * carries on its rows (before the members service) are taken over, once. Present,
 * the file is kept as it is; a role table that cannot be read gives none.
 * @param membersPath - member-domains.json. @param grantsPath - grants.json.
 * @param seededMark - the file whose presence says it is too late (member-changes.json).
 * @returns whether the file was written.
 */
export function seedMemberDomains(membersPath: string, grantsPath: string, seededMark?: string): Promise<boolean> {
  return inLine(async () => {
    if (await readJson(membersPath) !== undefined) return false
    // Once the members' changes are followed (members/changes.ts writes this file), never
    // again: a missing domains file is not a reason to take them back from old rows.
    if (seededMark !== undefined && await readFile(seededMark, 'utf8').then(() => true, () => false)) return false
    const read = await readJson(grantsPath).catch(() => null) as { grants?: unknown } | undefined | null
    // A role table that cannot be read now: nothing written, tried again at the next start.
    if (read === null) return false
    const members = (Array.isArray(read?.grants) ? read.grants : []).flatMap((row) => {
      if (!isRow(row) || domainsOfRow(row).length === 0) return []
      return [{ subject: row.subject.trim().toLowerCase(), domains: domainsOfRow(row), domainsVersion: versionOf(row) }]
    })
    await replaceJson(membersPath, { members })
    return true
  })
}
