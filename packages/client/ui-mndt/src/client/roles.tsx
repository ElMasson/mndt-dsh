/**
 * Rôles des agents (B6): the tenant's catalogue of roles, read-only. No role is fixed by the product:
 * each space declares its own, proposed by an agent on a `propose_role` card and validated by a
 * decider. The screen never infers anything from a role's name; what a role reads and may propose is
 * said with fixed labels chosen by the code from served identifiers, and an identifier it does not
 * know makes its line unreadable (never guessed, never shown raw).
 */
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { ChatRefusal } from './chat.ts'
import type { ChatAgent, ChatFace } from './chat.ts'
import type { ChatKey, ChatTranslate } from './chatLocales.ts'
import { Icon } from './Icons.tsx'

/** The memory scopes a role may read, by their served id, with their fixed labels. */
const SCOPES = {
  person: 'roleScopePerson',
  group: 'roleScopeGroup',
  company: 'roleScopeCompany',
  lessons: 'roleScopeLessons',
} as const satisfies Record<string, ChatKey>
/** The ontology's entity types (note of 26/11, §3), by their served id. */
const ENTITIES = {
  client: 'roleEntityClient',
  person: 'roleEntityPerson',
  deal: 'roleEntityDeal',
  project: 'roleEntityProject',
  invoice: 'roleEntityInvoice',
  meeting: 'roleEntityMeeting',
  decision: 'roleEntityDecision',
  task: 'roleEntityTask',
  lesson: 'roleEntityLesson',
} as const satisfies Record<string, ChatKey>
/** The cards an agent of a role may propose, by their kind as served. */
const CARDS = {
  propose_agent: 'roleCardAgent',
  propose_context: 'roleCardContext',
  propose_memory: 'roleCardMemory',
  propose_memory_scope: 'roleCardMemoryScope',
  propose_schedule: 'roleCardSchedule',
  propose_role: 'roleCardRole',
} as const satisfies Record<string, ChatKey>

export type RoleScope = keyof typeof SCOPES
export type RoleEntity = keyof typeof ENTITIES
export type RoleCard = keyof typeof CARDS

/** When and what a role does on its own (it only ever proposes cards). */
export interface RoleProactive {
  readonly schedule: string
  readonly task: string
  /** The scheduled task that runs it, when one exists. */
  readonly scheduleId?: string | undefined
}

/** What a role says, as a proposal or the version in force. An undefined line is unreadable. */
export interface RoleFields {
  readonly name: string
  readonly scopes: readonly RoleScope[] | undefined
  readonly entities: readonly RoleEntity[] | undefined
  readonly tone: string | undefined
  readonly detail: string | undefined
  readonly cards: readonly RoleCard[] | undefined
  /** `'none'`: no proactive task; undefined: unreadable. */
  readonly proactive: RoleProactive | 'none' | undefined
}

/** A role in force, as `GET /roles` serves it. */
export interface Role extends RoleFields {
  readonly id: string
  /** The agents that carry it, by id. */
  readonly agents: readonly string[]
  /** The agent that proposed it, by handle; undefined when not served or unreadable. */
  readonly proposedBy: string | undefined
  /** Who validated it. */
  readonly approvedBy: string | undefined
  readonly version: number
}

/** A starting template the core offers (`GET /roles/templates`). */
export interface RoleTemplate {
  readonly id: string
  readonly name: string
  readonly summary: string | undefined
}

/** What a `propose_role` card proposes. */
export type RoleProposal =
  | { readonly action: 'create'; readonly role: RoleFields }
  | {
    readonly action: 'update'
    readonly roleId: string
    readonly baseVersion: number
    readonly role: RoleFields
  }
  | {
    readonly action: 'retire'
    readonly roleId: string
    readonly baseVersion: number
  }

const ID = /^[A-Za-z0-9_-]{1,64}$/u
const HANDLE = /^[a-z0-9][a-z0-9-]{1,31}$/u

