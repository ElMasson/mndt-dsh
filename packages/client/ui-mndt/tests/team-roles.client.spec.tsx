// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatAgent, ChatChannel } from '../src/client/chat.ts'
import { CardView } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createHttpChat } from '../src/client/httpChat.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import {
  RoleSheet,
  roleProposalBlock,
  roleProposalOf,
  roleTemplatesOf,
  rolesOf,
} from '../src/client/roles.tsx'
import type { Role } from '../src/client/roles.tsx'
import { WebCard } from '../src/client/TeamFeed.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-12-04T09:00:00.000Z'
const names = { 'sophie@datanalysis.re': 'Sophie' }

/** @returns a role as `GET /roles` serves it. */
const served = (
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: 'rol_cso',
  name: 'CSO',
  reads: { scopes: ['person', 'company'], entities: ['client', 'deal'] },
  tone: 'Direct, chiffré.',
  detail: 'Une page au plus.',
  cards: ['propose_schedule', 'propose_memory'],
  proactive: {
    schedule: 'Chaque lundi à 8 h',
    task: 'Relire les affaires de plus de 20 k€ qui stagnent.',
    scheduleId: 'sch_1',
  },
  agents: ['agt_a'],
  proposedBy: { handle: 'assistant' },
  approvedBy: 'sophie@datanalysis.re',
  version: 2,
  ...over,
})
const fields = (
  over: Record<string, unknown> = {},
): Record<string, unknown> => {
  const {
    id: _id,
    agents: _agents,
    proposedBy: _by,
    approvedBy: _ok,
    version: _v,
    ...rest
  } = served(over)
  return rest
}
const agentOf = (
  id: string,
  handle: string,
  over: Partial<ChatAgent> = {},
): ChatAgent => ({
  id,
  handle,
  name: handle,
  provider: 'scaleway-genapi',
  model: 'glm-5.3',
  connectors: [],
  eurPerMonth: 5,
  createdBy: you,
  createdAt: at,
  ...over,
})
const catalogue = (): readonly Role[] => rolesOf({ roles: [served()] }) ?? []
const card = (over: Partial<ThreadCard>): ThreadCard =>
  ({
    id: 'card_1',
    kind: 'propose_role',
    title: '<b>titre du modèle</b>',
    requestedBy: you,
    requestedAt: at,
    state: 'pending',
    canDecide: true,
    ...over,
  })

