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
import { ChatRefusal } from '../src/client/chat.ts'
import type {
  ChatAgent,
  ChatChannel,
  ChatMessage,
} from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { CollabPage } from '../src/client/CollabPage.tsx'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import {
  DirectHead,
  NewDirectScreen,
  channelLabel,
  directLabel,
  directLimitOf,
  directRefusal,
  shownChannels,
} from '../src/client/directs.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createHttpChat } from '../src/client/httpChat.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { WebMessage, leftOf } from '../src/client/TeamFeed.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const sophie = 'sophie@datanalysis.re'
const marc = 'marc@datanalysis.re'
const at = '2026-12-04T09:00:00.000Z'
const names = { [sophie]: 'Sophie', [marc]: 'Marc' }

const channelOf = (over: Partial<ChatChannel>): ChatChannel => ({
  id: 'chn_x',
  name: 'x',
  title: '',
  kind: 'direct',
  members: [you, sophie],
  agents: [],
  connectors: [],
  createdBy: you,
  createdAt: at,
  ...over,
})

describe('naming and reading', () => {
  it('a direct is named by its other people, never by a title; the lane and a channel keep theirs', () => {
    expect(
      directLabel(
        channelOf({ members: [you, sophie, marc] }),
        you,
        names,
        chatFrench,
      ),
    ).toBe('Sophie, Marc')
    expect(
      directLabel(
        channelOf({ members: ['Stephane@DATANALYSIS.re', sophie] }),
        you,
        names,
        chatFrench,
      ),
    ).toBe('Sophie')
    expect(
      directLabel(channelOf({ members: [you] }), you, names, chatFrench),
    ).toBe('Toi uniquement')
    expect(
      channelLabel(channelOf({ title: 'TITRE' }), chatFrench, you, names),
    ).toBe('Sophie')
    expect(
      channelLabel(channelOf({ kind: 'solo' }), chatFrench, you, names),
    ).toBe('Ma lane')
    expect(
      channelLabel(
        channelOf({ kind: 'team', title: 'Compta' }),
        chatFrench,
        you,
        names,
      ),
    ).toBe('# Compta')
  })

  it('the limit is a whole number of at least two, else none', () => {
    expect(directLimitOf({ maxMembers: 8 })).toBe(8)
    for (const bad of [
      { maxMembers: 1 },
      { maxMembers: 2.5 },
      { maxMembers: '8' },
      {},
      undefined,
    ])
      expect(directLimitOf(bad)).toBeUndefined()
  })

  it("a refusal says its code's fixed sentence, never the served text", () => {
    expect(
      directRefusal(new ChatRefusal('x', 400, 'too-many-members'), chatFrench),
    ).toBe(
      'Trop de participants pour un message direct : crée plutôt un canal.',
    )
    expect(
      directRefusal(new ChatRefusal('x', 400, 'not-a-member'), chatFrench),
    ).toBe("Une des personnes n'est pas membre de l'espace.")
    expect(
      directRefusal(new ChatRefusal('x', 400, 'no-one-else'), chatFrench),
    ).toBe('Ajoute au moins une personne.')
    expect(
      directRefusal(
        new ChatRefusal('<b>texte du serveur</b>', 500, 'other'),
        chatFrench,
      ),
    ).toBe("Impossible d'ouvrir cette conversation.")
    expect(directRefusal(new Error('boom'), chatFrench)).toBe(
      "Impossible d'ouvrir cette conversation.",
    )
  })

  it("who left: from the system event only, put in words, never the message's text", () => {
    const left = {
      id: 'm',
      channelId: 'c',
      author: { kind: 'system' },
      text: 'TEXTE LIBRE',
      mentions: [],
      createdAt: at,
      systemEvent: { kind: 'left', who: sophie },
    } as unknown as ChatMessage
    expect(leftOf(left)).toBe(sophie)
    expect(
      leftOf({
        ...left,
        author: { kind: 'human', email: sophie },
      }),
    ).toBeUndefined()
    expect(
      leftOf({
        ...left,
        systemEvent: { kind: 'joined', who: sophie },
      }),
    ).toBeUndefined()
    render(
      <WebMessage
        message={left}
        header
        agents={new Map<string, ChatAgent>()}
        cards={[]}
        canDecide={false}
        onDecide={vi.fn()}
        names={names}
        t={chatFrench}
      />,
    )
    expect(screen.getByTestId('direct-left').textContent).toBe(
      'Sophie a quitté la conversation.',
    )
    expect(document.body.textContent).not.toContain('TEXTE LIBRE')
  })
})