/** @param value - anything. @returns it when it is an object. */
function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** @param value - anything. @returns whether it reads as an identifier. */
function isId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value)
}

/**
 * @param raw - a text as served. @param max - its bound. @param oneLine - whether a line break is refused.
 * @returns it trimmed, or undefined when absent, empty, too long or not one line.
 */
function textOf(
  raw: unknown,
  max: number,
  oneLine = false,
): string | undefined {
  if (typeof raw !== 'string') return undefined
  // Kept as served (spaces and line breaks included): a change of either is a change, shown and compared.
  if (raw.trim() === '' || raw.length > max || (oneLine && /[\r\n]/u.test(raw)))
    return undefined
  return raw
}

/**
 * @param raw - an object as served. @param known - the keys the screen reads.
 * @returns whether it carries no other key: one the screen does not show could still be applied.
 */
function onlyKeys(raw: unknown, known: readonly string[]): boolean {
  return Object.keys(recordOf(raw)).every(key => known.includes(key))
}

/** @param raw - a proposed role. @returns whether every key, at every level, is one the screen shows. */
function shownWhole(raw: unknown): boolean {
  const r = recordOf(raw)
  return onlyKeys(r, ['name', 'reads', 'tone', 'detail', 'cards', 'proactive'])
    && onlyKeys(r.reads, ['scopes', 'entities'])
    && (r.proactive === undefined || r.proactive === null || onlyKeys(r.proactive, ['schedule', 'task', 'scheduleId']))
}

/**
 * A list of identifiers read against a fixed vocabulary: every one must be known, or the whole line
 * is unreadable (a partial line would say less than the core applies).
 * @returns the ids, or undefined.
 */
function listOf<K extends string>(
  raw: unknown,
  known: Readonly<Record<K, ChatKey>>,
): readonly K[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const ids: K[] = []
  for (const value of raw) {
    if (typeof value !== 'string' || !Object.hasOwn(known, value))
      return undefined
    if (!ids.includes(value as K)) ids.push(value as K)
  }
  return ids
}

/** @param raw - `proactive` as served. @returns the task, `'none'`, or undefined when unreadable. */
function proactiveOf(raw: unknown): RoleProactive | 'none' | undefined {
  if (raw === undefined || raw === null) return 'none'
  const p = recordOf(raw)
  const schedule = textOf(p.schedule, 120, true)
  const task = textOf(p.task, 1000)
  if (schedule === undefined || task === undefined) return undefined
  if (p.scheduleId !== undefined && !isId(p.scheduleId)) return undefined
  return {
    schedule,
    task,
    ...(isId(p.scheduleId) ? { scheduleId: p.scheduleId } : {}),
  }
}

/**
 * What a role says, read line by line.
 * @param raw - a role or a proposed role. @returns its fields, or undefined without a readable name.
 */
export function roleFieldsOf(raw: unknown): RoleFields | undefined {
  const r = recordOf(raw)
  const name = textOf(r.name, 60, true)
  if (name === undefined) return undefined
  const reads = recordOf(r.reads)
  return {
    name,
    scopes: listOf(reads.scopes, SCOPES),
    entities: listOf(reads.entities, ENTITIES),
    tone: textOf(r.tone, 600),
    detail: textOf(r.detail, 600),
    cards: listOf(r.cards, CARDS),
    proactive: proactiveOf(r.proactive),
  }
}

/** @param fields - a role's fields. @returns whether every line reads. */
function wholeOf(fields: RoleFields): boolean {
  return (
    fields.scopes !== undefined &&
    fields.entities !== undefined &&
    fields.tone !== undefined &&
    fields.detail !== undefined &&
    fields.cards !== undefined &&
    fields.proactive !== undefined
  )
}

/**
 * The catalogue, as `GET /roles` serves it. A role without an id, a name or a version is not listed;
 * a retired one neither.
 * @param raw - the body. @returns the roles, or undefined when the body is not a catalogue.
 */
