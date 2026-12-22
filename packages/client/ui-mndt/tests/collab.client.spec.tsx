// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CollabPage } from '../src/client/CollabPage.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { ChatRefusal } from '../src/client/chat.ts'
import type { ChatFace } from '../src/client/chat.ts'
import { FaceRefusal } from '../src/client/httpFace.ts'
import { chatFrench } from '../src/client/chatLocales.ts'

afterEach(() => { cleanup() })

/** @returns the channel rail, once the page has loaded. */
async function rail(): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector('.mndt-channels')
    expect(found).toBeTruthy()
    return found as HTMLElement
  })
}

/** @param overrides - fields to change. @returns a page state ready to render. */
function state(overrides: Partial<PageStateRow> = {}): PageStateRow {
  return {
    you: 'duke@datanalysis.re',
    canWrite: true,
    canAdmin: true,
    missions: [
      {
        id: 'mis_1', kind: 'briefing', prompt: 'briefing du matin', status: 'done', createdBy: 'scheduler',
        createdAt: '2026-11-01T07:30:00.000Z', visibility: 'team',
      },
      {
        id: 'mis_2', kind: 'custom', prompt: 'revue de compte', status: 'running', createdBy: 'smarion@datanalysis.re',
        createdAt: '2026-11-01T08:30:00.000Z', visibility: 'private',
      },
    ],
    briefs: [
      { id: 'brf_1', title: 'Briefing du matin', markdown: '# ok', status: 'draft', createdAt: '2026-11-01T07:31:00.000Z', createdBy: 'scheduler' },
    ],
    approvals: [
      {
        id: 'apr_1', kind: 'spend', title: 'Valider la campagne', requestedBy: 'gouvernance@datanalysis.re',
        requestedAt: '2026-11-01T09:00:00.000Z',
      },
    ],
    memories: [],
    mandates: [
      {
        id: 'mnd_1', delegant: 'gouvernance@datanalysis.re', delegataire: 'smarion@datanalysis.re', purpose: 'Reporting marketing',
        connectors: ['office365'], missionKinds: ['custom'], dailyCap: 3, expiresOn: '2026-11-30', state: 'active',
      },
    ],
    ...overrides,
  }
}

