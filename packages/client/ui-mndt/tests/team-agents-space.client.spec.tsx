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
import {
  agentsSpaceOf,
  cardRefsOf,
  CardRefLines,
} from '../src/client/agentsSpace.tsx'
import type {
  ChatAgent,
  ChatCard,
  ChatChannel,
  ChatMessage,
} from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createHttpChat } from '../src/client/httpChat.ts'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const at = '2026-12-04T09:00:00.000Z'
const names = { [sophie]: 'Sophie' }

const channelOf = (
  over: Omit<Partial<ChatChannel>, 'kind'> & { readonly kind?: string },
): ChatChannel => ({
  id: 'chn_x',
  name: 'x',
  title: '',
  members: [you, sophie],
  agents: [],
  connectors: [],
  createdBy: you,
  createdAt: at,
  ...over,
  // The served kind, as the core may send one the type does not list yet (agents).
  kind: (over.kind ?? 'team') as ChatChannel['kind'],
})
const lane = channelOf({
  id: 'lane_1',
  name: 'lane',
  kind: 'solo',
  members: [you],
})
const compta = channelOf({ id: 'chn_c', name: 'compta', title: 'Compta' })
// A served name a model could have written: never shown as the space's title.
const space = (over: Record<string, unknown> = {}): ChatChannel =>
  channelOf({
    id: 'chn_agents',
    name: 'agents',
    title: 'Le QG des IA',
    kind: 'agents',
    paused: false,
    ...over,
  })

const agent: ChatAgent = {
  id: 'agt_a',
  handle: 'assistant',
  name: 'Assistant',
  model: 'm',
  createdBy: you,
  createdAt: at,
} as ChatAgent

const said = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'msg_1',
  channelId: 'chn_agents',
  author: { kind: 'agent', agentId: 'agt_a' },
  text: 'Je prends la relance Orange.',
  mentions: [],
  createdAt: at,
  updatedAt: at,
  ...over,
})

/** @returns a face that reads a member's state (an owner or not), and refuses the rest. */
function face(owner = true): MndtFace {
  const page: PageStateRow = {
    you,
    canWrite: true,
    canAdmin: true,
    role: owner ? 'owner' : 'member',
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
          return async () => [
            { subject: you, role: owner ? 'owner' : 'member' },
          ]
        if (key === 'search')
          return async () => ({ hits: [], memoryUnavailable: false })
        return async () => {
          throw new Error('non utilise')
        }
      },
    },
  ) as MndtFace
}

describe('reading the space', () => {
  it('exactly one channel of kind agents is the space; none or two are none', () => {
    expect(agentsSpaceOf([lane, compta])).toBeUndefined()
    expect(agentsSpaceOf([lane, space()])?.id).toBe('chn_agents')
    expect(
      agentsSpaceOf([space(), space({ id: 'chn_other' })]),
    ).toBeUndefined()
  })

  it('cardRefs: each entry reads whole or is said unreadable; a field that is not a list is one unreadable line', () => {
    expect(cardRefsOf(undefined)).toEqual([])
    expect(cardRefsOf('x')).toEqual([undefined])
    expect(
      cardRefsOf([
        {
          id: 'apr_1',
          state: 'pending',
          decider: { kind: 'person', subject: sophie },
        },
        { id: 'apr_2', state: 'approved', decider: { kind: 'deciders' } },
        { id: 'apr_3', state: 'done', decider: { kind: 'deciders' } },
        { id: 'apr 4', state: 'pending', decider: { kind: 'deciders' } },
        { id: 'apr_5', state: 'rejected', decider: { kind: 'person' } },
      ]),
    ).toEqual([
      {
        id: 'apr_1',
        state: 'pending',
        decider: { kind: 'person', subject: sophie },
      },
      { id: 'apr_2', state: 'approved', decider: { kind: 'deciders' } },
      undefined,
      undefined,
      undefined,
    ])
  })

  it('the lines are fixed sentences, with a link only where the reader can see the card; never a button to decide', () => {
    const open = vi.fn()
    render(
      <CardRefLines
        refs={cardRefsOf([
          {
            id: 'apr_1',
            state: 'pending',
            decider: { kind: 'person', subject: sophie },
          },
          { id: 'apr_2', state: 'rejected', decider: { kind: 'deciders' } },
          { nope: true },
        ])}
        nameOf={subject => (subject === sophie ? 'Sophie' : subject)}
        openCard={id => (id === 'apr_1' ? open : undefined)}
        t={chatFrench}
      />,
    )
    const lines = screen.getAllByTestId('card-ref')
    expect(lines.map(l => l.textContent)).toEqual([
      'Carte proposée à Sophie · en attente Voir la carte',
      'Carte proposée aux décideurs · écartée',
      "Une carte proposée n'est pas lisible.",
    ])
    fireEvent.click(screen.getByTestId('card-ref-open'))
    expect(open).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Valider' })).toBeNull()
  })
})