export function rolesOf(raw: unknown): readonly Role[] | undefined {
  const { roles } = recordOf(raw)
  if (!Array.isArray(roles)) return undefined
  return roles.flatMap((row: unknown): Role[] => {
    const r = recordOf(row)
    const fields = roleFieldsOf(r)
    const version = r.version
    if (
      fields === undefined ||
      !isId(r.id) ||
      typeof version !== 'number' ||
      !Number.isInteger(version) ||
      version < 1
    )
      return []
    if (r.retiredAt !== undefined) return []
    const agents = Array.isArray(r.agents) ? r.agents.filter(isId) : []
    const by = recordOf(r.proposedBy)
    return [
      {
        ...fields,
        id: r.id,
        agents,
        proposedBy:
          typeof by.handle === 'string' && HANDLE.test(by.handle)
            ? by.handle
            : undefined,
        approvedBy: textOf(r.approvedBy, 320, true),
        version,
      },
    ]
  })
}

/** @param raw - `GET /roles/templates`. @returns the readable templates (none when unreadable). */
export function roleTemplatesOf(raw: unknown): readonly RoleTemplate[] {
  const { templates } = recordOf(raw)
  if (!Array.isArray(templates)) return []
  return templates.flatMap((row: unknown): RoleTemplate[] => {
    const t = recordOf(row)
    const name = textOf(t.name, 60, true)
    return isId(t.id) && name !== undefined
      ? [{ id: t.id, name, summary: textOf(t.summary, 200, true) }]
      : []
  })
}

/**
 * What a `propose_role` card proposes. Only a proposal whose every line reads is shown: anything
 * else is no proposal at all, and the card offers « Refuser » alone.
 * @param raw - the card's `roleProposal`. @returns the proposal, or undefined.
 */
export function roleProposalOf(raw: unknown): RoleProposal | undefined {
  const p = recordOf(raw)
  // A key the screen does not show could be applied by the core: such a proposal is not read at all.
  if (!onlyKeys(p, ['action', 'roleId', 'baseVersion', 'role'])) return undefined
  if (p.action !== 'retire' && !shownWhole(p.role)) return undefined
  if (p.action === 'retire' && p.role !== undefined) return undefined
  const base = p.baseVersion
  const versioned =
    isId(p.roleId) &&
    typeof base === 'number' &&
    Number.isInteger(base) &&
    base >= 1
  if (p.action === 'retire') {
    return versioned
      ? {
        action: 'retire',
        roleId: p.roleId as string,
        baseVersion: base,
      }
      : undefined
  }
  const role = roleFieldsOf(p.role)
  if (role === undefined || !wholeOf(role)) return undefined
  if (p.action === 'create') return { action: 'create', role }
  if (p.action === 'update' && versioned)
    return {
      action: 'update',
      roleId: p.roleId as string,
      baseVersion: base,
      role,
    }
  return undefined
}

/** @param failure - a refusal. @param t - the copy. @returns the fixed sentence for a template's proposal. */
function templateRefusal(failure: unknown, t: ChatTranslate): string {
  return failure instanceof ChatRefusal && failure.code === 'not-allowed'
    ? t('roleTemplateNotAllowed')
    : t('roleTemplateRefused')
}

/** The lines of a role, as labels: what each says, or « non lisible ». */
interface Lines {
  readonly reads: string | undefined
  readonly tone: string | undefined
  readonly detail: string | undefined
  readonly cards: string | undefined
  readonly proactive: string | undefined
}