describe('« Nouveau message »', () => {
  const draw = (
    over: Partial<Parameters<typeof NewDirectScreen>[0]> = {},
  ): ReturnType<typeof vi.fn> => {
    cleanup()
    const onOpen = vi.fn(async () => undefined as string | undefined)
    render(
      <NewDirectScreen
        members={[sophie, marc]}
        names={names}
        onOpen={onOpen}
        t={chatFrench}
        {...over}
      />,
    )
    return onOpen
  }
  const field = (): HTMLInputElement =>
    within(screen.getByTestId('new-direct')).getByPlaceholderText(
      'Nom ou adresse d\'un collègue',
    )

  it('type, pick, open: chips and no dropdown', async () => {
    const onOpen = draw()
    expect(
      screen.getByRole('button', { name: 'Ouvrir' }).hasAttribute('disabled'),
    ).toBe(true)
    expect(document.querySelector('select')).toBeNull()
    fireEvent.change(field(), { target: { value: 'sop' } })
    fireEvent.click(
      within(screen.getByTestId('direct-offered')).getByRole('button', {
        name: 'Sophie',
      }),
    )
    expect(screen.getByTestId('direct-chosen').textContent).toContain('Sophie')
    expect(field().value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Ouvrir' }))
    await waitFor(() => {
      expect(onOpen).toHaveBeenCalledWith([sophie])
    })
  })

  it('Entrée adds the only match, then opens on an empty field', async () => {
    const onOpen = draw()
    fireEvent.change(field(), { target: { value: 'marc' } })
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(screen.getByTestId('direct-chosen').textContent).toContain('Marc')
    fireEvent.keyDown(field(), { key: 'Enter' })
    await waitFor(() => {
      expect(onOpen).toHaveBeenCalledWith([marc])
    })
  })

  it('a chip is removed in one click; no match is said', () => {
    draw({ preset: [sophie] })
    fireEvent.click(screen.getByRole('button', { name: 'Retirer Sophie' }))
    expect(screen.getByTestId('direct-chosen').textContent).toBe('')
    fireEvent.change(field(), { target: { value: 'zzz' } })
    expect(screen.getByText('Aucun membre ne correspond. Cherche un nom ou une adresse.')).toBeTruthy()
  })

  it('the served limit stops the field (the reader counts)', () => {
    draw({ max: 2, preset: [sophie] })
    expect(field().disabled).toBe(true)
    expect(screen.getByTestId('direct-full').textContent).toBe(
      'Pas plus de 2 personnes dans un message direct.',
    )
  })

  it("a refusal says the page's sentence", async () => {
    draw({
      preset: [sophie],
      onOpen: vi.fn(
        async () => "Une des personnes n'est pas membre de l'espace.",
      ),
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ouvrir' }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      "Une des personnes n'est pas membre de l'espace.",
    )
  })

  it('widening says the history stays behind', () => {
    draw({ preset: [sophie], widening: true })
    expect(screen.getByTestId('direct-widening').textContent).toBe(
      "Une nouvelle conversation s'ouvre : les personnes ajoutées ne verront pas l'historique.",
    )
  })
})

describe("a direct's head", () => {
  it('« Quitter » is confirmed in place; a refusal is said', async () => {
    const onLeave = vi.fn(
      async () => 'Impossible de quitter cette conversation.',
    )
    render(
      <DirectHead
        channel={channelOf({})}
        you={you}
        names={names}
        onAdd={vi.fn()}
        onLeave={onLeave}
        t={chatFrench}
      />,
    )
    expect(screen.getByRole('heading').textContent).toBe('Sophie')
    expect(screen.getByTestId('direct-head').textContent).toContain(
      'Message direct',
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Quitter la conversation' }),
    )
    fireEvent.click(
      within(screen.getByTestId('direct-leave')).getByRole('button', {
        name: 'Annuler',
      }),
    )
    expect(onLeave).not.toHaveBeenCalled()
    fireEvent.click(
      screen.getByRole('button', { name: 'Quitter la conversation' }),
    )
    fireEvent.click(
      within(screen.getByTestId('direct-leave')).getByRole('button', {
        name: 'Quitter la conversation',
      }),
    )
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Impossible de quitter cette conversation.',
    )
    expect(onLeave).toHaveBeenCalledTimes(1)
  })

  it('no route, no gesture', () => {
    render(
      <DirectHead
        channel={channelOf({})}
        you={you}
        names={names}
        t={chatFrench}
      />,
    )
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })
})

/** @returns a face that reads a plain member's state (with the space's members), and refuses the rest. */
function face(): MndtFace {
  const page: PageStateRow = {
    you,
    canWrite: true,
    canAdmin: false,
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
            { subject: you, role: 'owner' },
            { subject: sophie, role: 'operator' },
            { subject: marc, role: 'operator' },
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

describe('the whole way, on the team page and the double', () => {
  const lane: ChatChannel = channelOf({
    id: 'lane_1',
    name: 'lane',
    kind: 'solo',
    members: [you],
  })
  const compta: ChatChannel = channelOf({
    id: 'chn_c',
    name: 'compta',
    title: 'Compta',
    kind: 'team',
    members: [you, sophie],
  })
  const page = async (
    seed: Partial<Parameters<typeof createMockChat>[0]> = {},
    // false: a core that serves no direct route.
    served = true,
  ): Promise<ReturnType<typeof createMockChat>> => {
    cleanup()
    const chat = createMockChat(
      {
        you,
        agents: [],
        channels: [lane, compta],
        ...(served ? { directs: { members: [sophie, marc], maxMembers: 4 } } : {}),
        ...seed,
      },
      () => Date.parse(at),
    )
    render(
      <CollabPage api={face()} chat={chat} tc={chatFrench} team={{ names }} />,
    )
    await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    return chat
  }
  const rail = (): HTMLElement => screen.getByTestId('side-nav')
  const newMessage = async (...people: string[]): Promise<void> => {
    fireEvent.click(
      await within(rail()).findByRole('button', { name: 'Nouveau message' }),
    )
    const sheet = await screen.findByTestId('new-direct')
    for (const name of people) {
      fireEvent.change(
        within(sheet).getByPlaceholderText('Nom ou adresse d\'un collègue'),
        { target: { value: name.slice(0, 3) } },
      )
      fireEvent.click(
        within(within(sheet).getByTestId('direct-offered')).getByRole(
          'button',
          { name },
        ),
      )
    }
    fireEvent.click(within(sheet).getByRole('button', { name: 'Ouvrir' }))
  }
  const directsListed = (): string[] =>
    within(rail()).queryByTestId('rail-directs') === null
      ? []
      : within(within(rail()).getByTestId('rail-directs'))
        .getAllByRole('button')
        .map(b => b.textContent ?? '')

  it('not served: no section, no « Nouveau message »', async () => {
    await page({}, false)
    expect(within(rail()).queryByTestId('rail-directs-head')).toBeNull()
    expect(
      within(rail()).queryByRole('button', { name: 'Nouveau message' }),
    ).toBeNull()
  })

  it('open a direct: its people for a title, « Message direct », no context card; listed once in the rail', async () => {
    await page()
    await newMessage('Sophie')
    const head = await screen.findByTestId('direct-head')
    expect(within(head).getByRole('heading').textContent).toBe('Sophie')
    expect(screen.queryByRole('button', { name: /Contexte/u })).toBeNull()
    expect(await screen.findByTestId('chat-empty')).toBeTruthy()
    expect(screen.getByTestId('chat-empty').textContent).toBe(
      'Écris le premier message. Pour appeler un agent, tape @.',
    )
    expect(screen.getByTestId('channel-mode').textContent).toContain(
      'Message direct',
    )
    await waitFor(() => {
      expect(directsListed()).toEqual(['Sophie'])
    })
    // The same people again: the same conversation, never a second one.
    await newMessage('Sophie')
    await screen.findByTestId('direct-head')
    expect(directsListed()).toEqual(['Sophie'])
    // A direct is not a team channel: absent from Canaux.
    expect(
      within(within(rail()).getByTestId('rail-channels'))
        .getAllByRole('button')
        .map(b => b.textContent),
    ).toEqual(['# Compta'])
  })

  it('« Ajouter » opens a new conversation, the history left behind', async () => {
    await page()
    await newMessage('Sophie')
    fireEvent.click(
      within(await screen.findByTestId('direct-head')).getByRole('button', {
        name: /Ajouter/u,
      }),
    )
    const sheet = await screen.findByTestId('new-direct')
    expect(within(sheet).getByTestId('direct-chosen').textContent).toContain(
      'Sophie',
    )
    expect(within(sheet).getByTestId('direct-widening')).toBeTruthy()
    fireEvent.change(
      within(sheet).getByPlaceholderText('Nom ou adresse d\'un collègue'),
      { target: { value: 'mar' } },
    )
    fireEvent.click(
      within(within(sheet).getByTestId('direct-offered')).getByRole('button', {
        name: 'Marc',
      }),
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Ouvrir' }))
    await waitFor(() => {
      expect(
        within(screen.getByTestId('direct-head')).getByRole('heading')
          .textContent,
      ).toBe('Sophie, Marc')
    })
    expect(directsListed()).toEqual(['Sophie', 'Sophie, Marc'])
  })

  it('« Quitter » takes it off the rail and back to the lane; unreadable afterwards', async () => {
    const chat = await page()
    await newMessage('Sophie')
    const head = await screen.findByTestId('direct-head')
    const id =
      (await chat.channels()).find(c => c.kind === 'direct')?.id ?? ''
    fireEvent.click(
      within(head).getByRole('button', { name: 'Quitter la conversation' }),
    )
    fireEvent.click(
      within(screen.getByTestId('direct-leave')).getByRole('button', {
        name: 'Quitter la conversation',
      }),
    )
    await waitFor(() => {
      expect(screen.queryByTestId('direct-head')).toBeNull()
    })
    expect(directsListed()).toEqual([])
    expect((await chat.channels()).some(c => c.id === id)).toBe(false)
    // Gone for the one who left: their read of it is refused, as the core does for a non-member.
    await expect(chat.messages(id)).rejects.toThrow()
  })

  it('alone in a direct: readable, no composer, said', async () => {
    await page({
      channels: [lane, compta, channelOf({ id: 'chn_d', members: [you] })],
    })
    fireEvent.click(
      await within(rail()).findByRole('button', { name: 'Toi uniquement' }),
    )
    expect(await screen.findByTestId('direct-alone')).toBeTruthy()
    expect(screen.getByTestId('direct-alone').textContent).toBe(
      'Tu es seul dans cette conversation.',
    )
    expect(screen.queryByTestId('chat-composer')).toBeNull()
  })
})

describe('fail closed outside the team path (C, #203)', () => {
  const agentOf = (id: string, handle: string): ChatAgent => ({
    id, handle, name: handle, provider: 'scaleway-genapi', model: 'glm-5.3', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at,
  })
  const lane: ChatChannel = channelOf({ id: 'lane_1', name: 'lane', kind: 'solo', members: [you] })
  const compta: ChatChannel = channelOf({ id: 'chn_c', name: 'compta', title: 'Compta', kind: 'team', members: [you, sophie] })
  const theirs: ChatChannel = channelOf({ id: 'chn_theirs', members: [sophie, marc] })
  const mine: ChatChannel = channelOf({ id: 'chn_mine', members: [you, sophie] })

  it('one filter at the source: no direct where none is served, none the reader is not in, none for an unknown reader', () => {
    const all = [lane, compta, theirs, mine, channelOf({ id: 'chn_case', members: ['Stephane@DATANALYSIS.re', marc] })]
    expect(shownChannels(all, true, you).map(c => c.id)).toEqual(['lane_1', 'chn_c', 'chn_mine', 'chn_case'])
    expect(shownChannels(all, false, you).map(c => c.id)).toEqual(['lane_1', 'chn_c'])
    expect(shownChannels(all, true, undefined).map(c => c.id)).toEqual(['lane_1', 'chn_c'])
    expect(shownChannels(all, true, ' ').map(c => c.id)).toEqual(['lane_1', 'chn_c'])
  })

  it('a direct the core serves without the reader in it is never shown', async () => {
    const base = createMockChat(
      { you, agents: [], channels: [lane, compta, mine], directs: { members: [sophie, marc] } },
      () => Date.parse(at),
    )
    const chat = { ...base, channels: async () => [...(await base.channels()), theirs] }
    render(<CollabPage api={face()} chat={chat} tc={chatFrench} team={{ names }} />)
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    await waitFor(() => { expect(within(rail).getByTestId('rail-directs').textContent).toBe('Sophie') })
    expect(within(rail).queryByRole('button', { name: 'Sophie, Marc' })).toBeNull()
  })

  it('no direct route: a direct served anyway appears nowhere, on the team page or the legacy one', async () => {
    const chat = createMockChat({ you, agents: [], channels: [lane, compta, mine] }, () => Date.parse(at))
    render(<CollabPage api={face()} chat={chat} tc={chatFrench} team={{ names }} />)
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    await waitFor(() => { expect(within(rail).getByTestId('rail-channels').textContent).toBe('# Compta') })
    expect(within(rail).queryByTestId('rail-directs')).toBeNull()
    cleanup()
    render(<CollabPage api={face()} chat={chat} tc={chatFrench} />)
    await waitFor(() => { expect(document.querySelector('option[value="chat:chn_c"]')).not.toBeNull() })
    expect(document.querySelector('option[value="chat:chn_mine"]')).toBeNull()
  })

  it('« @ » in a direct offers only the agents the core made callable there', async () => {
    const chat = createMockChat({
      you, agents: [agentOf('agt_a', 'assistant'), agentOf('agt_b', 'analyste')], channels: [lane, compta], directs: { members: [sophie], agents: ['agt_a'] },
    }, () => Date.parse(at))
    render(<CollabPage api={face()} chat={chat} tc={chatFrench} team={{ names }} />)
    const rail = await screen.findByTestId('side-nav', {}, { timeout: 5000 })
    fireEvent.click(await within(rail).findByRole('button', { name: 'Nouveau message' }))
    const sheet = await screen.findByTestId('new-direct')
    fireEvent.change(within(sheet).getByPlaceholderText('Nom ou adresse d\'un collègue'), { target: { value: 'sop' } })
    fireEvent.click(within(within(sheet).getByTestId('direct-offered')).getByRole('button', { name: 'Sophie' }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Ouvrir' }))
    await screen.findByTestId('direct-head')
    const box = within(await screen.findByTestId('chat-composer')).getByRole('textbox')
    fireEvent.change(box, { target: { value: '@', selectionStart: 1 } })
    const offered = within(await screen.findByTestId('chat-mentions')).getAllByRole('option').map(o => o.textContent ?? '')
    expect(offered).toHaveLength(1)
    expect(offered[0]).toContain('@assistant')
  })

  it('the legacy thread says who left in a fixed sentence, and nothing for an unknown event', async () => {
    const said = (id: string, event: unknown): ChatMessage => ({
      id, channelId: mine.id, author: { kind: 'system' }, text: 'TEXTE LIBRE', mentions: [], createdAt: at, updatedAt: at, systemEvent: event,
    } as unknown as ChatMessage)
    const chat = createMockChat({
      you, agents: [], channels: [mine], messages: [said('m1', { kind: 'left', who: sophie }), said('m2', { kind: 'renamed', to: '<b>x</b>' })],
    }, () => Date.parse(at))
    render(
      <ChannelThread chat={chat} channel={mine} agents={[]} cards={[]} canDecide={false} onDecide={vi.fn()} t={chatFrench} pollMs={20} />,
    )
    expect((await screen.findByTestId('direct-left')).textContent).toContain('a quitté la conversation.')
    expect(screen.getAllByTestId('direct-left')).toHaveLength(1)
    expect(document.body.textContent).not.toContain('TEXTE LIBRE')
    expect(document.body.innerHTML).not.toContain('&lt;b&gt;x')
  })
})

describe('fail closed over HTTP (C on #204, same shape)', () => {
  it('a 404 on GET /directs/limits: no section, and a direct served anyway appears nowhere; a limit read turns them on', async () => {
    const lane = channelOf({ id: 'lane_1', name: 'lane', kind: 'solo', members: [you] })
    const direct = channelOf({ id: 'chn_d', name: 'd1', kind: 'direct', members: [you, sophie] })
    const over = async (limits: boolean): Promise<void> => {
      cleanup()
      const fetcher = vi.fn(async (input: string) => {
        const path = input.replace('/mndt-api', '').split('?')[0]
        const json = (status: number, body: unknown): Response =>
          new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
        if (path === '/channels') return json(200, { channels: [lane, direct] })
        if (path === '/agents') return json(200, { agents: [] })
        if (path === '/directs/limits' && limits) return json(200, { maxMembers: 4 })
        return json(404, { error: 'no route', code: 'not-found' })
      })
      render(<CollabPage api={face()} chat={createHttpChat(fetcher)} tc={chatFrench} team={{ names }} />)
      await screen.findByTestId('side-nav', {}, { timeout: 5000 })
      await waitFor(() => { expect(fetcher.mock.calls.some(([url]) => url.endsWith('/directs/limits'))).toBe(true) })
    }
    await over(false)
    const rail = screen.getByTestId('side-nav')
    expect(within(rail).queryByTestId('rail-directs-head')).toBeNull()
    expect(within(rail).queryByRole('button', { name: 'Nouveau message' })).toBeNull()
    // Same server but for the limit (below, the direct is listed): the empty rail is the filter's, not a failed read.
    expect(screen.queryByText('Sophie')).toBeNull()
    await over(true)
    expect(await within(screen.getByTestId('side-nav')).findByRole('button', { name: 'Nouveau message' })).toBeTruthy()
    expect(within(screen.getByTestId('rail-directs')).getByRole('button').textContent).toContain('Sophie')
  })
})