/** A Host face that answers from a fixed state and records the calls. */
function fakeFace(overrides: Partial<MndtFace> = {}): MndtFace & { toggleAutomation: ReturnType<typeof vi.fn> } {
  const refusal = (): Promise<never> => Promise.reject(new Error('non utilise'))
  return {
    state: async () => ({
      ...state(),
      events: [
        { at: '2026-11-01T07:31:00.000Z', actor: 'scheduler', action: 'mission.done', subject: 'mis_1' },
        { at: '2026-11-01T09:00:00.000Z', actor: 'gouvernance@datanalysis.re', action: 'approval.requested', subject: 'apr_1' },
        { at: '2026-11-01T08:31:00.000Z', actor: 'duke@datanalysis.re', action: 'mission.created', subject: 'mis_2' },
      ],
    }) as never,
    runMission: refusal, cancelMission: refusal, retryMission: refusal, decide: refusal, approveBrief: refusal, remember: refusal,
    search: async () => ({ hits: [], memoryUnavailable: false }),
    shareMission: refusal, shareMemory: refusal, members: async () => [{ subject: 'duke@datanalysis.re', role: 'owner' }],
    grantMember: refusal, revokeMember: refusal,
    usage: async () => ({ mine: { user: 'duke@datanalysis.re', missions: 2, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, team: [], canAdmin: true }),
    schedule: async () => ({ at: '07:30' }), setSchedule: async () => ({ at: '07:30' }),
    machineCapture: refusal, browserAct: refusal, desktopAct: refusal, desktopStop: refusal, browserStop: refusal,
    createMandate: refusal, signMandate: refusal, retireMandate: refusal,
    journal: async () => ({ format: 'json', entries: [] }),
    connectors: async () => [],
    automations: async () => ({
      canAdmin: true,
      items: [
        {
          id: 'auto_briefing', name: 'Briefing du matin', kind: 'briefing', prompt: 'briefing du matin',
          at: '06:30', enabled: true, createdBy: 'scheduler',
        },
        {
          id: 'auto_approvals', name: 'Relance des approbations', kind: 'custom', prompt: 'liste les approbations',
          at: '09:00', enabled: false, createdBy: 'scheduler',
        },
      ],
    }),
    saveAutomation: refusal,
    toggleAutomation: vi.fn(async () => ({ ok: true })),
    runAutomationNow: refusal,
    ...overrides,
  } as never
}

describe('collaboration page', () => {
  it('renders the channels, the team feed and the reader presence', async () => {
    render(<CollabPage api={fakeFace()} />)
    expect(await screen.findByText('# equipe')).toBeTruthy()
    const rail = document.querySelector('.mndt-channels')
    expect(rail).toBeTruthy()
    expect(within(rail as HTMLElement).getByText('Reporting marketing - smarion')).toBeTruthy()
    expect(within(rail as HTMLElement).getByText('duke@datanalysis.re')).toBeTruthy()
    expect(document.querySelectorAll('.mndt-post-card').length).toBeGreaterThan(0)
  })

  it('disables the decision on a request the reader made and says who decides', async () => {
    render(<CollabPage api={fakeFace({
      state: async () => state({
        approvals: [{ id: 'apr_2', kind: 'publish', title: 'Publier la synthese', requestedBy: 'duke@datanalysis.re', requestedAt: '2026-11-01T09:10:00.000Z' }],
      }) as never,
    })} />)
    const approve = await screen.findByRole('button', { name: 'Approuver' })
    expect((approve as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/un autre humain/i)).toBeTruthy()
  })

  it('says a refused decision of the old feed, never a silent no-op (the recipe of 11/12)', async () => {
    const decide = vi.fn(async () => ({ ok: false, error: 'refus du coeur pour cette carte' }))
    render(<CollabPage api={fakeFace({ decide: decide })} tc={chatFrench} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Approuver' }))
    await waitFor(() => { expect(decide).toHaveBeenCalledWith('apr_1', 'approved', undefined) }, { timeout: 10_000 })
    // Said once, in fixed words: one banner, never the core's sentence.
    expect(await screen.findByText('L\'espace a refusé cette action.', undefined, { timeout: 10_000 })).toBeTruthy()
    expect(document.querySelectorAll('.mndt-error-banner')).toHaveLength(1)
    expect(screen.queryByText('refus du coeur pour cette carte')).toBeNull()
  }, 30_000)

  it('a decision granted on the old feed says nothing and reads the page again', async () => {
    const decide = vi.fn(async () => ({ ok: true, value: {} }))
    const states = vi.fn(async () => state() as never)
    render(<CollabPage api={fakeFace({ decide: decide as never, state: states })} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Approuver' }))
    await waitFor(() => { expect(decide).toHaveBeenCalledTimes(1) })
    await waitFor(() => { expect(states.mock.calls.length).toBeGreaterThanOrEqual(2) }, { timeout: 10_000 })
    expect(document.querySelector('.mndt-error-banner')).toBeNull()
  }, 30_000)

  it('adds the Host search results to the command palette', async () => {
    const search = vi.fn(async () => ({
      hits: [
        { id: 'mis_9', kind: 'mission', label: 'trouvaille distante', detail: 'custom, done' },
        { id: 'mem_9', kind: 'memory', label: 'note gardee', detail: 'team' },
      ],
      memoryUnavailable: false,
    }))
    render(<CollabPage api={fakeFace({ search })} />)
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByPlaceholderText('Chercher une mission, un brief, une approbation, un mandat, une personne.'), {
      target: { value: 'trouvaille' },
    })
    await waitFor(() => { expect(search).toHaveBeenCalledWith('trouvaille') })
    expect(await screen.findByText('trouvaille distante')).toBeTruthy()
    expect(await screen.findByText('note gardee')).toBeTruthy()
  })

  it('retries a failed mission and cancels a waiting one', async () => {
    const retryMission = vi.fn(async () => ({
      ok: true,
      value: {
        id: 'mis_9', kind: 'custom', prompt: 'panne', status: 'done', createdBy: 'duke@datanalysis.re',
        createdAt: '2026-11-01T10:20:00.000Z', visibility: 'team',
      },
    }))
    const cancelMission = vi.fn(async () => ({
      ok: true,
      value: {
        id: 'mis_4', kind: 'custom', prompt: 'attente', status: 'failed', createdBy: 'duke@datanalysis.re',
        createdAt: '2026-11-01T10:10:00.000Z', visibility: 'private',
      },
    }))
    const failed = {
      id: 'mis_3', kind: 'custom', prompt: 'panne', status: 'failed', createdBy: 'scheduler',
      createdAt: '2026-11-01T10:00:00.000Z', visibility: 'team',
    }
    const waiting = {
      id: 'mis_4', kind: 'custom', prompt: 'attente', status: 'queued', createdBy: 'duke@datanalysis.re',
      createdAt: '2026-11-01T10:10:00.000Z', visibility: 'private',
    }
    const api = fakeFace({
      state: async () => ({
        ...state({ missions: [...state().missions, failed, waiting] }),
        events: [],
      }) as never,
      retryMission,
      cancelMission,
    })
    render(<CollabPage api={api} />)
    const failedCard = await waitFor(() => {
      const found = document.querySelector('[data-mission="mission:mis_3"]')
      expect(found).toBeTruthy()
      return found as HTMLElement
    })
    fireEvent.click(within(failedCard).getByRole('button', { name: 'Relancer' }))
    await waitFor(() => { expect(retryMission).toHaveBeenCalledWith('mis_3') })
    const waitingCard = document.querySelector('[data-mission="mission:mis_4"]')
    if (waitingCard === null) throw new Error('carte de la mission en attente absente')
    fireEvent.click(within(waitingCard as HTMLElement).getByRole('button', { name: 'Annuler' }))
    await waitFor(() => { expect(cancelMission).toHaveBeenCalledWith('mis_4') })
  })

  it('opens the activity view, lists the journal and filters it by channel', async () => {
    render(<CollabPage api={fakeFace()} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Activité/ }))
    const rows = await waitFor(() => {
      const found = document.querySelectorAll('.mndt-activity .mndt-event-post')
      expect(found.length).toBeGreaterThan(0)
      return found
    })
    const before = rows.length
    // One click on the channel, no list to open.
    const filter = screen.getByRole('group', { name: /Filtrer par canal/ })
    const mandate = within(filter).getAllByRole('button').find(button => button.textContent?.startsWith('Reporting marketing'))
    expect(mandate).toBeTruthy()
    if (mandate !== undefined) fireEvent.click(mandate)
    expect(mandate?.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => {
      expect(document.querySelectorAll('.mndt-activity .mndt-event-post').length).toBeLessThan(before + 1)
    })
  })

  it('opens the global search with Ctrl K and answers a query', async () => {
    render(<CollabPage api={fakeFace()} />)
    await screen.findByText('# equipe')
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    const input = await screen.findByPlaceholderText(/Chercher une mission/)
    fireEvent.change(input, { target: { value: 'Reporting' } })
    await waitFor(() => {
      expect(document.querySelectorAll('.mndt-search-results .mndt-search-row').length).toBeGreaterThan(0)
    })
  })

  it('says when the search could not read the memory, its notes missing from the hits', async () => {
    render(<CollabPage api={fakeFace({ search: async () => ({ hits: [], memoryUnavailable: true }) })} />)
    await screen.findByText('# equipe')
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByPlaceholderText(/Chercher une mission/), { target: { value: 'Orange' } })
    expect((await screen.findByTestId('search-memory-unavailable')).textContent).toContain('La mémoire n\'a pas pu être cherchée')
  })

  it('opens the administration view, grants a role and proposes a mandate', async () => {
    const grantMember = vi.fn(async (subject: string, role: string) => ({ ok: true, value: { subject, role } }))
    const createMandate = vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      value: {
        id: 'mnd_9', delegant: 'duke@datanalysis.re', delegataire: 'smarion@datanalysis.re',
        purpose: typeof input.purpose === 'string' ? input.purpose : 'Reporting',
        connectors: ['office365'], missionKinds: ['custom'],
        dailyCap: 3, expiresOn: '2026-12-31', state: 'proposed',
      },
    }))
    const api = fakeFace({
      members: async () => [
        { subject: 'duke@datanalysis.re', role: 'owner' },
        { subject: 'smarion@datanalysis.re', role: 'operator' },
      ],
      grantMember,
      createMandate,
    })
    render(<CollabPage api={api} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
    expect(await screen.findByText('Personnes et droits')).toBeTruthy()
    const email = screen.getByLabelText('adresse de la personne à accorder')
    fireEvent.change(email, { target: { value: 'contact@datanalysis.re' } })
    fireEvent.click(screen.getByRole('button', { name: 'Accorder' }))
    await waitFor(() => {
      expect(grantMember).toHaveBeenCalledWith('contact@datanalysis.re', 'viewer')
    })
    fireEvent.change(screen.getByLabelText('objet du mandat'), { target: { value: 'Reporting' } })
    fireEvent.change(screen.getByLabelText('délégataire du mandat'), { target: { value: 'smarion@datanalysis.re' } })
    fireEvent.click(screen.getByRole('button', { name: 'Proposer' }))
    await waitFor(() => {
      expect(createMandate).toHaveBeenCalled()
    })
  })

  it('opens the automations view from the rail and toggles one', async () => {
    const api = fakeFace()
    render(<CollabPage api={api} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Automatisations/ }))
    // One screen for the automations: the team's « Tâches planifiées », shown here too.
    await waitFor(() => { expect(screen.getAllByTestId('scheduled-row')).toHaveLength(2) })
    const cards = screen.getAllByTestId('scheduled-row')
    const relance = cards.find(card => card.textContent?.includes('Relance des approbations'))
    expect(relance).toBeTruthy()
    fireEvent.click(within(relance as HTMLElement).getByRole('button', { name: 'Activate' }))
    await waitFor(() => {
      expect(api.toggleAutomation).toHaveBeenCalledWith('auto_approvals', true)
    })
  })
})