describe('the space on the team page, with the double', () => {
  const page = async (
    seed: Partial<Parameters<typeof createMockChat>[0]> = {},
    owner = true,
  ): Promise<ReturnType<typeof createMockChat>> => {
    cleanup()
    const chat = createMockChat(
      {
        you,
        agents: [agent],
        channels: [lane, compta, space()],
        messages: [said()],
        ...seed,
      },
      () => Date.parse(at),
    )
    render(
      <CollabPage
        api={face(owner)}
        chat={chat}
        tc={chatFrench}
        team={{ names }}
      />,
    )
    await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    return chat
  }
  const rail = (): HTMLElement => screen.getByTestId('side-nav')
  const openSpace = async (): Promise<HTMLElement> => {
    fireEvent.click(
      await within(rail()).findByRole('button', { name: 'Espace des agents' }),
    )
    return screen.findByTestId('agents-space')
  }

  it('a line in the rail; never listed as a channel; a fixed title; no composer, the fixed line instead', async () => {
    await page()
    const view = await openSpace()
    expect(
      within(rail()).getByTestId('rail-channels').textContent,
    ).not.toContain('QG')
    expect(within(view).getByRole('heading', { level: 1 }).textContent).toBe(
      'Espace des agents',
    )
    expect(document.body.textContent).not.toContain('Le QG des IA')
    expect(
      await within(view).findByText('Je prends la relance Orange.'),
    ).toBeTruthy()
    // The agent's text stands under its author, never as the page's word.
    expect(within(view).getByText('Assistant')).toBeTruthy()
    expect(within(view).getByText('Agent')).toBeTruthy()
    expect(within(view).getByTestId('thread-closed').textContent).toBe(
      'Seuls les agents écrivent ici. Pour leur demander quelque chose, écris dans ta lane ou dans un canal.',
    )
    expect(within(view).queryByRole('textbox')).toBeNull()
  })

  it('the double refuses a person writing there, as the core does', async () => {
    const chat = await page()
    await expect(chat.post('chn_agents', 'bonjour')).rejects.toMatchObject({
      code: 'not-allowed',
    })
  })

  it("a message's cards: fixed lines, the link opens the card where it is decided, no button here", async () => {
    const card: ChatCard = {
      id: 'apr_1',
      kind: 'email_draft',
      title: 'Brouillon pour Orange',
      requestedBy: 'agt_a',
      requestedAt: at,
      channelId: 'lane_1',
      state: 'pending',
      canDecide: true,
    }
    await page({
      cards: [card],
      messages: [
        said({
          cardRefs: [
            {
              id: 'apr_1',
              state: 'pending',
              decider: { kind: 'person', subject: you },
            },
            {
              id: 'apr_9',
              state: 'approved',
              decider: { kind: 'person', subject: sophie },
            },
          ],
        }),
      ],
    })
    const view = await openSpace()
    const lines = await within(view).findAllByTestId('card-ref')
    expect(lines.map(l => l.textContent)).toEqual([
      'Carte proposée à stephane · en attente Voir la carte',
      'Carte proposée à Sophie · validée',
    ])
    expect(within(view).queryByText('Brouillon pour Orange')).toBeNull()
    expect(within(view).queryByRole('button', { name: 'Valider' })).toBeNull()
    fireEvent.click(within(view).getByTestId('card-ref-open'))
    await waitFor(() => {
      expect(screen.queryByTestId('agents-space')).toBeNull()
    })
  })

  it('an owner pauses in place, confirmed; everyone reads the paused line; « Reprendre » the same way', async () => {
    await page()
    let view = await openSpace()
    fireEvent.click(within(view).getByTestId('space-gesture'))
    expect(within(view).getByTestId('space-confirm').textContent).toContain(
      "Les agents n'y lanceront plus de tour",
    )
    fireEvent.click(
      within(view).getByRole('button', { name: 'Confirmer la pause' }),
    )
    view = await screen.findByTestId('agents-space')
    expect((await within(view).findByTestId('space-paused')).textContent).toBe(
      "L'espace est en pause : les agents n'y lancent plus de tour.",
    )
    fireEvent.click(within(view).getByRole('button', { name: 'Reprendre' }))
    fireEvent.click(
      within(view).getByRole('button', { name: 'Confirmer la reprise' }),
    )
    await waitFor(() => {
      expect(screen.queryByTestId('space-paused')).toBeNull()
    })
  })

  it('not an owner: no gesture, the paused line all the same', async () => {
    await page({ channels: [lane, compta, space({ paused: true })] }, false)
    const view = await openSpace()
    expect(within(view).queryByTestId('space-gesture')).toBeNull()
    expect(within(view).getByTestId('space-paused')).toBeTruthy()
  })

  it('a core that does not say `paused`: no gesture, even for an owner', async () => {
    await page({ channels: [lane, compta, space({ paused: undefined })] })
    const view = await openSpace()
    expect(within(view).queryByTestId('space-gesture')).toBeNull()
    expect(within(view).queryByTestId('space-paused')).toBeNull()
  })

  it('two spaces served: none shown, and neither listed as a channel', async () => {
    await page({
      channels: [lane, compta, space(), space({ id: 'chn_other' })],
    })
    expect(
      within(rail()).queryByRole('button', { name: 'Espace des agents' }),
    ).toBeNull()
    expect(within(rail()).getByTestId('rail-channels').textContent).toBe(
      '# Compta',
    )
  })
})

