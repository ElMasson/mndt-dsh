/**
 * The members service: the only writer of a space's role table (grants.json) and
 * of the sign-on proxy's list of who may sign in (authenticated_emails).
 *
 * It runs in a container of its own, on the proxy's network only, as the proxy's
 * user, and answers the gateway alone: every request carries the identity the
 * sign-on proxy proved, signed by the gateway with a key the workbench does not
 * hold. The workbench reads the role table and never writes it: an agent cannot
 * give anyone a role, nor open the sign-in to anyone (contrat-membres.md).
 *
 * One change at a time. Inside that section: the table read again, the rules of
 * policy.ts (the last owner among them) checked on it, then grants.json written,
 * then the list derived from what was written, then the list read back.
 * - An addition or a role change whose list cannot be written is undone: never
 *   « added » while the person cannot sign in.
 * - A removal is never undone: the role stays removed (the API refuses the
 *   person on the next request), the answer says the sign-in is still open, and
 *   the service writes the list again by itself until it holds.
 * @module
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { asRole } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import type { Grant, Role } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import { isPlainAscii } from '../core/address.ts'
import { isShownName, rowRefusal } from '../grant-rows.ts'
import { can, roleChangeRefusal, roleOf } from '../policy.ts'
import { isAddress, SIGN_IN_HEADER, signInList, withinDomains } from './signInList.ts'
import type { SignInRefusal } from './signInList.ts'
import { appendLedger, newChangeId, readLedger, settledFrom } from './ledger.ts'

/** How far a signed request's time may be from the service's clock, either way (ms). */
export const MEMBERS_WINDOW_MS = 30_000
/** The largest body a role change takes: a subject, a role and a name fit many times over. */
export const MAX_MEMBERS_BODY = 4096
/** The pause between two attempts at a list that could not be written (ms). */
export const MEMBERS_RETRY_MS = 5_000

/** The headers the gateway signs a request with. */
export const MEMBERS_HEADERS = {
  identity: 'x-mndt-members-identity',
  time: 'x-mndt-members-time',
  nonce: 'x-mndt-members-nonce',
  signature: 'x-mndt-members-signature',
} as const

/**
 * The signature of one request: the method, the path, the proven identity, the
 * time and a nonce, each on its line, then the body. The gateway computes the
 * same (deploy/gateway/server.mjs, membersSignature).
 * @param key - the key both share (members_key).
 * @param parts - what is signed besides the body.
 * @param body - the body bytes.
 * @returns the HMAC-SHA256, hexadecimal.
 */
export function membersSignature(
  key: string,
  parts: { readonly method: string; readonly path: string; readonly identity: string; readonly time: string; readonly nonce: string },
  body: Buffer,
): string {
  return createHmac('sha256', key)
    .update(`mndt-members/1\n${parts.method}\n${parts.path}\n${parts.identity}\n${parts.time}\n${parts.nonce}\n`)
    .update(body)
    .digest('hex')
}

/** A request as the HTTP server hands it over. */
export interface MembersRequest {
  readonly method: string
  readonly path: string
  /** Lower-case names. */
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly body: Buffer
}

/** An answer: its status and its JSON body. */
export interface MembersAnswer {
  readonly status: number
  readonly body: Readonly<Record<string, unknown>>
}

/** Where the list stands against the role table. */
export type SignInState =
  | { readonly state: 'in-step' }
  /** The table gives no list: the list keeps only the addresses the table still names (`pruned` of them taken out). */
  | { readonly state: 'refused'; readonly refusal: SignInRefusal; readonly pruned?: number }
  | { readonly state: 'failed'; readonly reason: 'grants-unreadable' | 'list-unwritable' }

export interface MembersServiceOptions {
  /** grants.json: the members' folder, that the workbench mounts read-only. */
  readonly grantsFile: string
  /** The proxy's list (authenticated_emails), in a folder of the proxy's configuration. */
  readonly listFile: string
  /** The space's mail domains (create-tenant.sh --email-domains). */
  readonly emailDomains: readonly string[]
  /** The instance's owner (create-tenant.sh --owner): never removed nor demoted from the screen. */
  readonly owner: string
  /** The key shared with the gateway. */
  readonly key: string
  /** @returns now, in ms. */
  readonly now?: () => number
  /** Where an operator's line goes. */
  readonly warn?: (line: string) => void
  /** Replaces a file whole (tests make it fail). Atomic by default: a temporary file, fsync, rename. */
  readonly replaceFile?: (path: string, text: string, mode: number) => Promise<void>
  /** The pause between two attempts at the list (MEMBERS_RETRY_MS by default). */
  readonly retryMs?: number
  /** The changes' ledger (members/ledger.ts): changes.jsonl beside grants.json by default. */
  readonly ledgerFile?: string
  /** Appends one ledger line (tests make it fail). */
  readonly appendLedger?: (file: string, entry: Readonly<Record<string, unknown>>) => Promise<void>
}