describe('readers', () => {
  it('the catalogue: a role without id, name or version, or retired, is not listed; an unknown id makes its line unreadable', () => {
    const roles =
      rolesOf({
        roles: [
          served(),
          served({
            id: 'rol_x',
            reads: { scopes: ['person', 'secret'], entities: ['client'] },
            cards: ['send_mail'],
          }),
          served({ id: undefined }),
          served({ id: 'rol_y', name: 'Deux\nlignes' }),
          served({ id: 'rol_z', version: 0 }),
          served({ id: 'rol_r', retiredAt: at }),
        ],
      }) ?? []
    expect(roles.map(r => r.id)).toEqual(['rol_cso', 'rol_x'])
    expect(roles[0]?.scopes).toEqual(['person', 'company'])
    expect(roles[1]?.scopes).toBeUndefined()
    expect(roles[1]?.cards).toBeUndefined()
    expect(rolesOf({ nope: [] })).toBeUndefined()
    expect(
      rolesOf(
        served({ proposedBy: { handle: '<script>' } }) && {
          roles: [served({ proposedBy: { handle: '<script>' } })],
        },
      )?.[0]?.proposedBy,
    ).toBeUndefined()
  })

  it('the templates: an id and one line of name, nothing else', () => {
    expect(
      roleTemplatesOf({
        templates: [
          { id: 'tpl_cso', name: 'CSO', summary: 'Suit les affaires' },
          { id: 'bad id', name: 'X' },
          { id: 'tpl_y' },
        ],
      }),
    ).toEqual([{ id: 'tpl_cso', name: 'CSO', summary: 'Suit les affaires' }])
    expect(roleTemplatesOf(undefined)).toEqual([])
  })

  it('a proposal is read whole, or not at all', () => {
    expect(roleProposalOf({ action: 'create', role: fields() })?.action).toBe(
      'create',
    )
    expect(
      roleProposalOf({
        action: 'create',
        role: fields({ reads: { scopes: ['person'], entities: ['unknown'] } }),
      }),
    ).toBeUndefined()
    expect(
      roleProposalOf({ action: 'create', role: fields({ tone: '' }) }),
    ).toBeUndefined()
    expect(
      roleProposalOf({
        action: 'create',
        role: fields({ proactive: { schedule: 'lundi' } }),
      }),
    ).toBeUndefined()
    expect(
      roleProposalOf({ action: 'create', role: fields({ proactive: null }) })
        ?.action,
    ).toBe('create')
    expect(
      roleProposalOf({ action: 'update', role: fields() }),
    ).toBeUndefined()
    expect(
      roleProposalOf({
        action: 'update',
        roleId: 'rol_cso',
        baseVersion: 2,
        role: fields(),
      })?.action,
    ).toBe('update')
    expect(
      roleProposalOf({ action: 'retire', roleId: 'rol_cso', baseVersion: 2 })
        ?.action,
    ).toBe('retire')
    expect(
      roleProposalOf({ action: 'retire', roleId: 'rol_cso' }),
    ).toBeUndefined()
    expect(
      roleProposalOf({
        action: 'grant',
        roleId: 'rol_cso',
        baseVersion: 2,
        role: fields(),
      }),
    ).toBeUndefined()
  })

  it('what blocks a validation: unreadable, the version in force unknown, or changed since', () => {
    const update = roleProposalOf({
      action: 'update',
      roleId: 'rol_cso',
      baseVersion: 2,
      role: fields(),
    })
    expect(roleProposalBlock(undefined, catalogue())).toBe('unreadable')
    expect(
      roleProposalBlock(
        roleProposalOf({ action: 'create', role: fields() }),
        undefined,
      ),
    ).toBeUndefined()
    expect(roleProposalBlock(update, undefined)).toBe('unknown')
    expect(roleProposalBlock(update, [])).toBe('unknown')
    expect(roleProposalBlock(update, catalogue())).toBeUndefined()
    expect(
      roleProposalBlock(update, rolesOf({ roles: [served({ version: 3 })] })),
    ).toBe('stale')
  })
})

describe("a role's sheet", () => {
  it('fixed labels from served ids, the validated texts with who proposed and validated them, its agents', () => {
    const onAgent = vi.fn()
    const role = rolesOf({
      roles: [served({ cards: ['propose_schedule', 'zzz_secret'] })],
    })?.[0]
    if (role === undefined) throw new Error('no role')
    render(
      <RoleSheet
        role={role}
        agents={[agentOf('agt_a', 'assistant'), agentOf('agt_b', 'analyste')]}
        nameOf={s => names[s as keyof typeof names] ?? s}
        onAgent={onAgent}
        onSchedules={vi.fn()}
        onClose={vi.fn()}
        t={chatFrench}
      />,
    )
    expect(screen.getByTestId('role-reads').textContent).toBe(
      "la personne visée, l'entreprise, Clients, Affaires",
    )
    expect(screen.getByTestId('role-provenance').textContent).toBe(
      'Proposé par @assistant, validé par Sophie',
    )
    expect(screen.getByTestId('role-cards').textContent).toBe('Non lisible')
    expect(document.body.innerHTML).not.toContain('zzz_secret')
    expect(screen.getByTestId('role-proactive').textContent).toContain(
      'Chaque lundi à 8 h',
    )
    expect(
      within(screen.getByTestId('role-proactive')).getByRole('button', {
        name: 'Voir la tâche',
      }),
    ).toBeTruthy()
    fireEvent.click(
      within(screen.getByTestId('role-agents')).getByRole('button', {
        name: '@assistant',
      }),
    )
    expect(onAgent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'agt_a' }),
    )
    expect(
      within(screen.getByTestId('role-agents')).queryByRole('button', {
        name: '@analyste',
      }),
    ).toBeNull()
  })
})