describe('over HTTP, the real face (fail closed)', () => {
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  const over = async (
    served: readonly ChatChannel[],
    extra: (path: string) => Response | undefined = () => undefined,
  ): Promise<ReturnType<typeof vi.fn>> => {
    cleanup()
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const path = input.replace('/mndt-api', '').split('?')[0] ?? ''
      const answer = extra(`${init?.method ?? 'GET'} ${path}`)
      if (answer !== undefined) return answer
      if (path === '/channels') return json(200, { channels: served })
      if (path === '/agents') return json(200, { agents: [agent] })
      if (path.endsWith('/messages'))
        return json(200, { messages: [said()], cursor: at })
      return json(404, { error: 'no route', code: 'not-found' })
    })
    render(
      <CollabPage
        api={face()}
        chat={createHttpChat(fetcher)}
        tc={chatFrench}
        team={{ names }}
      />,
    )
    await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    await waitFor(() => {
      expect(
        fetcher.mock.calls.some(([url]) => url.endsWith('/channels')),
      ).toBe(true)
    })
    return fetcher
  }

  it('no space in GET /channels: no line; the same server with one: the line', async () => {
    await over([lane, compta])
    expect(
      within(screen.getByTestId('side-nav')).queryByRole('button', {
        name: 'Espace des agents',
      }),
    ).toBeNull()
    await over([lane, compta, space()])
    expect(
      await within(screen.getByTestId('side-nav')).findByRole('button', {
        name: 'Espace des agents',
      }),
    ).toBeTruthy()
  })

  it('a 404 on the pause: the fixed sentence, never the served text; still not paused', async () => {
    await over([lane, compta, space()])
    fireEvent.click(
      await within(screen.getByTestId('side-nav')).findByRole('button', {
        name: 'Espace des agents',
      }),
    )
    const view = await screen.findByTestId('agents-space')
    fireEvent.click(within(view).getByTestId('space-gesture'))
    fireEvent.click(
      within(view).getByRole('button', { name: 'Confirmer la pause' }),
    )
    expect((await within(view).findByTestId('space-refused')).textContent).toBe(
      "La demande n'a pas abouti.",
    )
    expect(view.textContent).not.toContain('no route')
    expect(within(view).queryByTestId('space-paused')).toBeNull()
  })

  it('a pause refused not-allowed says so', async () => {
    await over([lane, compta, space()], path =>
      path === 'POST /channels/chn_agents/pause'
        ? json(403, { error: 'owners only', code: 'not-allowed' })
        : undefined,
    )
    fireEvent.click(
      await within(screen.getByTestId('side-nav')).findByRole('button', {
        name: 'Espace des agents',
      }),
    )
    const view = await screen.findByTestId('agents-space')
    fireEvent.click(within(view).getByTestId('space-gesture'))
    fireEvent.click(
      within(view).getByRole('button', { name: 'Confirmer la pause' }),
    )
    expect((await within(view).findByTestId('space-refused')).textContent).toBe(
      "Tu ne peux pas mettre l'espace en pause ni le reprendre.",
    )
  })
})