export interface MembersService {
  /** @param request - one signed request. @returns its answer. */
  handle(request: MembersRequest): Promise<MembersAnswer>
  /** Write the list again when it is out of step with the table. @returns where it stands. */
  reconcile(): Promise<SignInState>
  /** Stop the retries. */
  close(): void
}

/**
 * Replace a file: a temporary file beside it, synced, renamed over it, then the
 * folder synced. A reader sees the old file or the new one, never half of one.
 * @param path - the file. @param text - its whole text. @param mode - its mode.
 */
export async function replaceFileAtomically(path: string, text: string, mode: number): Promise<void> {
  const folder = dirname(path)
  const temporary = join(folder, `.${basename(path)}.${randomBytes(6).toString('hex')}`)
  try {
    const handle = await open(temporary, 'wx', mode)
    try {
      await handle.writeFile(text, 'utf8')
      await handle.chmod(mode)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  const directory = await open(folder, 'r')
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

/** The role file as read: its whole object (other keys kept) and its rows. */
type TableRead =
  | { readonly ok: true; readonly text: string; readonly whole: Record<string, unknown>; readonly rows: readonly unknown[] }
  | { readonly ok: false }

/** @param path - grants.json. @returns its content, or that it cannot be read. */
async function readTable(path: string): Promise<TableRead> {
  try {
    const text = await readFile(path, 'utf8')
    const whole = JSON.parse(text) as unknown
    if (typeof whole !== 'object' || whole === null || Array.isArray(whole)) return { ok: false }
    const rows = (whole as { grants?: unknown }).grants
    return Array.isArray(rows) ? { ok: true, text, whole: whole as Record<string, unknown>, rows } : { ok: false }
  } catch {
    return { ok: false }
  }
}

/** @param rows - the role file's rows. @returns the valid ones, as the API reads them (an invalid row grants nothing). */
function grantsOf(rows: readonly unknown[]): Grant[] {
  return rows.filter(row => rowRefusal(row) === undefined).map((row) => {
    const { subject, role } = row as { subject: string; role: unknown }
    return { subject: subject.trim().toLowerCase(), role: asRole(role) as Role }
  })
}

/** @param row - a row. @param subject - lower case. @returns whether the row is that person's. */
const isRowOf = (row: unknown, subject: string): boolean => {
  const named = (row as { subject?: unknown } | null)?.subject
  return typeof named === 'string' && named.trim().toLowerCase() === subject
}

/** @param body - the parsed body. @returns it as an object, or undefined. */
function objectOf(body: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** @param status - HTTP status. @param code - stable code. @param error - in words. @returns a refusal. */
const refuse = (status: number, code: string, error: string): MembersAnswer => ({ status, body: { code, error } })

/**
 * @param options - files, domains, owner and key.
 * @returns the service.
 */
export function createMembersService(options: MembersServiceOptions): MembersService {
  const now = options.now ?? Date.now
  const warn = options.warn ?? ((line: string) => { process.stderr.write(`${line}\n`) })
  const replaceFile = options.replaceFile ?? replaceFileAtomically
  const ledgerFile = options.ledgerFile ?? join(dirname(options.grantsFile), 'changes.jsonl')
  const append = options.appendLedger ?? appendLedger
  const domains = options.emailDomains.map(domain => domain.trim().toLowerCase()).filter(domain => domain !== '')
  const owner = options.owner.trim().toLowerCase()
  /** A request signed before the service started is refused: its nonce may have been seen by the previous one. */
  const startedAt = now()
  /** Nonces seen, with when they stop mattering (their request's time + the window). */
  const seen = new Map<string, number>()
  let line: Promise<unknown> = Promise.resolve()
  let retry: ReturnType<typeof setTimeout> | undefined
  let closed = false
  /**
   * Ledger lines of removals the table already holds, that could not be written yet:
   * kept here and written again until they are (D). Lost with the process: after a
   * restart nothing is deduced from the table (an absence is no removal); the person
   * is said absent, and removing them again records the removal (C).
   */
  const owed: Array<Readonly<Record<string, unknown>>> = []
  /** An « intended » left pending, or owed lines: the retry runs until neither. */
  let ledgerBehind = false

  /** One change at a time: the table is read again inside the section. */
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = line.then(work, work)
    line = next.catch(() => undefined)
    return next
  }

  /** @returns whether the list on disk is exactly `text`. */
  const listIs = async (text: string): Promise<boolean> => (await readFile(options.listFile, 'utf8').catch(() => undefined)) === text

  /** Write the list, then read it back. @returns whether it holds. */
  const writeList = async (text: string): Promise<boolean> => {
    try {
      await replaceFile(options.listFile, text, 0o640)
    } catch (error) {
      warn(`mndt members: the sign-in list ${options.listFile} could not be written (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
      return false
    }
    return await listIs(text)
  }

  /** Try again later, alone, until the list is in step. */
  const scheduleRetry = (): void => {
    if (closed || retry !== undefined) return
    retry = setTimeout(() => {
      retry = undefined
      void serial(reconcileNow).then((state) => { if (state.state !== 'in-step' || ledgerBehind) scheduleRetry() })
    }, options.retryMs ?? MEMBERS_RETRY_MS)
    retry.unref()
  }

  /**
   * The list on disk less every address the table does not name. Inside the section.
   * @param rows - the table's rows, valid or not.
   * @returns how many addresses were taken out, or undefined when it could not be written.
   */
  const pruneList = async (rows: readonly unknown[]): Promise<number | undefined> => {
    const named = new Set(rows.flatMap((row) => {
      const subject = typeof row === 'object' && row !== null ? (row as { subject?: unknown }).subject : undefined
      return typeof subject === 'string' ? [subject.trim().toLowerCase()] : []
    }))
    const text = await readFile(options.listFile, 'utf8').catch(() => undefined) ?? ''
    const listed = text.split('\n').map(entry => entry.trim()).filter(entry => entry !== '' && !entry.startsWith('#'))
    const kept = listed.filter(address => named.has(address.toLowerCase()))
    // The instance's owner always signs in (set at installation, never from the screen),
    // even when their own row is the invalid one: they are the one who repairs it.
    const ownerIn = kept.some(address => address.toLowerCase() === owner)
    if (kept.length === listed.length && ownerIn) return 0
    const text_ = `${SIGN_IN_HEADER}${[...kept, ...(ownerIn ? [] : [owner])].map(address => `${address}\n`).join('')}`
    return await writeList(text_) ? listed.length - kept.length : undefined
  }

  /**
   * Every « intended » change a stop left alone, settled from the table when it can say:
   * readable, not empty, with an owner. Otherwise it stays pending. Inside the section.
   */
  const settleIntended = async (): Promise<void> => {
    // First the lines owed: in their order, each one at most once.
    while (owed.length > 0) {
      try {
        await append(ledgerFile, owed[0] as Readonly<Record<string, unknown>>)
        owed.shift()
      } catch {
        break
      }
    }
    const ledger = await readLedger(ledgerFile)
    if (!ledger.ok) {
      warn(`mndt members: the changes' ledger ${ledgerFile} cannot be read (${ledger.reason})`)
      ledgerBehind = true
      return
    }
    ledgerBehind = owed.length > 0
    if (ledger.damaged > 0) warn(`mndt members: ${ledger.damaged} line(s) of ${ledgerFile} cannot be read: the workbench erases nothing until it is repaired`)
    const open_ = ledger.changes.filter(change => change.state === 'intended')
    if (open_.length === 0) return
    const text = await readFile(options.grantsFile, 'utf8').catch(() => undefined)
    for (const change of open_) {
      // A line owed for it is written above, or still owed: never settled from the table then.
      if (owed.some(line => line.id === change.id)) continue
      const ended = settledFrom(change, text)
      if (ended === undefined) {
        warn(`mndt members: change ${change.id} (${change.subject}) is left pending: the role table cannot say whether it holds`)
        ledgerBehind = true
        continue
      }
      try {
        await append(ledgerFile, { id: change.id, state: ended, at: new Date(now()).toISOString() })
      } catch (error) {
        warn(`mndt members: change ${change.id} could not be settled in ${ledgerFile} (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
        ledgerBehind = true
      }
    }
  }

  /** The list against the table, written again when it differs. Inside the section. */
  const reconcileNow = async (): Promise<SignInState> => {
    await settleIntended()
    const table = await readTable(options.grantsFile)
    if (!table.ok) {
      warn(`mndt members: the role table ${options.grantsFile} cannot be read; the sign-in list is left as it is`)
      return { state: 'failed', reason: 'grants-unreadable' }
    }
    const list = signInList(table.rows, domains, owner)
    if ('code' in list) {
      // No list from this table: the previous one keeps whom the table still names and
      // nobody else (a person removed never keeps access through a broken row), adding nobody.
      const where = list.code === 'grants-invalid' ? `row ${list.row}: ${list.reason}` : list.code === 'outside-domains' ? list.subject : 'no owner'
      const pruned = await pruneList(table.rows)
      warn(`mndt members: no sign-in list from ${options.grantsFile} (${list.code}, ${where}); the previous list keeps only the addresses the table names, and the owner ${owner}`
        + (pruned === undefined ? ', and could not be pruned' : pruned === 0 ? '' : `: ${pruned} taken out`)
        + `. To repair: as root, edit ${options.grantsFile} (keep it mode 600, uid 65532) so that every row is { "subject": "<address>", "role": "viewer|operator|admin|owner" }, then docker compose restart members`)
      return { state: 'refused', refusal: list, ...(pruned === undefined || pruned === 0 ? {} : { pruned }) }
    }
    if (await listIs(list.text)) return { state: 'in-step' }
    if (await writeList(list.text)) {
      warn('mndt members: the sign-in list was out of step with the role table; written again')
      return { state: 'in-step' }
    }
    return { state: 'failed', reason: 'list-unwritable' }
  }

  /** @returns why the request is not the gateway's, fresh and first, or its proven identity. */
  const verify = (request: MembersRequest): MembersAnswer | { readonly identity: string } => {
    const header = (name: string): string => request.headers[name] ?? ''
    const identity = header(MEMBERS_HEADERS.identity)
    const time = header(MEMBERS_HEADERS.time)
    const nonce = header(MEMBERS_HEADERS.nonce)
    const presented = Buffer.from(header(MEMBERS_HEADERS.signature))
    const parts = { method: request.method, path: request.path, identity, time, nonce }
    const expected = Buffer.from(membersSignature(options.key, parts, request.body))
    if (options.key === '' || presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      return refuse(401, 'unsigned', 'this request does not come from the gateway')
    }
    const at = Number(time)
    const clock = now()
    if (!/^\d{1,16}$/.test(time) || Math.abs(clock - at) > MEMBERS_WINDOW_MS) return refuse(401, 'stale', 'this request is too old, or from the future')
    if (at < startedAt) return refuse(401, 'stale', 'this request was signed before the members service started')
    for (const [known, until] of seen) if (until < clock) seen.delete(known)
    if (nonce === '' || seen.has(nonce)) return refuse(401, 'replayed', 'this request was already received')
    seen.set(nonce, at + MEMBERS_WINDOW_MS)
    if (!isPlainAscii(identity)) return refuse(401, 'unsigned', 'no proven identity')
    return { identity: identity.trim().toLowerCase() }
  }

  /** A grant or a revoke, inside the section. */
  const change = async (actor: string, input: Record<string, unknown>, revoke: boolean): Promise<MembersAnswer> => {
    // What a previous change left out of step is put right first.
    const before = await reconcileNow()
    if ((before.state === 'failed' && before.reason === 'list-unwritable') || ledgerBehind) scheduleRetry()
    const raw = input.subject
    if (typeof raw !== 'string' || raw.trim() === '' || !isPlainAscii(raw)) return refuse(400, 'invalid-subject', 'subject must be a plain ASCII e-mail')
    const subject = raw.trim().toLowerCase()
    if (!isAddress(subject)) return refuse(400, 'invalid-subject', 'subject must be an e-mail address')
    if (!withinDomains(subject, domains)) return refuse(403, 'outside-domains', `only addresses of ${domains.join(', ')} can sign in to this space`)
    let next: Role | undefined
    if (!revoke) {
      next = asRole(input.role)
      if (next === undefined) return refuse(400, 'invalid-role', 'role must be viewer, operator, admin or owner')
    }
    const name = input.name
    if (!revoke && name !== undefined && (typeof name !== 'string' || !isShownName(name))) {
      return refuse(400, 'invalid-name', 'a name is one line of 80 characters at most, without control characters')
    }
    if (subject === owner && next !== 'owner') {
      return refuse(403, 'instance-owner', 'the owner of this space is changed at installation (create-tenant.sh), not from the screen')
    }
    const table = await readTable(options.grantsFile)
    if (!table.ok) return refuse(503, 'grants-unreadable', 'the role table cannot be read: nothing changed')
    const grants = grantsOf(table.rows)
    const was = roleOf(grants, subject)
    // Changing roles is rights.write (admins and owners), whatever the change.
    const mayWrite = can(grants, actor, 'rights.write').allowed
    // `erase: true` is only for someone already without a row; never a way to remove a present person.
    if (revoke && input.erase === true && table.rows.some(row => isRowOf(row, subject))) {
      if (!mayWrite) return refuse(403, 'not-allowed', `${actor} may not change roles in this team`)
      return refuse(409, 'still-member', `${subject} still holds a role: remove them first, without erase`)
    }
    if (revoke && !table.rows.some(row => isRowOf(row, subject))) {
      // Already without a row: removing them again records the removal, so that their
      // connections are erased (an absence alone never erases anything). The page offers
      // it for the people the workbench says unerased (GET /members `unerased`).
      if (input.erase !== true) return refuse(404, 'not-member', `${subject} holds no role in this team`)
      if (!mayWrite) return refuse(403, 'not-allowed', `${actor} may not change roles in this team`)
      if (subject === owner) return refuse(403, 'instance-owner', 'the owner of this space is changed at installation (create-tenant.sh), not from the screen')
      const id = newChangeId(now())
      const at = new Date(now()).toISOString()
      try {
        await append(ledgerFile, { id, state: 'intended', subject, actor, at, before: null, after: null })
        await append(ledgerFile, { id, state: 'applied', at })
      } catch (error) {
        warn(`mndt members: the changes' ledger ${ledgerFile} could not be written (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
        ledgerBehind = true
        return refuse(503, 'ledger-unwritable', 'the removal could not be recorded: nothing will be erased yet')
      }
      return { status: 200, body: { member: { subject, role: null }, before: null, sessions: 'closing', erasure: 'recorded' } }
    }
    if (!mayWrite) return refuse(403, 'not-allowed', `${actor} may not change roles in this team`)
    const refusal = roleChangeRefusal(grants, actor, subject, next)
    if (refusal !== undefined) return refuse(refusal.status, refusal.code, refusal.reason)
    let rows: unknown[]
    let written: Record<string, unknown> | undefined
    if (revoke) {
      rows = table.rows.filter(row => !isRowOf(row, subject))
    } else {
      const first = table.rows.find(row => isRowOf(row, subject)) as Record<string, unknown> | undefined
      const kept: Record<string, unknown> = { ...first }
      delete kept.name
      const shownName = typeof name === 'string' ? name.trim() : (typeof first?.name === 'string' ? first.name : undefined)
      written = { ...kept, subject, role: next, ...(shownName === undefined ? {} : { name: shownName }) }
      // One row per person: the first keeps its place (and its other fields), the others go.
      rows = first === undefined
        ? [...table.rows, written]
        : table.rows.flatMap(row => (row === first ? [written] : isRowOf(row, subject) ? [] : [row]))
    }
    // The domains live in the workbench's member-domains.json: a table written here carries
    // none, so a person removed never gets them back from an old row.
    rows = rows.map((row) => {
      if (typeof row !== 'object' || row === null) return row
      const { domains: _domains, domainsVersion: _version, ...rest } = row as Record<string, unknown>
      return rest
    })
    const list = signInList(rows, domains, owner)
    if ('code' in list) {
      // The table as it would be gives no list: nothing is written.
      return refuse(409, list.code, list.code === 'grants-invalid'
        ? `the role table has an invalid row (${list.row}): nothing changed`
        : list.code === 'outside-domains' ? `${list.subject} is outside the space's domains: nothing changed` : 'the owner would be missing: nothing changed')
    }
    // Said in the ledger before the table holds it, synced: a stop at any point leaves
    // a line the next start settles from the table (settleIntended).
    const id = newChangeId(now())
    const ended = async (state: 'applied' | 'abandoned'): Promise<void> => {
      await append(ledgerFile, { id, state, at: new Date(now()).toISOString() }).catch((error: unknown) => {
        warn(`mndt members: change ${id} could not be marked ${state} in ${ledgerFile} (${(error as NodeJS.ErrnoException).code ?? 'error'}); the next start settles it`)
      })
    }
    const intendedLine = { id, state: 'intended', subject, actor, at: new Date(now()).toISOString(), before: was ?? null, after: revoke ? null : next }
    let intendedWritten = true
    try {
      await append(ledgerFile, intendedLine)
    } catch (error) {
      warn(`mndt members: the changes' ledger ${ledgerFile} could not be written (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
      // An addition waits for the ledger. Cutting access never does: a removal goes on,
      // its lines kept here and written later (`erasure: 'not-recorded'` until then).
      if (!revoke) return refuse(503, 'ledger-unwritable', 'the changes could not be recorded: nothing changed')
      intendedWritten = false
    }
    try {
      await replaceFile(options.grantsFile, `${JSON.stringify({ ...table.whole, grants: rows }, null, 2)}\n`, 0o600)
    } catch (error) {
      warn(`mndt members: the role table ${options.grantsFile} could not be written (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
      if (intendedWritten) await ended('abandoned')
      return refuse(503, 'grants-unwritable', 'the role table could not be written: nothing changed')
    }
    const member = revoke
      ? { subject, role: null }
      : { subject, role: next, ...(typeof written?.name === 'string' ? { name: written.name } : {}) }
    const listed = await writeList(list.text)
    if (revoke) {
      // The table holds the removal: its ledger lines are written now, or owed (D).
      const appliedLine = { id, state: 'applied', at: new Date(now()).toISOString() }
      let erasure: 'recorded' | 'not-recorded' = 'recorded'
      if (!intendedWritten) {
        owed.push(intendedLine, appliedLine)
        erasure = 'not-recorded'
      } else {
        try {
          await append(ledgerFile, appliedLine)
        } catch {
          owed.push(appliedLine)
          erasure = 'not-recorded'
        }
      }
      if (erasure === 'not-recorded') {
        warn(`mndt members: ${subject} removed (no access), but the removal is not yet in ${ledgerFile}: written again until it is; their connections are erased only then`)
        ledgerBehind = true
        scheduleRetry()
      }
      if (listed) return { status: 200, body: { member, before: was ?? null, sessions: 'closing', erasure } }
      // Never undone: the API already refuses the person. The service tries again by itself.
      scheduleRetry()
      return { status: 202, body: { member, before: was ?? null, sessions: 'still-open', reason: 'list-unwritable', retrying: true, erasure } }
    }
    if (listed) await ended('applied')
    if (listed) return { status: 200, body: { member, before: was ?? null, signIn: 'ready' } }
    // An addition the proxy would not let in: undone, the previous table back.
    let restored = true
    try {
      await replaceFile(options.grantsFile, table.text, 0o600)
      await ended('abandoned')
    } catch {
      restored = false
      warn(`mndt members: the role table ${options.grantsFile} could not be put back after a failed sign-in list; ${subject} holds a role but cannot sign in`)
      scheduleRetry()
    }
    return {
      status: 503,
      body: { code: 'sign-in-failed', error: 'the sign-in list could not be written: the role is unchanged', signIn: 'failed', reason: 'list-unwritable', restored },
    }
  }

  return {
    async handle(request) {
      if (request.method !== 'POST' || (request.path !== '/grant' && request.path !== '/revoke')) return refuse(404, 'not-found', 'no such route')
      if (request.body.length > MAX_MEMBERS_BODY) return refuse(413, 'too-large', 'the request is too large')
      const proven = verify(request)
      if (!('identity' in proven)) return proven
      const input = objectOf(request.body)
      if (input === undefined) return refuse(400, 'invalid-body', 'the body is a JSON object')
      return await serial(() => change(proven.identity, input, request.path === '/revoke'))
    },
    reconcile() {
      return serial(async () => {
        const state = await reconcileNow()
        if ((state.state === 'failed' && state.reason === 'list-unwritable') || ledgerBehind) scheduleRetry()
        return state
      })
    },
    close() {
      closed = true
      if (retry !== undefined) clearTimeout(retry)
      retry = undefined
    },
  }
}