/** @param f - a role's fields. @param t - the copy. @returns each line in words, comparable field by field. */
function linesOf(f: RoleFields, t: ChatTranslate): Lines {
  const reads =
    f.scopes === undefined || f.entities === undefined
      ? undefined
      : [
        ...f.scopes.map(s => t(SCOPES[s])),
        ...f.entities.map(e => t(ENTITIES[e])),
      ].join(', ') || t('roleNothing')
  return {
    reads,
    tone: f.tone,
    detail: f.detail,
    cards:
      f.cards === undefined
        ? undefined
        : f.cards.map(c => t(CARDS[c])).join(', ') || t('roleNothing'),
    proactive:
      f.proactive === undefined
        ? undefined
        : f.proactive === 'none'
          ? t('roleNoProactive')
          : `${f.proactive.schedule} — ${f.proactive.task}${f.proactive.scheduleId === undefined ? ''
            : ` (${t('roleScheduleLinked', { id: f.proactive.scheduleId })})`}`,
  }
}

/**
 * A role's lines under fixed labels. With `before`, each changed line is marked and says what it
 * replaces, under the same label (the gap with the version in force).
 */
export function RoleFieldsView(props: {
  readonly fields: RoleFields
  readonly before?: RoleFields | undefined
  /** « Proposé par @agent, validé par X », over the validated texts. */
  readonly provenance?: string | undefined
  /** The scheduled task, when the role names one the page can open. */
  readonly onSchedule?: (() => void) | undefined
  readonly t: ChatTranslate
}): ReactNode {
  const { t } = props
  const now = linesOf(props.fields, t)
  const was = props.before === undefined ? undefined : linesOf(props.before, t)
  const row = (
    key: keyof Lines,
    label: ChatKey,
    quoted = false,
    extra?: ReactNode,
  ): ReactNode => {
    const value = now[key]
    const changed = was !== undefined && was[key] !== value
    return (
      <>
        <dt>{t(label)}</dt>
        <dd
          data-testid={`role-${key}`}
          data-changed={changed ? 'true' : undefined}
        >
          {value === undefined ? (
            <span className="mw-ctx-muted">{t('roleLineUnreadable')}</span>
          ) : quoted ? (
            <span className="mw-quoted-text">{value}</span>
          ) : (
            value
          )}
          {extra}
          {!changed ? undefined : (
            <span
              className="mw-ctx-muted mw-role-before"
              data-testid={`role-${key}-before`}
            >
              {' '}
              {t('roleBefore', { value: was[key] ?? t('roleLineUnreadable') })}
            </span>
          )}
        </dd>
      </>
    )
  }
  const beforeName = props.before?.name
  const nameChanged = beforeName !== undefined && beforeName !== props.fields.name
  return (
    <dl className="mw-sheet-view" data-testid="role-fields">
      <dt>{t('roleName')}</dt>
      <dd
        data-testid="role-name"
        data-changed={nameChanged ? 'true' : undefined}
      >
        {props.fields.name}
        {!nameChanged ? undefined : (
          <span className="mw-ctx-muted mw-role-before">
            {' '}
            {t('roleBefore', { value: beforeName })}
          </span>
        )}
      </dd>
      {row('reads', 'roleReads')}
      {props.provenance === undefined ? undefined : (
        <>
          <dt>{t('roleTexts')}</dt>
          <dd className="mw-ctx-muted" data-testid="role-provenance">
            {props.provenance}
          </dd>
        </>
      )}
      {row('tone', 'roleTone', true)}
      {row('detail', 'roleDetail', true)}
      {row('cards', 'roleCards')}
      {row(
        'proactive',
        'roleProactive',
        true,
        props.onSchedule === undefined ? undefined : (
          <>
            {' '}
            <button
              type="button"
              className="mw-ctx-link"
              onClick={props.onSchedule}
            >
              {t('roleOpenSchedule')}
            </button>
          </>
        ),
      )}
    </dl>
  )
}

/** @returns « Proposé par @agent, validé par X », from the served fields only. */
function provenanceOf(
  role: Role,
  nameOf: (subject: string) => string,
  t: ChatTranslate,
): string | undefined {
  if (role.proposedBy === undefined && role.approvedBy === undefined)
    return undefined
  const by =
    role.proposedBy === undefined
      ? undefined
      : t('roleProposedBy', { handle: role.proposedBy })
  const ok =
    role.approvedBy === undefined
      ? undefined
      : t('roleApprovedBy', { name: nameOf(role.approvedBy) })
  return [by, ok].filter(s => s !== undefined).join(', ')
}