describe('a propose_role card', () => {
  const draw = (
    c: ThreadCard,
    roles: readonly Role[] | undefined,
  ): ReturnType<typeof vi.fn> => {
    cleanup()
    const onDecide = vi.fn(async () => undefined as string | undefined)
    render(
      <WebCard
        card={c}
        canDecide
        onDecide={onDecide}
        names={names}
        roles={roles}
        t={chatFrench}
      />,
    )
    return onDecide
  }

  it('a new role: the whole sheet under its fixed title, « Valider » says it showed it', async () => {
    const onDecide = draw(
      card({
        roleProposal: { action: 'create', role: fields({ name: 'CMO' }) },
      }),
      catalogue(),
    )
    expect(screen.getByText('Nouveau rôle')).toBeTruthy()
    expect(screen.getByTestId('role-name').textContent).toBe('CMO')
    expect(screen.getByTestId('role-tone').textContent).toBe(
      'Direct, chiffré.',
    )
    expect(document.body.textContent).not.toContain('titre du modèle')
    fireEvent.click(screen.getByRole('button', { name: 'Valider' }))
    await waitFor(() => {
      expect(onDecide).toHaveBeenCalledWith('card_1', 'approved', undefined, {
        showsProposal: true,
      })
    })
  })

  it('a change: each changed line says what it replaces, under the same label; the others are not marked', () => {
    draw(
      card({
        roleProposal: {
          action: 'update',
          roleId: 'rol_cso',
          baseVersion: 2,
          role: fields({ tone: 'Bref.', cards: ['propose_schedule'] }),
        },
      }),
      catalogue(),
    )
    expect(screen.getByText('Modifier le rôle : CSO')).toBeTruthy()
    expect(screen.getByTestId('role-tone').getAttribute('data-changed')).toBe(
      'true',
    )
    expect(screen.getByTestId('role-tone-before').textContent).toContain(
      '(avant : Direct, chiffré.)',
    )
    expect(screen.getByTestId('role-cards-before').textContent).toContain(
      'Tâche planifiée, Note à retenir',
    )
    expect(
      screen.getByTestId('role-detail').getAttribute('data-changed'),
    ).toBeNull()
    expect(screen.getByRole('button', { name: 'Valider' })).toBeTruthy()
  })

  it('changed since, or the version in force unread: « Refuser » only, and why', () => {
    const update = {
      action: 'update',
      roleId: 'rol_cso',
      baseVersion: 1,
      role: fields(),
    }
    draw(card({ roleProposal: update }), catalogue())
    expect(screen.queryByRole('button', { name: 'Valider' })).toBeNull()
    expect(screen.getByTestId('role-proposal-blocked').textContent).toBe(
      'Le rôle a changé depuis cette proposition : redemande-la.',
    )
    draw(card({ roleProposal: { ...update, baseVersion: 2 } }), undefined)
    expect(screen.queryByRole('button', { name: 'Valider' })).toBeNull()
    expect(screen.queryByTestId('role-fields')).toBeNull()
    expect(screen.getByRole('button', { name: 'Refuser' })).toBeTruthy()
  })

  it("unreadable: a fixed title, « Refuser » only, nothing of the model's text", () => {
    draw(
      card({
        roleProposal: {
          action: 'create',
          role: fields({ reads: { scopes: ['<img src=x>'], entities: [] } }),
        },
      }),
      catalogue(),
    )
    expect(screen.getByText('Un rôle')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Valider' })).toBeNull()
    expect(screen.getByTestId('role-proposal-blocked').textContent).toBe(
      "Cette proposition n'est pas lisible : rien ne sera fait à partir d'elle.",
    )
    expect(document.body.innerHTML).not.toContain('titre du modèle')
    expect(document.body.innerHTML).not.toContain('img src')
  })

  it('retire: the role in force shown, and what retiring does', () => {
    draw(
      card({
        roleProposal: { action: 'retire', roleId: 'rol_cso', baseVersion: 2 },
      }),
      catalogue(),
    )
    expect(screen.getByText('Retirer le rôle : CSO')).toBeTruthy()
    expect(screen.getByTestId('role-retire')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Valider' })).toBeTruthy()
  })

  it('the legacy thread never validates it: « Refuser » only, read on the team page', () => {
    render(
      <CardView
        card={card({ roleProposal: { action: 'create', role: fields() } })}
        canDecide
        onDecide={vi.fn()}
        t={chatFrench}
      />,
    )
    expect(screen.getByTestId('role-elsewhere')).toBeTruthy()
    expect(
      screen.queryByRole('button', { name: chatFrench('approve') }),
    ).toBeNull()
  })
})

describe("an agent's role", () => {
  const proposal = {
    name: 'Commercial',
    handle: 'commercial',
    provider: 'scaleway-genapi',
    model: 'glm-5.3',
  }

  it('a proposed agent names its role from the catalogue; one the catalogue does not hold is « Refuser » only', () => {
    render(
      <WebCard
        card={card({
          kind: 'propose_agent',
          proposal: { ...proposal, role: 'rol_cso' },
        })}
        canDecide
        onDecide={vi.fn()}
        roles={catalogue()}
        t={chatFrench}
      />,
    )
    expect(screen.getByTestId('proposed-agent-role').textContent).toBe('CSO')
    expect(screen.getByRole('button', { name: 'Valider' })).toBeTruthy()
    cleanup()
    render(
      <WebCard
        card={card({
          kind: 'propose_agent',
          proposal: { ...proposal, role: 'rol_gone' },
        })}
        canDecide
        onDecide={vi.fn()}
        roles={catalogue()}
        t={chatFrench}
      />,
    )
    expect(screen.getByTestId('proposed-agent-role').textContent).toBe(
      'Non lisible',
    )
    expect(screen.getByTestId('proposal-role-unknown')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Valider' })).toBeNull()
    cleanup()
    render(
      <WebCard
        card={card({
          kind: 'propose_agent',
          proposal: { ...proposal, role: 42 },
        })}
        canDecide
        onDecide={vi.fn()}
        roles={catalogue()}
        t={chatFrench}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Valider' })).toBeNull()
  })
})

/** @returns a face that reads a member's state, and refuses the rest. */
function face(canAdmin = true): MndtFace {
  // workflows.write (canWrite) for everyone here: proposing a role takes rights.write (canAdmin).
  const page: PageStateRow = {
    you,
    canWrite: true,
    canAdmin,
    missions: [],
    briefs: [],
    approvals: [],
    memories: [],
  }
  return new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'state') return async () => page
        if (key === 'members')
          return async () => [{ subject: you, role: 'owner' }]
        if (key === 'search')
          return async () => ({ hits: [], memoryUnavailable: false })
        return async () => {
          throw new Error('non utilise')
        }
      },
    },
  ) as MndtFace
}