describe('the team channels of lot 1 in the page', () => {
  const at = '2026-11-12T09:00:00.000Z'
  const you = 'duke@datanalysis.re'

  it('lists the served channels, the lane first, and opens a channel\'s thread with its agents', async () => {
    const chat = createMockChat({
      you,
      agents: [{ id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'vllm-qwen', model: 'qwen', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at }],
      channels: [
        { id: 'chn_0', name: 'duke', title: 'duke', kind: 'solo', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at },
        { id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at },
      ],
    }, () => Date.parse(at))
    render(<CollabPage api={fakeFace()} chat={chat} />)
    const list = await screen.findByTestId('chat-channels')
    const names = within(list).getAllByRole('button').filter(b => b.classList.contains('mndt-channel')).map(b => b.textContent)
    expect(names).toEqual(['•My lane', '#Compta'])
    fireEvent.click(within(list).getByText('Compta'))
    expect(await screen.findByTestId('chat-thread')).toBeTruthy()
    expect((await screen.findByTestId('chat-agent')).textContent).toContain('@assistant')
  })

  it('an agent added from the panel joins the channel in the page', async () => {
    const chat = createMockChat({
      you,
      agents: [
        { id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'vllm-qwen', model: 'qwen', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at },
        { id: 'agt_2', handle: 'analyste', name: 'Analyste', provider: 'scaleway-genapi', model: 'glm-5.3', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at },
      ],
      channels: [{ id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at }],
    }, () => Date.parse(at))
    render(<CollabPage api={fakeFace()} chat={chat} />)
    fireEvent.click(within(await screen.findByTestId('chat-channels')).getByText('Compta'))
    fireEvent.change(await screen.findByLabelText('Add an agent to this channel'), { target: { value: 'agt_2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => { expect(screen.getAllByTestId('chat-agent')).toHaveLength(2) })
  })

  it('on a phone, one switcher reaches the team channels, the lane first, and back to the legacy ones', async () => {
    const chat = createMockChat({
      you,
      agents: [{ id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'vllm-qwen', model: 'qwen', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at }],
      channels: [
        { id: 'chn_0', name: 'duke', title: 'duke', kind: 'solo', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at },
        { id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at },
      ],
    }, () => Date.parse(at))
    render(<CollabPage api={fakeFace()} chat={chat} />)
    await screen.findByTestId('chat-channels')
    // The arrival is the person's lane; its header carries the switcher, set on it.
    await screen.findByTestId('chat-thread')
    const inChat = (): HTMLSelectElement => within(
      screen.getAllByTestId('mobile-switcher').find(bar => bar.closest('.mndt-chat') !== null)!,
    ).getByRole('combobox')
    await waitFor(() => { expect(inChat().value).toBe('chat:chn_0') })
    const groups = [...inChat().querySelectorAll('optgroup')].map(g => [g.label, [...g.querySelectorAll('option')].map(o => o.textContent)])
    expect(groups[0]).toEqual(['Channels', ['My lane', '# Compta']])
    fireEvent.change(inChat(), { target: { value: 'chat:chn_1' } })
    await waitFor(() => { expect(inChat().value).toBe('chat:chn_1') })
    // It leads back to a legacy channel too.
    const back = inChat()
    fireEvent.change(back, { target: { value: back.querySelector('optgroup:last-of-type option')!.getAttribute('value') } })
    await waitFor(() => { expect((screen.getByTestId('chat-thread').closest('.mndt-chat') as HTMLElement).style.display).toBe('none') })
  })

  it('the advanced page opens on the team thread, the missions\' channel hidden; without a team channel, on the missions', async () => {
    const lane = { id: 'chn_0', name: 'lane', title: '', kind: 'solo' as const, members: [you], agents: [], connectors: [], createdBy: you, createdAt: at }
    const withLane = createMockChat({ you, agents: [], channels: [lane] }, () => Date.parse(at))
    const { container } = render(<CollabPage api={fakeFace()} chat={withLane} />)
    const thread = await screen.findByTestId('advanced-thread')
    expect(thread.className).toBe('mw-app mw-embedded')
    expect((thread.closest('.mndt-chat') as HTMLElement).style.display).toBe('')
    const missions = container.querySelector('.mndt-feed')?.closest('.mndt-main') as HTMLElement | null
    expect(missions?.style.display).toBe('none')
    cleanup()
    // A workstation whose team channels cannot be read keeps what it can show: the missions' channel.
    const refused = createMockChat({ you, agents: [], channels: [] }, () => Date.parse(at))
    refused.channels = () => Promise.reject(new Error('down'))
    const second = render(<CollabPage api={fakeFace()} chat={refused} />)
    await waitFor(() => { expect((second.container.querySelector('.mndt-collab') as HTMLElement).dataset['view']).toBe('channel') })
  })

  it('before the first read of the team channels, the advanced page says it loads, never an empty page', async () => {
    const slow = createMockChat({ you, agents: [], channels: [] }, () => Date.parse(at))
    slow.channels = () => new Promise(() => undefined)
    render(<CollabPage api={fakeFace()} chat={slow} />)
    expect((await screen.findByTestId('advanced-loading')).textContent).toBe('Loading…')
  })

  it('a read that fails then succeeds brings back the thread, unless the person moved meanwhile (C on #198)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const lane = { id: 'chn_0', name: 'lane', title: '', kind: 'solo' as const, members: [you], agents: [], connectors: [], createdBy: you, createdAt: at }
      const page = (): { chat: ReturnType<typeof createMockChat>; view: () => string | undefined } => {
        const chat = createMockChat({ you, agents: [], channels: [lane] }, () => Date.parse(at))
        const served = chat.channels.bind(chat)
        let first = true
        chat.channels = () => {
          if (!first) return served()
          first = false
          return Promise.reject(new Error('down'))
        }
        const { container } = render(<CollabPage api={fakeFace()} chat={chat} />)
        return { chat, view: () => (container.querySelector<HTMLElement>('.mndt-collab'))?.dataset['view'] }
      }
      // Left where the page put it: the next read that succeeds leads back to the thread.
      const still = page()
      await waitFor(() => { expect(still.view()).toBe('channel') })
      await vi.advanceTimersByTimeAsync(30000)
      await waitFor(() => { expect(still.view()).toBe('chat') })
      cleanup()
      // The person chose a mandate's channel meanwhile: the read that succeeds leaves them there.
      const moved = page()
      await waitFor(() => { expect(moved.view()).toBe('channel') })
      const mandate = [...(await rail()).querySelectorAll<HTMLButtonElement>('.mndt-channel')].find(b => b.textContent?.includes('Reporting marketing'))
      expect(mandate).toBeTruthy()
      fireEvent.click(mandate!)
      await vi.advanceTimersByTimeAsync(30000)
      await waitFor(() => { expect(screen.getByTestId('advanced-thread')).toBeTruthy() })
      expect(moved.view()).toBe('channel')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a turn that ends in the open channel reads the cards again, without waiting for a mission', async () => {
    const chat = createMockChat({
      you,
      agents: [{ id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'vllm-qwen', model: 'qwen', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at }],
      channels: [{ id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at }],
    }, () => Date.parse(at))
    const face = fakeFace()
    const read = vi.spyOn(face, 'state')
    render(<CollabPage api={face} chat={chat} />)
    fireEvent.click(within(await screen.findByTestId('chat-channels')).getByText('Compta'))
    const box = await within(await screen.findByTestId('advanced-thread')).findByRole('textbox')
    fireEvent.change(box, { target: { value: '@assistant bonjour', selectionStart: 18 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(screen.getAllByTestId('chat-message')).toHaveLength(1) })
    const before = read.mock.calls.length
    chat.tick()
    chat.tick()
    await waitFor(() => { expect(read.mock.calls.length).toBeGreaterThan(before) }, { timeout: 4000 })
  })

  it('with the workspace down, the page still opens: rail, lane and activity, and says why in French', async () => {
    const chat = createMockChat({
      you,
      agents: [],
      channels: [{ id: 'chn_0', name: 'duke', title: 'duke', kind: 'solo', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at }],
    }, () => Date.parse(at))
    const read = vi.fn()
      .mockRejectedValueOnce(new FaceRefusal('the Host refused the call (502)', 502))
      .mockResolvedValue({ ...state(), events: [] })
    render(<CollabPage api={fakeFace({ state: read })} chat={chat} />)
    // The rail and the lane are there, not a blocking error screen.
    const list = await screen.findByTestId('chat-channels')
    expect(within(list).getByText('My lane')).toBeTruthy()
    // Said in the channel view and in the activity view alike.
    expect(await screen.findAllByText('L\'espace ne répond pas. Vérifiez la connexion, puis réessayez.')).toHaveLength(2)
    expect(screen.queryByText(/the Host refused the call/u)).toBeNull()
    // Nobody was read: the rail does not name a « membre ».
    expect(screen.queryByTestId('presence')).toBeNull()
    // The activity says nothing was read, rather than showing an empty log.
    fireEvent.click(screen.getAllByRole('button', { name: /Activité/u })[0]!)
    expect(screen.getByTestId('activity-unread').textContent).toContain('L\'espace ne répond pas')
    // Retry reads the state again and the banner goes.
    fireEvent.click(within(screen.getByTestId('activity-unread')).getByRole('button', { name: 'Réessayer' }))
    await waitFor(() => { expect(screen.queryByTestId('activity-unread')).toBeNull() })
    expect(screen.getByTestId('presence').textContent).toContain('duke@datanalysis.re')
  })

  it('with the workspace down, the channels say it in words, not as a gateway status', async () => {
    const down = (): Promise<never> => Promise.reject(new ChatRefusal('the Host refused the call (502)', 502))
    const absent: ChatFace = {
      channels: down, createChannel: down, messages: down, changes: down, post: down, remove: down,
      agents: down, addAgents: down, cards: down,
    }
    render(<CollabPage api={fakeFace()} chat={absent} />)
    expect((await screen.findByTestId('chat-not-served')).textContent).toBe(
      'Team channels are not served on this workstation. (the workspace does not answer)',
    )
  })

  it('a card decided in a channel stays in its thread, read from the decided cards', async () => {
    const chat = createMockChat({
      you,
      agents: [{ id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'vllm-qwen', model: 'qwen', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at }],
      channels: [{ id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: ['agt_1'], connectors: [], createdBy: you, createdAt: at }],
      messages: [{ id: 'msg_1', channelId: 'chn_1', author: { kind: 'human', email: you }, text: '@assistant brouillon', mentions: ['agt_1'], createdAt: at, updatedAt: at }],
      cards: [{
        id: 'apr_9', kind: 'send-email', title: 'Relance Sodiac', requestedBy: 'assistant', requestedAt: at, channelId: 'chn_1', messageId: 'msg_1',
        state: 'approved', decidedBy: you, decidedAt: at,
      }],
    }, () => Date.parse(at))
    render(<CollabPage api={fakeFace()} chat={chat} />)
    fireEvent.click(within(await screen.findByTestId('chat-channels')).getByText('Compta'))
    // Decided, it folds into one line in its thread (α); opened, the whole card.
    fireEvent.click(await screen.findByTestId('card-decided-line'))
    const card = await screen.findByTestId('chat-card')
    expect(card.textContent).toContain('Relance Sodiac')
    expect(within(card).getByTestId('chat-card-decision').textContent).toMatch(/^Approved by /u)
    expect(within(card).queryAllByRole('button')).toHaveLength(0)
  })

  it('where the channels are not served, the rail says why and the page still works', async () => {
    const absent: ChatFace = {
      channels: () => Promise.reject(new Error('the product API is not served on this workstation')),
      agents: () => Promise.resolve([]),
      cards: () => Promise.resolve([]),
      createChannel: () => Promise.reject(new Error('x')),
      messages: () => Promise.reject(new Error('x')),
      changes: () => Promise.reject(new Error('x')),
      post: () => Promise.reject(new Error('x')),
      remove: () => Promise.reject(new Error('x')),
      addAgents: () => Promise.reject(new Error('x')),
    }
    render(<CollabPage api={fakeFace()} chat={absent} />)
    const note = await screen.findByTestId('chat-not-served')
    expect(note.textContent).toContain('Team channels are not served on this workstation.')
    expect(note.textContent).not.toContain('the product API is not served on this workstation')
    expect(await rail()).toBeTruthy()
  })
})

describe('who gives which role, and the confirmation (#86)', { timeout: 20_000 }, () => {
  const grantMember = vi.fn(async (subject: string, role: string) => ({ ok: true, value: { subject, role } }))
  /** @param role - the reader's role. @returns the administration view, opened. */
  async function admin(role: string, you = 'chef@datanalysis.re'): Promise<void> {
    grantMember.mockClear()
    const api = fakeFace({
      state: async () => state({ you, role }),
      members: async () => [
        { subject: 'duke@datanalysis.re', role: 'owner' },
        { subject: 'chef@datanalysis.re', role: 'admin' },
        { subject: 'smarion@datanalysis.re', role: 'operator' },
        { subject: 'lecteur@datanalysis.re', role: 'viewer' },
      ],
      grantMember,
    })
    render(<CollabPage api={api} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
    await screen.findByRole('group', { name: 'rôle à accorder' })
    await waitFor(() => { expect(screen.getAllByText('lecteur@datanalysis.re').length).toBeGreaterThan(0) })
  }
  const group = (name: string): HTMLElement => screen.getByRole('group', { name })

  it('an admin gives only the roles strictly below theirs, and touches no admin nor owner line', async () => {
    await admin('admin', 'autre@datanalysis.re')
    expect(screen.queryByRole('group', { name: 'rôle de duke@datanalysis.re' })).toBeNull()
    // Another admin: same rank, untouched (the core refuses it too).
    expect(screen.queryByRole('group', { name: 'rôle de chef@datanalysis.re' })).toBeNull()
    expect(screen.getAllByTestId('member-role-fixed').map(e => e.textContent)).toEqual(['Owner', 'Admin'])
    expect(within(group('rôle de smarion@datanalysis.re')).getAllByRole('button').map(b => b.textContent)).toEqual(['Lecteur', 'Opérateur'])
    expect(within(group('rôle à accorder')).getAllByRole('button').map(b => b.textContent)).toEqual(['Lecteur', 'Opérateur'])
  })

  it('a promotion to admin is asked first, naming the person and the role; « Annuler » sends nothing', async () => {
    await admin('owner', 'duke@datanalysis.re')
    fireEvent.click(within(group('rôle de smarion@datanalysis.re')).getByRole('button', { name: 'Admin' }))
    expect(screen.getByTestId('role-confirm').textContent).toContain('Faire de smarion@datanalysis.re un Admin ?')
    // The address is never cut: not in the line, not in the question.
    expect(screen.getByText('smarion@datanalysis.re', { selector: '.mndt-tag' }).getAttribute('title')).toBe('smarion@datanalysis.re')
    fireEvent.click(within(screen.getByTestId('role-confirm')).getByRole('button', { name: 'Annuler' }))
    expect(screen.queryByTestId('role-confirm')).toBeNull()
    expect(grantMember).not.toHaveBeenCalled()
    fireEvent.click(within(group('rôle de smarion@datanalysis.re')).getByRole('button', { name: 'Admin' }))
    fireEvent.click(within(screen.getByTestId('role-confirm')).getByRole('button', { name: 'Confirmer' }))
    await waitFor(() => { expect(grantMember).toHaveBeenCalledWith('smarion@datanalysis.re', 'admin') })
  })

  it('a demotion is asked first; a promotion below admin is not', async () => {
    await admin('admin')
    fireEvent.click(within(group('rôle de smarion@datanalysis.re')).getByRole('button', { name: 'Lecteur' }))
    expect(screen.getByTestId('role-confirm').textContent).toContain('Passer smarion@datanalysis.re de Opérateur à Lecteur ?')
    fireEvent.click(within(screen.getByTestId('role-confirm')).getByRole('button', { name: 'Annuler' }))
    fireEvent.click(within(group('rôle de lecteur@datanalysis.re')).getByRole('button', { name: 'Opérateur' }))
    expect(screen.queryByTestId('role-confirm')).toBeNull()
    await waitFor(() => { expect(grantMember).toHaveBeenCalledWith('lecteur@datanalysis.re', 'operator') })
  })

  it('admin to a new person is asked first too', async () => {
    await admin('owner', 'duke@datanalysis.re')
    fireEvent.change(screen.getByLabelText('adresse de la personne à accorder'), { target: { value: 'nouveau@datanalysis.re' } })
    fireEvent.click(within(group('rôle à accorder')).getByRole('button', { name: 'Admin' }))
    fireEvent.click(screen.getByRole('button', { name: 'Accorder' }))
    expect(screen.getByTestId('role-confirm').textContent).toContain('Faire de nouveau@datanalysis.re un Admin ?')
    fireEvent.click(within(screen.getByTestId('role-confirm')).getByRole('button', { name: 'Confirmer' }))
    await waitFor(() => { expect(grantMember).toHaveBeenCalledWith('nouveau@datanalysis.re', 'admin') })
  })

  it('the owner offers Owner and may change another owner\'s line, never their own', async () => {
    await admin('owner', 'duke@datanalysis.re')
    expect(screen.queryByRole('group', { name: 'rôle de duke@datanalysis.re' })).toBeNull()
    expect(within(group('rôle de chef@datanalysis.re')).getAllByRole('button').map(b => b.textContent)).toEqual(['Lecteur', 'Opérateur', 'Admin', 'Owner'])
  })

  it('roles kept in the role file: a 503 is said, and no role button nor grant form stays offered', async () => {
    grantMember.mockImplementationOnce(async () => ({ ok: false, error: 'no team authority: roles come from grants.json', status: 503, code: 'no-authority' }) as never)
    await admin('owner', 'duke@datanalysis.re')
    fireEvent.click(within(group('rôle de lecteur@datanalysis.re')).getByRole('button', { name: 'Opérateur' }))
    expect((await screen.findByTestId('roles-from-file')).textContent).toBe('Les rôles de cet espace se gèrent dans le fichier des rôles, par l\'owner.')
    expect(screen.queryByRole('group', { name: /^rôle de /u })).toBeNull()
    expect(screen.queryByLabelText('adresse de la personne à accorder')).toBeNull()
    const people = document.querySelector('[data-kind="members"]')
    expect(people instanceof HTMLElement && within(people).queryByRole('button', { name: 'Retirer' })).toBeNull()
    expect(screen.queryByText(/roles come from grants.json/u)).toBeNull()
  })

  it('without a code yet: « no team authority » is the role file, any other 503 an error in fixed words', async () => {
    grantMember.mockImplementationOnce(async () => ({ ok: false, error: 'grants.json cannot be read: line 4', status: 503 }) as never)
    await admin('owner', 'duke@datanalysis.re')
    fireEvent.click(within(group('rôle de lecteur@datanalysis.re')).getByRole('button', { name: 'Opérateur' }))
    expect(await screen.findByText('L\'action a été refusée.')).toBeTruthy()
    expect(screen.queryByText(/grants\.json/u)).toBeNull()
    expect(screen.queryByTestId('roles-from-file')).toBeNull()
    expect(group('rôle de lecteur@datanalysis.re')).toBeTruthy()
    cleanup()
    grantMember.mockImplementationOnce(async () => ({ ok: false, error: 'no team authority on this instance', status: 503 }) as never)
    await admin('owner', 'duke@datanalysis.re')
    fireEvent.click(within(group('rôle de lecteur@datanalysis.re')).getByRole('button', { name: 'Opérateur' }))
    expect(await screen.findByTestId('roles-from-file')).toBeTruthy()
  })

  it('grants-unreadable and the authority\'s 504 are errors in words, the buttons stay', async () => {
    grantMember.mockImplementationOnce(async () => ({ ok: false, error: 'line 4: unknown role', status: 503, code: 'grants-unreadable' }) as never)
    await admin('owner', 'duke@datanalysis.re')
    fireEvent.click(within(group('rôle de lecteur@datanalysis.re')).getByRole('button', { name: 'Opérateur' }))
    expect(await screen.findByText('La table des rôles est illisible.')).toBeTruthy()
    grantMember.mockImplementationOnce(async () => ({ ok: false, error: 'the authority did not answer within 10 s', status: 504 }) as never)
    fireEvent.click(within(group('rôle de lecteur@datanalysis.re')).getByRole('button', { name: 'Opérateur' }))
    expect(await screen.findByText('L\'autorité d\'équipe n\'a pas répondu en 10 s : le rôle est inchangé.')).toBeTruthy()
    expect(screen.queryByTestId('roles-from-file')).toBeNull()
  })

  it('an address with accents is refused in words', async () => {
    grantMember.mockImplementationOnce(async () => ({ ok: false, error: 'subject must be a plain ASCII e-mail', status: 400 }) as never)
    await admin('owner', 'duke@datanalysis.re')
    fireEvent.change(screen.getByLabelText('adresse de la personne à accorder'), { target: { value: 'hélène@datanalysis.re' } })
    fireEvent.click(screen.getByRole('button', { name: 'Accorder' }))
    expect(await screen.findByText('L\'adresse doit être une adresse e-mail simple, sans accent ni espace.')).toBeTruthy()
  })

  it('a rolesFrom the page does not know offers no button: closed by default', async () => {
    for (const rolesFrom of ['Authority', 'files', '', 3, null]) {
      const api = fakeFace({
        state: async () => state({ you: 'duke@datanalysis.re', role: 'owner', rolesFrom }),
        members: async () => [{ subject: 'lecteur@datanalysis.re', role: 'viewer' }],
        grantMember,
      })
      render(<CollabPage api={api} />)
      fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
      expect(await screen.findByTestId('roles-from-file')).toBeTruthy()
      expect(screen.queryByRole('group', { name: /^rôle de /u })).toBeNull()
      cleanup()
    }
    // « authority » offers them.
    const api = fakeFace({
      state: async () => state({ you: 'duke@datanalysis.re', role: 'owner', rolesFrom: 'authority' }),
      members: async () => [{ subject: 'lecteur@datanalysis.re', role: 'viewer' }],
      grantMember,
    })
    render(<CollabPage api={api} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
    expect(await screen.findByRole('group', { name: 'rôle de lecteur@datanalysis.re' })).toBeTruthy()
  })

  it('/state rolesFrom « local »: a solo station, said, and no button', async () => {
    const api = fakeFace({
      state: async () => state({ you: 'duke@datanalysis.re', role: 'owner', rolesFrom: 'local' }),
      members: async () => [{ subject: 'duke@datanalysis.re', role: 'owner' }],
      grantMember,
    })
    render(<CollabPage api={api} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
    expect((await screen.findByTestId('roles-from-file')).textContent).toBe('Ce poste n\'a qu\'un owner : il n\'y a pas de rôle à changer ici.')
  })

  it('/state says it ahead: no role button from the start', async () => {
    grantMember.mockClear()
    const api = fakeFace({
      state: async () => state({ you: 'duke@datanalysis.re', role: 'owner', rolesFrom: 'file' }),
      members: async () => [{ subject: 'lecteur@datanalysis.re', role: 'viewer' }],
      grantMember,
    })
    render(<CollabPage api={api} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
    expect(await screen.findByTestId('roles-from-file')).toBeTruthy()
    expect(screen.queryByRole('group', { name: /^rôle de /u })).toBeNull()
  })
})

describe('a briefing that ran without its facts', () => {
  it('says so on its mission card, server names only', async () => {
    const briefing = {
      id: 'mis_9', kind: 'briefing', prompt: 'briefing du matin', status: 'succeeded', createdBy: 'scheduler',
      createdAt: '2026-11-24T06:30:00.000Z', visibility: 'team', toolsUnavailable: ['workbench_facts', '<b>x</b>'],
    }
    const api = fakeFace({ state: async () => ({ ...state({ missions: [...state().missions, briefing] }), events: [] }) as never })
    render(<CollabPage api={api} />)
    const card = await waitFor(() => {
      const found = document.querySelector('[data-mission="mission:mis_9"]')
      expect(found).toBeTruthy()
      return found as HTMLElement
    })
    expect(within(card).getByTestId('mission-tools-unavailable').textContent)
      .toBe('Exécutée sans : workbench_facts. Ce qu\'elle a écrit ne les a pas consultés.')
  })

  it('a mission that ran with all its tools says nothing more', async () => {
    render(<CollabPage api={fakeFace()} />)
    await screen.findByText('# equipe')
    expect(document.querySelector('[data-testid="mission-tools-unavailable"]')).toBeNull()
  })
})

/** @returns a face with no automation, its gestures unused. */
function noAutomations(): Record<string, unknown> {
  return {
    automations: async () => ({ items: [], canAdmin: true }), toggleAutomation: vi.fn(), runAutomationNow: vi.fn(), saveAutomation: vi.fn(),
  }
}

describe('the old team feed\'s uses, moved (27/11)', () => {
  it('« Derniers passages »: the missions, newest first; Relancer a failed one, Annuler one that runs', async () => {
    const { ScheduledScreen } = await import('../src/client/scheduledScreen.tsx')
    const retryMission = vi.fn(async () => ({ ok: true }))
    const cancelMission = vi.fn(async () => ({ ok: true }))
    const missions = [
      {
        id: 'mis_a', kind: 'briefing', prompt: 'briefing du matin', status: 'failed', createdBy: 'scheduler',
        createdAt: '2026-11-26T03:30:00.000Z', error: 'Réponse coupée (limite de longueur atteinte).',
      },
      { id: 'mis_b', kind: 'custom', prompt: 'relance Orange', status: 'running', createdBy: 'duke@datanalysis.re', createdAt: '2026-11-27T06:00:00.000Z' },
    ]
    const api = { ...noAutomations(), retryMission, cancelMission }
    render(<ScheduledScreen api={api as never} missions={missions} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} />)
    const runs = await screen.findAllByTestId('recent-run')
    expect(runs[0]?.textContent).toContain('relance Orange')
    expect(runs[1]?.textContent).toContain('Réponse coupée')
    fireEvent.click(within(runs[1] as HTMLElement).getByRole('button', { name: 'Relancer' }))
    await waitFor(() => { expect(retryMission).toHaveBeenCalledWith('mis_a') })
    fireEvent.click(within(runs[0] as HTMLElement).getByRole('button', { name: 'Annuler' }))
    await waitFor(() => { expect(cancelMission).toHaveBeenCalledWith('mis_b') })
  })

  it('a refused gesture reads a fixed sentence', async () => {
    const { ScheduledScreen } = await import('../src/client/scheduledScreen.tsx')
    const missions = [{
      id: 'mis_a', kind: 'custom', prompt: 'x', status: 'failed', createdBy: 'duke@datanalysis.re', createdAt: '2026-11-26T03:30:00.000Z',
    }]
    const api = { ...noAutomations(), retryMission: async () => ({ ok: false, error: 'upstream sk-live-1' }) }
    render(<ScheduledScreen api={api as never} missions={missions} onLane={vi.fn()} title="Tâches planifiées" t={chatFrench} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Relancer' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Cela n\'a pas pu être fait : réessayez dans un moment.')
  })

  it('a mandate lists its missions in Administration', async () => {
    const { MandateRuns } = await import('../src/client/mandateRuns.tsx')
    render(<MandateRuns missions={[{ id: 'mis_1', prompt: 'revue des comptes', status: 'succeeded', createdAt: '2026-11-26T03:30:00.000Z' }]} t={chatFrench} />)
    expect(screen.getByTestId('mandate-runs').textContent).toContain('1 mission sous ce mandat')
    expect(screen.getByTestId('mandate-run').textContent).toContain('revue des comptes')
  })
})

describe('the page\'s refusals, in fixed words (beta): never the core\'s sentence nor an exception\'s', () => {
  const RAW = 'SQLITE_BUSY at /srv/mndt/state.db for duke@datanalysis.re'
  const raw = (): Promise<never> => Promise.reject(new Error(RAW))
  const refused = async (): Promise<never> => ({ ok: false, error: RAW, status: 400 }) as never
  const said = (): void => { expect(document.body.textContent).not.toContain('SQLITE_BUSY') }

  it('the state that cannot be read', async () => {
    render(<CollabPage api={fakeFace({ state: raw })} />)
    // Nothing read: said in the thread and in the activity (R-17), the two views; nowhere else.
    expect(await screen.findAllByText('L\'action a été refusée.')).toHaveLength(2)
    said()
  })

  it('the members that cannot be read, in Administration', async () => {
    let calls = 0
    const members = async (): Promise<never> => {
      calls += 1
      // The page's first read stays served; Administration's own read fails.
      return calls === 1 ? [{ subject: 'duke@datanalysis.re', role: 'owner' }] as never : raw()
    }
    render(<CollabPage api={fakeFace({ members })} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
    // A refused gesture: one banner, where it was made.
    expect(await screen.findAllByText('L\'action a été refusée.')).toHaveLength(1)
    said()
  })

  it.each([
    ['refused', refused],
    ['thrown', raw],
  ])('a grant %s', async (_, grantMember) => {
    render(<CollabPage api={fakeFace({ grantMember: grantMember })} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
    fireEvent.change(await screen.findByLabelText('adresse de la personne à accorder'), { target: { value: 'contact@datanalysis.re' } })
    fireEvent.click(screen.getByRole('button', { name: 'Accorder' }))
    // A refused gesture: one banner, where it was made.
    expect(await screen.findAllByText('L\'action a été refusée.')).toHaveLength(1)
    said()
  })

  it.each([
    ['refused', refused],
    ['thrown', raw],
  ])('a mandate %s', async (_, createMandate) => {
    render(<CollabPage api={fakeFace({ createMandate: createMandate })} />)
    fireEvent.click(within(await rail()).getByRole('button', { name: /Administration/ }))
    fireEvent.change(await screen.findByLabelText('objet du mandat'), { target: { value: 'Reporting' } })
    fireEvent.change(screen.getByLabelText('délégataire du mandat'), { target: { value: 'smarion@datanalysis.re' } })
    fireEvent.click(screen.getByRole('button', { name: 'Proposer' }))
    // A refused gesture: one banner, where it was made.
    expect(await screen.findAllByText('L\'action a été refusée.')).toHaveLength(1)
    said()
  })

  it.each([
    ['refused', refused],
    ['thrown', raw],
  ])('a mission relaunch %s', async (_, retryMission) => {
    const failed = {
      id: 'mis_3', kind: 'custom', prompt: 'panne', status: 'failed', createdBy: 'scheduler',
      createdAt: '2026-11-01T10:00:00.000Z', visibility: 'team',
    }
    const api = fakeFace({
      state: async () => ({ ...state({ missions: [...state().missions, failed] }), events: [] }) as never,
      retryMission: retryMission,
    })
    render(<CollabPage api={api} />)
    const card = await waitFor(() => {
      const found = document.querySelector('[data-mission="mission:mis_3"]')
      expect(found).toBeTruthy()
      return found as HTMLElement
    })
    fireEvent.click(within(card).getByRole('button', { name: 'Relancer' }))
    // A refused gesture: one banner, where it was made.
    expect(await screen.findAllByText('L\'action a été refusée.')).toHaveLength(1)
    said()
  })
})