/** A role's sheet, read-only: its lines, and the agents that carry it. */
export function RoleSheet(props: {
  readonly role: Role
  readonly agents: readonly ChatAgent[]
  /** A member's shown name (the page's `shownName`); kept out of this module to keep it free of the feed. */
  readonly nameOf: (subject: string) => string
  readonly onAgent?: ((agent: ChatAgent) => void) | undefined
  readonly onSchedules?: (() => void) | undefined
  readonly onClose: () => void
  readonly t: ChatTranslate
}): ReactNode {
  const { role, t } = props
  const carriers = props.agents.filter(
    a => role.agents.includes(a.id) && a.retiredAt === undefined,
  )
  const scheduled =
    typeof role.proactive === 'object' &&
    role.proactive.scheduleId !== undefined
  return (
    <article
      className="mw-agent-sheet"
      data-testid="role-sheet"
      aria-label={role.name}
    >
      <header className="mw-agent-sheet-head">
        <h2 className="mw-agent-sheet-title">{role.name}</h2>
        <div className="mw-agent-sheet-actions">
          <button
            type="button"
            className="mw-secondary"
            onClick={props.onClose}
          >
            {t('sheetClose')}
          </button>
        </div>
      </header>
      <RoleFieldsView
        fields={role}
        provenance={provenanceOf(role, props.nameOf, t)}
        onSchedule={scheduled ? props.onSchedules : undefined}
        t={t}
      />
      <dl className="mw-sheet-view">
        <dt>{t('roleAgents')}</dt>
        <dd data-testid="role-agents">
          {carriers.length === 0 ? (
            t('roleNoAgent')
          ) : (
            <span className="mw-pills">
              {carriers.map(a =>
                props.onAgent === undefined ? (
                  <span key={a.id} className="mw-pill mw-pill-static">
                    @{a.handle}
                  </span>
                ) : (
                  <button
                    key={a.id}
                    type="button"
                    className="mw-pill"
                    onClick={() => {
                      props.onAgent?.(a)
                    }}
                  >
                    @{a.handle}
                  </button>
                ),
              )}
            </span>
          )}
        </dd>
      </dl>
    </article>
  )
}

export type RolesFace = Pick<
  ChatFace,
  'roles' | 'roleTemplates' | 'proposeRoleTemplate'
>

/**
 * Réglages → Rôles des agents: one tile per role, its sheet on a click, and the starting templates.
 * No form: a role is asked of an agent, which proposes a card; a template only asks the core to
 * propose one, nothing is created by the click.
 */