describe('the whole way, on the team page and the double', () => {
  const lane: ChatChannel = {
    id: 'lane_1',
    name: 'lane',
    title: '',
    kind: 'solo',
    members: [you],
    agents: [],
    connectors: [],
    createdBy: you,
    createdAt: at,
  }
  const page = async (
    seed: Partial<Parameters<typeof createMockChat>[0]> = {},
    canAdmin = true,
    // false: a core that serves no role route.
    rolesServed = true,
  ): Promise<void> => {
    cleanup()
    const chat = createMockChat(
      {
        you,
        agents: [
          agentOf('agt_a', 'assistant', {
            role: 'rol_cso',
          }),
        ],
        channels: [lane],
        ...(rolesServed ? { roles: [served()] } : {}),
        roleTemplates: [
          {
            id: 'tpl_cmo',
            name: 'CMO',
            summary: 'Suit les campagnes',
            role: fields({ name: 'CMO' }),
          },
        ],
        ...seed,
      },
      () => Date.parse(at),
    )
    render(
      <CollabPage
        api={face(canAdmin)}
        chat={chat}
        tc={chatFrench}
        team={{ names }}
      />,
    )
    await screen.findByTestId('side-nav', {}, { timeout: 5000 })
  }
  const settings = async (): Promise<void> => {
    fireEvent.click(
      within(screen.getByTestId('side-nav')).getByRole('button', {
        name: 'Réglages',
      }),
    )
    fireEvent.click(await screen.findByTestId('settings-roles'))
  }

  it('not served: no tile', async () => {
    await page({}, true, false)
    fireEvent.click(
      within(screen.getByTestId('side-nav')).getByRole('button', {
        name: 'Réglages',
      }),
    )
    await screen.findByTestId('team-settings')
    expect(screen.queryByTestId('settings-roles')).toBeNull()
  })

  it('Réglages → Rôles: a tile per role, its sheet on a click, back to the settings', async () => {
    await page()
    await settings()
    const tile = await screen.findByTestId('role-tile')
    expect(tile.textContent).toContain('CSO')
    expect(tile.textContent).toContain('1 agent')
    expect(tile.textContent).toContain('Chaque lundi à 8 h')
    fireEvent.click(within(tile).getByRole('button'))
    expect(screen.getByTestId('role-sheet')).toBeTruthy()
    expect(screen.getByTestId('roles-screen').querySelector('input, textarea, select')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '← Réglages' }))
    expect(await screen.findByTestId('team-settings')).toBeTruthy()
  })

  it('a template creates nothing: the core puts a card in the lane, read there', async () => {
    await page()
    await settings()
    fireEvent.click(
      within(await screen.findByTestId('role-templates')).getByRole('button', {
        name: 'CMO',
      }),
    )
    expect(
      (await screen.findByTestId('role-template-said')).textContent,
    ).toContain('Proposition déposée dans ta lane')
    expect(screen.getAllByTestId('role-tile')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Ouvrir ma lane' }))
    expect(
      await screen.findByText('Nouveau rôle', {}, { timeout: 5000 }),
    ).toBeTruthy()
    expect(screen.getByTestId('role-name').textContent).toBe('CMO')
  })

  it('workflows.write without rights.write: no template to propose', async () => {
    await page({}, false)
    await settings()
    await screen.findByTestId('role-tile')
    expect(screen.queryByTestId('role-templates')).toBeNull()
  })

  it("an agent's sheet names its role and opens it", async () => {
    await page()
    fireEvent.click(
      within(screen.getByTestId('side-nav')).getByRole('button', {
        name: 'Agents',
      }),
    )
    fireEvent.click(
      await screen.findByRole('button', {
        name: chatFrench('sheetOpen', { name: 'assistant' }),
      }),
    )
    fireEvent.click(
      within(await screen.findByTestId('agent-role')).getByRole('button', {
        name: 'CSO',
      }),
    )
    expect(await screen.findByTestId('role-sheet')).toBeTruthy()
    expect(
      within(screen.getByTestId('role-sheet')).getByRole('heading').textContent,
    ).toBe('CSO')
  })
})