export function RolesScreen(props: {
  readonly face: RolesFace
  readonly agents: readonly ChatAgent[]
  /** The role to open first (from an agent's sheet). */
  readonly open?: string | undefined
  /** Whether the reader may propose (rights.write): the templates' buttons. */
  readonly canPropose: boolean
  /** A member's shown name (the page's `shownName`); kept out of this module to keep it free of the feed. */
  readonly nameOf: (subject: string) => string
  readonly onAgent?: ((agent: ChatAgent) => void) | undefined
  readonly onSchedules?: (() => void) | undefined
  /** Open the reader's lane, where a template's card lands. */
  readonly onLane?: (() => void) | undefined
  readonly onBack: () => void
  readonly t: ChatTranslate
}): ReactNode {
  const { face, t } = props
  const [roles, setRoles] = useState<
    readonly Role[] | 'unreadable' | undefined
  >(undefined)
  const [templates, setTemplates] = useState<readonly RoleTemplate[]>([])
  const [opened, setOpened] = useState<string | undefined>(props.open)
  const [proposed, setProposed] = useState<
    | { readonly id: string; readonly said: string; readonly ok: boolean }
    | undefined
  >(undefined)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (face.roles === undefined) return
    const read = async (): Promise<void> => {
      try {
        setRoles(rolesOf(await face.roles?.()) ?? 'unreadable')
      } catch {
        setRoles('unreadable')
      }
      try {
        setTemplates(
          face.roleTemplates === undefined
            ? []
            : roleTemplatesOf(await face.roleTemplates()),
        )
      } catch {
        setTemplates([])
      }
    }
    void read()
  }, [face])
  const propose = face.proposeRoleTemplate?.bind(face)
  const fromTemplate = async (id: string): Promise<void> => {
    if (propose === undefined || busy) return
    setBusy(true)
    try {
      await propose(id)
      setProposed({ id, said: t('roleTemplateProposed'), ok: true })
    } catch (failure) {
      setProposed({ id, said: templateRefusal(failure, t), ok: false })
    }
    setBusy(false)
  }
  const role = roles === undefined || roles === 'unreadable'
    ? undefined
    : roles.find(r => r.id === opened)
  return (
    <section className="mw-screen" data-testid="roles-screen">
      <p>
        <button type="button" className="mw-ctx-link" onClick={props.onBack}>
          {t('roleBack')}
        </button>
      </p>
      <h1 className="mw-title">{t('rolesTitle')}</h1>
      <p className="mw-intro">{t('rolesIntro')}</p>
      {roles === undefined ? (
        <p className="mw-empty">{t('loading')}</p>
      ) : roles === 'unreadable' ? (
        <p className="mw-empty" data-testid="roles-unreadable">
          {t('rolesUnreadable')}
        </p>
      ) : (
        <>
          {roles.length === 0 ? (
            <p className="mw-empty" data-testid="roles-empty">
              {t('rolesEmpty')}
            </p>
          ) : (
            <ul className="mw-tiles">
              {roles.map(r => (
                <li key={r.id} data-testid="role-tile">
                  <button
                    type="button"
                    className="mw-tile mw-tile-link"
                    aria-expanded={opened === r.id}
                    onClick={() => {
                      setOpened(held => (held === r.id ? undefined : r.id))
                    }}
                  >
                    <span className="mw-tile-title">
                      <Icon name="Bot" className="mw-slate" />
                      {r.name}
                    </span>
                    <span className="mw-tile-text">
                      {t(
                        r.agents.length === 1 ? 'roleOneAgent' : 'roleNAgents',
                        { n: r.agents.length },
                      )}
                    </span>
                    <span className="mw-tile-text">
                      {r.proactive === undefined
                        ? t('roleLineUnreadable')
                        : r.proactive === 'none'
                          ? t('roleNoProactive')
                          : r.proactive.schedule}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {role === undefined ? undefined : (
            <RoleSheet
              role={role}
              agents={props.agents}
              nameOf={props.nameOf}
              onAgent={props.onAgent}
              onSchedules={props.onSchedules}
              onClose={() => {
                setOpened(undefined)
              }}
              t={t}
            />
          )}
          {templates.length === 0 ||
          propose === undefined ||
          !props.canPropose ? undefined : (
              <div className="mw-card" data-testid="role-templates">
                <h2 className="mw-ctx-title">{t('roleTemplates')}</h2>
                <p className="mw-ctx-muted">{t('roleTemplatesHint')}</p>
                <ul className="mw-ctx-actions">
                  {templates.map(tpl => (
                    <li key={tpl.id}>
                      <button
                        type="button"
                        className="mw-secondary"
                        disabled={busy}
                        title={tpl.summary}
                        onClick={() => {
                          void fromTemplate(tpl.id)
                        }}
                      >
                        {tpl.name}
                      </button>
                    </li>
                  ))}
                </ul>
                {proposed === undefined ? undefined : (
                  <p
                    role={proposed.ok ? 'status' : 'alert'}
                    className={proposed.ok ? 'mw-ctx-muted' : 'mw-decide-error'}
                    data-testid="role-template-said"
                  >
                    {proposed.said}
                    {proposed.ok && props.onLane !== undefined ? (
                      <>
                        {' '}
                        <button
                          type="button"
                          className="mw-ctx-link"
                          onClick={props.onLane}
                        >
                          {t('roleOpenLane')}
                        </button>
                      </>
                    ) : undefined}
                  </p>
                )}
              </div>
            )}
        </>
      )}
    </section>
  )
}

/** Why a proposed role cannot be validated here, if it cannot. */
export type RoleProposalBlock = 'unreadable' | 'unknown' | 'stale' | undefined

/**
 * @param proposal - what the card proposes (undefined: unreadable). @param roles - the catalogue,
 * undefined while unknown. @returns why only « Refuser » is offered, or undefined.
 */
export function roleProposalBlock(
  proposal: RoleProposal | undefined,
  roles: readonly Role[] | undefined,
): RoleProposalBlock {
  if (proposal === undefined) return 'unreadable'
  if (proposal.action === 'create') return undefined
  const now = roles?.find(r => r.id === proposal.roleId)
  // The version in force cannot be read: the gap cannot be shown, so nothing is validated blind.
  if (now === undefined) return 'unknown'
  return now.version === proposal.baseVersion ? undefined : 'stale'
}

/** The sheet of a `propose_role` card: the whole role proposed, and its gap with the version in force. */
export function RoleProposalSheet(props: {
  readonly proposal: RoleProposal | undefined
  readonly roles: readonly Role[] | undefined
  /** Who proposed it, not yet validated (« Proposé par @agent, pas encore validé »), over its texts. */
  readonly proposedBy: string
  /** A member's shown name, for the provenance of the role in force (a retirement). */
  readonly nameOf: (subject: string) => string
  readonly t: ChatTranslate
}): ReactNode {
  const { proposal, t } = props
  const block = roleProposalBlock(proposal, props.roles)
  const now =
    proposal === undefined || proposal.action === 'create'
      ? undefined
      : props.roles?.find(r => r.id === proposal.roleId)
  return (
    <div className="mw-context" data-testid="role-proposal">
      {proposal === undefined ||
      block === 'unknown' ? undefined : proposal.action === 'retire' ? (
          now === undefined ? undefined : (
            <>
              <p className="mw-ctx-muted" data-testid="role-retire">
                {t('roleRetireSays')}
              </p>
              <RoleFieldsView fields={now} provenance={provenanceOf(now, props.nameOf, t)} t={t} />
            </>
          )
        ) : (
          <RoleFieldsView
            fields={proposal.role}
            before={proposal.action === 'update' ? now : undefined}
            provenance={props.proposedBy}
            t={t}
          />
        )}
      {block === undefined ? undefined : (
        <p className="mw-decide-error" data-testid="role-proposal-blocked">
          {t(
            block === 'unreadable'
              ? 'roleProposalUnreadable'
              : block === 'unknown'
                ? 'roleProposalUnknown'
                : 'roleProposalStale',
          )}
        </p>
      )}
    </div>
  )
}

/**
 * @param proposal - what the card proposes. @param roles - the catalogue.
 * @returns the card's fixed title.
 */
export function roleProposalTitle(
  proposal: RoleProposal | undefined,
  roles: readonly Role[] | undefined,
  t: ChatTranslate,
): string {
  // Never the proposed text: a fixed title, with the name of the role in force (validated) when known.
  if (proposal === undefined) return t('roleProposalTitle')
  if (proposal.action === 'create') return t('roleCreateTitle')
  const now = roles?.find(r => r.id === proposal.roleId)
  if (now === undefined) return t(proposal.action === 'update' ? 'roleUpdateAny' : 'roleRetireAny')
  return t(proposal.action === 'update' ? 'roleUpdateTitle' : 'roleRetireTitle', { name: now.name })
}