describe('C on #204: nothing hidden, nothing the model wrote taken for the screen\'s', () => {
  const draw = (raw: unknown, roles: readonly Role[] | undefined = catalogue()): void => {
    cleanup()
    render(<WebCard card={card({ roleProposal: raw, requestedByAgent: { id: 'agt_a', handle: 'assistant' } })} canDecide onDecide={vi.fn()} names={names} roles={roles} t={chatFrench} />)
  }
  const update = (role: Record<string, unknown>): Record<string, unknown> => ({ action: 'update', roleId: 'rol_cso', baseVersion: 2, role })

  it('a change of the linked scheduled task alone is shown in the gap', () => {
    draw(update(fields({ proactive: { schedule: 'Chaque lundi à 8 h', task: 'Relire les affaires de plus de 20 k€ qui stagnent.', scheduleId: 'sch_2' } })))
    expect(screen.getByTestId('role-proactive').getAttribute('data-changed')).toBe('true')
    expect(screen.getByTestId('role-proactive').textContent).toContain('tâche planifiée sch_2')
    expect(screen.getByTestId('role-proactive-before').textContent).toContain('tâche planifiée sch_1')
  })

  it('a change of spaces or line breaks is a change', () => {
    // Only spaces or line breaks around the same words: a trim would read it as unchanged.
    for (const tone of ['Direct, chiffré.\n', ' Direct, chiffré.']) {
      draw(update(fields({ tone })))
      expect(screen.getByTestId('role-tone').getAttribute('data-changed')).toBe('true')
    }
  })

  it('a key the screen does not show, at any level, makes the proposal unreadable: « Refuser » only', () => {
    const cases: unknown[] = [
      { ...update(fields()), grants: ['all'] },
      update({ ...fields(), budgetEur: 500 }),
      update({ ...fields(), reads: { scopes: ['person'], entities: ['client'], everything: true } }),
      update(fields({ proactive: { schedule: 'lundi', task: 'relire', runAs: 'owner' } })),
      { action: 'retire', roleId: 'rol_cso', baseVersion: 2, role: fields() },
    ]
    for (const raw of cases) {
      draw(raw)
      expect(screen.queryByRole('button', { name: 'Valider' })).toBeNull()
      expect(screen.getByTestId('role-proposal-blocked').textContent).toBe('Cette proposition n\'est pas lisible : rien ne sera fait à partir d\'elle.')
    }
  })

  it('a fixed title: never the proposed name; the texts say who proposed them, not yet validated', () => {
    draw({ action: 'create', role: fields({ name: 'PDG suprême' }) })
    expect(screen.getByText('Nouveau rôle')).toBeTruthy()
    expect(document.querySelector('.mw-card-title')?.textContent).toBe('Nouveau rôle')
    expect(screen.getByTestId('role-provenance').textContent).toBe('Proposé par @assistant, pas encore validé')
    draw(update(fields({ name: 'Autre nom' })), [])
    expect(document.querySelector('.mw-card-title')?.textContent).toBe('Modifier un rôle')
    draw(update(fields({ name: 'Autre nom' })))
    expect(document.querySelector('.mw-card-title')?.textContent).toBe('Modifier le rôle : CSO')
  })

  it('over HTTP: a 404 on GET /roles shows no tile; a catalogue does', async () => {
    const lane: ChatChannel = { id: 'lane_1', name: 'lane', title: '', kind: 'solo', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at }
    const over = async (rolesServed: boolean): Promise<void> => {
      cleanup()
      const fetcher = vi.fn(async (input: string) => {
        const path = input.replace('/mndt-api', '').split('?')[0]
        const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
        if (path === '/channels') return json(200, { channels: [lane] })
        if (path === '/roles' && rolesServed) return json(200, { roles: [served()] })
        return json(404, { error: 'no route', code: 'not-found' })
      })
      render(<CollabPage api={face()} chat={createHttpChat(fetcher)} tc={chatFrench} team={{ names }} />)
      await screen.findByTestId('side-nav', {}, { timeout: 5000 })
      await waitFor(() => { expect(fetcher.mock.calls.some(([url]) => url.endsWith('/roles'))).toBe(true) })
      fireEvent.click(within(screen.getByTestId('side-nav')).getByRole('button', { name: 'Réglages' }))
      await screen.findByTestId('team-settings')
    }
    await over(false)
    expect(screen.queryByTestId('settings-roles')).toBeNull()
    await over(true)
    expect(await screen.findByTestId('settings-roles')).toBeTruthy()
  })
})
