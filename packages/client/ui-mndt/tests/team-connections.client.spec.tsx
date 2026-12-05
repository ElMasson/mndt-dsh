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
import { chatFrench } from '../src/client/chatLocales.ts'
import {
  ConnectionsScreen,
  connectionsOf,
} from '../src/client/connections.tsx'
import type { ConnectionsFace } from '../src/client/connections.tsx'
import { CollabPage } from '../src/client/CollabPage.tsx'
import type { MndtFace, PageStateRow } from '../src/client/face.ts'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-12-01T08:00:00.000Z'
const KEY = 'sk_live_9f3a7c-not-to-be-seen'

/** The catalogue as the core would serve it to a member, one row per state. */
const ROWS: readonly Record<string, unknown>[] = [
  {
    connector: 'qonto',
    label: 'Qonto',
    kind: 'key',
    state: 'missing',
    usable: true,
    can: { connect: true, disconnect: false },
  },
  {
    connector: 'lemlist',
    label: 'Lemlist',
    kind: 'key',
    state: 'connected',
    usable: true,
    account: 'stephane@lemlist',
    at,
    expiresAt: '2027-03-01T00:00:00.000Z',
    can: { connect: false, disconnect: true },
  },
  {
    connector: 'brevo',
    label: 'Brevo',
    kind: 'key',
    state: 'expired',
    usable: true,
    can: { connect: true, disconnect: true },
  },
  {
    connector: 'office365',
    label: 'Office 365',
    kind: 'oauth',
    state: 'missing',
    usable: true,
    can: { connect: true, disconnect: false },
  },
]

const faceOf = (
  rows: readonly Record<string, unknown>[] = ROWS,
  over: Partial<ConnectionsFace> = {},
): ConnectionsFace => ({
  connections: async () => ({ connections: rows }),
  connectKey: vi.fn(async () => undefined),
  disconnect: vi.fn(async () => undefined),
  ...over,
})
const draw = async (face: ConnectionsFace): Promise<void> => {
  cleanup()
  render(<ConnectionsScreen face={face} t={chatFrench} />)
  await screen.findAllByTestId('connection-row')
}
const row = (connector: string): HTMLElement => {
  const found = screen
    .getAllByTestId('connection-row')
    .find(r => r.dataset.connector === connector)
  if (found === undefined) throw new Error(`no row ${connector}`)
  return found
}
const keyField = (): HTMLInputElement => {
  const input = within(screen.getByTestId('connection-key')).getByLabelText(
    /Clé d'API/u,
  )
  if (!(input instanceof HTMLInputElement)) throw new Error('not an input')
  return input
}
/** Type a key the way a person does, without React ever holding it. */
const type = (value: string): void => {
  // Through the native setter, as a keystroke does: React's own tracker of the value is not told.
  fireEvent.input(keyField(), { target: { value } })
}

/**
 * Every string React holds for the rendered tree, apart: each fiber's props, and each component's
 * hooks (its state, its memos). A DOM node is not followed: the field's own value is the browser's.
 *
 * It reads React's internals, pinned to react and react-dom 18.3.1 (this repository's): the root
 * fiber under the container's `__reactContainer$<random>` key, the fibers' `memoizedProps`,
 * `memoizedState`, `child`, `sibling`, `tag` (0 for a function component), and a function
 * component's hooks as a list linked by `next`, each keeping its `memoizedState`. Another major
 * version may move them: the positive witnesses of the test below (a string only a hook holds, a
 * string the props hold) then fail first, so the walk can never pass by finding nothing.
 * @returns the strings found, in the props and in the hooks.
 */
const heldByReact = (): { readonly props: string[]; readonly hooks: string[]; readonly all: string[] } => {
  const props: string[] = []
  const hooks: string[] = []
  const seen = new Set<unknown>()
  const collect = (into: string[], value: unknown, depth: number): void => {
    if (depth > 8 || value === null || value === undefined) return
    if (typeof value === 'string') { into.push(value); return }
    if (typeof value !== 'object' || seen.has(value) || value instanceof Node) return
    seen.add(value)
    for (const inner of Object.values(value)) collect(into, inner, depth + 1)
  }
  interface Fiber { tag: number; memoizedProps: unknown; memoizedState: unknown; child: Fiber | null; sibling: Fiber | null }
  const walk = (start: Fiber | null): void => {
    for (let fiber = start; fiber !== null; fiber = fiber.sibling) {
      collect(props, fiber.memoizedProps, 0)
      // A function component (tag 0) keeps its hooks as a list; any other fiber, one state.
      if (fiber.tag === 0) {
        interface Hook { memoizedState?: unknown; next?: Hook | null }
        for (let hook = fiber.memoizedState as Hook | null; hook !== null && typeof hook === 'object'; hook = hook.next ?? null) {
          collect(hooks, hook.memoizedState, 0)
        }
      } else collect(props, fiber.memoizedState, 0)
      walk(fiber.child)
    }
  }
  const host = document.body.firstElementChild
  const rootKey = host === null ? undefined : Object.keys(host).find(k => k.startsWith('__reactContainer$'))
  if (host === null || rootKey === undefined) throw new Error('no React root')
  walk((host as unknown as Record<string, Fiber>)[rootKey] ?? null)
  return { props, hooks, all: [...props, ...hooks] }
}

describe('reading the connections, defensively', () => {
  it('keeps only the rows it can read whole; absent `usable` or `can` means no', () => {
    const read = connectionsOf({
      connections: [
        ...ROWS,
        { connector: 'attio', kind: 'magic', state: 'missing' },
        { connector: 'x', kind: 'key', state: 'pending' },
        { kind: 'key', state: 'missing' },
        {
          connector: 'dolibarr',
          kind: 'key',
          state: 'connected',
          at: 'pas une date',
        },
        'qonto',
      ],
    })
    expect(read?.map(c => c.connector)).toEqual([
      'qonto',
      'lemlist',
      'brevo',
      'office365',
      'dolibarr',
    ])
    const bare = read?.find(c => c.connector === 'dolibarr')
    expect(bare).toMatchObject({
      label: 'dolibarr',
      usable: false,
      at: undefined,
      can: { connect: false, disconnect: false },
    })
  })

  it('a body that is not a list is unreadable, never an empty catalogue', () => {
    expect(connectionsOf([])).toBeUndefined()
    expect(connectionsOf({ connections: 'qonto' })).toBeUndefined()
    expect(connectionsOf(undefined)).toBeUndefined()
    expect(connectionsOf({ connections: [] })).toEqual([])
  })
})

describe('Mes connecteurs', () => {
  it('says each state in one fixed sentence, with one gesture at most', async () => {
    await draw(faceOf())
    expect(row('qonto').textContent).toContain('Qonto · Non connecté.')
    expect(
      within(row('qonto'))
        .getAllByRole('button')
        .map(b => b.textContent),
    ).toEqual(['Connecter'])
    expect(row('lemlist').textContent).toMatch(
      /Lemlist · Connecté · stephane@lemlist · depuis le .*2026 · expire le .*2027/u,
    )
    expect(
      within(row('lemlist'))
        .getAllByRole('button')
        .map(b => b.textContent),
    ).toEqual(['Déconnecter'])
    expect(row('brevo').textContent).toContain('Brevo · Connexion expirée.')
  })

  it('an OAuth connector offers nothing yet (phase 2), whatever `can` says', async () => {
    await draw(faceOf())
    expect(row('office365').textContent).toContain(
      'Office 365 · Non connecté.',
    )
    expect(within(row('office365')).queryAllByRole('button')).toHaveLength(0)
  })

  it('a closed vault: temporarily unavailable, and no connecting', async () => {
    await draw(
      faceOf([
        { ...ROWS[0], usable: false },
        {
          connector: 'brevo',
          label: 'Brevo',
          kind: 'key',
          state: 'missing',
          can: { connect: true },
        },
      ]),
    )
    expect(row('qonto').textContent).toContain(
      'Qonto · Momentanément indisponible.',
    )
    expect(within(row('qonto')).queryAllByRole('button')).toHaveLength(0)
    expect(within(row('brevo')).queryAllByRole('button')).toHaveLength(0)
  })

  it('a connected row with a closed vault, or without `usable`: no gesture at all, not even Déconnecter', async () => {
    await draw(faceOf([
      { connector: 'lemlist', label: 'Lemlist', kind: 'key', state: 'connected', usable: false, at, can: { connect: false, disconnect: true } },
      { connector: 'brevo', label: 'Brevo', kind: 'key', state: 'expired', can: { connect: true, disconnect: true } },
    ]))
    expect(row('lemlist').textContent).toContain('Lemlist · Momentanément indisponible.')
    expect(within(row('lemlist')).queryAllByRole('button')).toHaveLength(0)
    expect(within(row('brevo')).queryAllByRole('button')).toHaveLength(0)
  })

  it('no gesture the core does not allow', async () => {
    await draw(
      faceOf([
        {
          connector: 'qonto',
          label: 'Qonto',
          kind: 'key',
          state: 'missing',
          usable: true,
        },
      ]),
    )
    expect(within(row('qonto')).queryAllByRole('button')).toHaveLength(0)
  })

  it('a key is typed in a masked field, sent once, and never in the page', async () => {
    const face = faceOf()
    await draw(face)
    fireEvent.click(
      within(row('qonto')).getByRole('button', { name: 'Connecter' }),
    )
    const input = keyField()
    expect(input.type).toBe('password')
    expect(input.autocomplete).toBe('off')
    const submit = within(screen.getByTestId('connection-key')).getByRole(
      'button',
      { name: 'Connecter' },
    )
    expect(submit).toHaveProperty('disabled', true)
    type(KEY)
    expect(submit).toHaveProperty('disabled', false)
    // Typed, the key is in the field only: no attribute, no text of the page carries it...
    expect(document.body.innerHTML).not.toContain(KEY)
    expect(input.getAttribute('value')).toBeNull()
    expect(input.defaultValue).toBe('')
    // ...and React holds none of it: neither a state, nor a prop, nor a memo of the rendered tree.
    // The walk does see what the screen holds. In the hooks: Lemlist's account, kept whole in the
    // rows' state, and only there (the page shows it inside a longer sentence). In the props: a label.
    const held = heldByReact()
    expect(held.hooks).toContain('stephane@lemlist')
    expect(held.props).not.toContain('stephane@lemlist')
    expect(held.props).toContain('Qonto')
    expect(held.all.some(text => text.includes(KEY))).toBe(false)
    fireEvent.click(submit)
    await waitFor(() => {
      expect(face.connectKey).toHaveBeenCalledWith('qonto', KEY)
    })
    expect(face.connectKey).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(screen.queryByTestId('connection-key')).toBeNull()
    })
    expect(document.body.innerHTML).not.toContain(KEY)
    expect(heldByReact().all.some(text => text.includes(KEY))).toBe(false)
  })

  it('one send at a time: a second one while the first is under way is refused, its field left as typed', async () => {
    let release: () => void = () => undefined
    const face = faceOf(ROWS, {
      connectKey: vi.fn(() => new Promise<void>((settle) => { release = settle })),
    })
    await draw(face)
    fireEvent.click(within(row('qonto')).getByRole('button', { name: 'Connecter' }))
    type(KEY)
    const submit = within(screen.getByTestId('connection-key')).getByRole('button', { name: 'Connecter' })
    // A double click: the button is disabled at once, the second click sends nothing.
    fireEvent.click(submit)
    fireEvent.click(submit)
    await waitFor(() => { expect(submit).toHaveProperty('disabled', true) })
    // Typed again and sent by the keyboard while the first is under way: refused, the field intact.
    type('second-key')
    fireEvent.submit(screen.getByTestId('connection-key'))
    expect(face.connectKey).toHaveBeenCalledTimes(1)
    expect(face.connectKey).toHaveBeenCalledWith('qonto', KEY)
    expect(keyField().value).toBe('second-key')
    release()
    await waitFor(() => { expect(screen.queryByTestId('connection-key')).toBeNull() })
    expect(face.connectKey).toHaveBeenCalledTimes(1)
  })

  it('a refused key: a fixed sentence, the field emptied, the field kept open', async () => {
    const face = faceOf(ROWS, {
      connectKey: vi.fn(async () => {
        throw new ChatRefusal(
          `provider says: ${KEY} is wrong`,
          400,
          'key-rejected',
        )
      }),
    })
    await draw(face)
    fireEvent.click(
      within(row('qonto')).getByRole('button', { name: 'Connecter' }),
    )
    type(KEY)
    fireEvent.submit(screen.getByTestId('connection-key'))
    expect(
      (await within(row('qonto')).findByTestId('connection-error')).textContent,
    ).toBe('Clé refusée par Qonto.')
    expect(keyField().value).toBe('')
    expect(document.body.innerHTML).not.toContain(KEY)
  })

  it('any other refusal is the generic one, never the served text', async () => {
    for (const [failure, said] of [
      [
        new ChatRefusal('busy', 409, 'connector-busy'),
        'Connecteur occupé, réessaie dans un instant.',
      ],
      [
        new ChatRefusal('the vault said something odd', 500, 'vault-whatever'),
        'Connexion refusée.',
      ],
      [new Error('network'), 'Connexion refusée.'],
    ] as const) {
      await draw(
        faceOf(ROWS, {
          connectKey: vi.fn(async () => {
            throw failure
          }),
        }),
      )
      fireEvent.click(
        within(row('qonto')).getByRole('button', { name: 'Connecter' }),
      )
      type('k')
      fireEvent.submit(screen.getByTestId('connection-key'))
      expect(
        (await within(row('qonto')).findByTestId('connection-error'))
          .textContent,
      ).toBe(said)
    }
  })

  it('blanks alone leave « Connecter » off; a browser\'s autofill (a change event) turns it on', async () => {
    await draw(faceOf())
    fireEvent.click(within(row('qonto')).getByRole('button', { name: 'Connecter' }))
    const submit = within(screen.getByTestId('connection-key')).getByRole('button', { name: 'Connecter' })
    type('   ')
    expect(submit).toHaveProperty('disabled', true)
    fireEvent.change(keyField(), { target: { value: KEY } })
    expect(submit).toHaveProperty('disabled', false)
  })

  it('cancelling empties the field; a blank key is never sent', async () => {
    const face = faceOf()
    await draw(face)
    fireEvent.click(
      within(row('qonto')).getByRole('button', { name: 'Connecter' }),
    )
    type('   ')
    fireEvent.submit(screen.getByTestId('connection-key'))
    expect(face.connectKey).not.toHaveBeenCalled()
    type(KEY)
    fireEvent.click(
      within(screen.getByTestId('connection-key')).getByRole('button', {
        name: 'Annuler',
      }),
    )
    expect(screen.queryByTestId('connection-key')).toBeNull()
    fireEvent.click(
      within(row('qonto')).getByRole('button', { name: 'Connecter' }),
    )
    expect(keyField().value).toBe('')
  })

  it('disconnecting is confirmed in place, and can be cancelled', async () => {
    const face = faceOf()
    await draw(face)
    fireEvent.click(
      within(row('lemlist')).getByRole('button', { name: 'Déconnecter' }),
    )
    expect(screen.getByTestId('connection-leave').textContent).toContain(
      'Déconnecter Lemlist ? Les agents ne se serviront plus de ce compte pour toi.',
    )
    fireEvent.click(
      within(screen.getByTestId('connection-leave')).getByRole('button', {
        name: 'Annuler',
      }),
    )
    expect(face.disconnect).not.toHaveBeenCalled()
    fireEvent.click(
      within(row('lemlist')).getByRole('button', { name: 'Déconnecter' }),
    )
    fireEvent.click(
      within(screen.getByTestId('connection-leave')).getByRole('button', {
        name: 'Déconnecter',
      }),
    )
    await waitFor(() => {
      expect(face.disconnect).toHaveBeenCalledWith('lemlist')
    })
  })

  it('a refused disconnection says so, in its own words', async () => {
    await draw(
      faceOf(ROWS, {
        disconnect: vi.fn(async () => {
          throw new ChatRefusal('no', 403, 'not-allowed')
        }),
      }),
    )
    fireEvent.click(
      within(row('lemlist')).getByRole('button', { name: 'Déconnecter' }),
    )
    fireEvent.click(
      within(screen.getByTestId('connection-leave')).getByRole('button', {
        name: 'Déconnecter',
      }),
    )
    expect(
      (await within(row('lemlist')).findByTestId('connection-error'))
        .textContent,
    ).toBe('Déconnexion refusée.')
  })

  it('an unreadable list is said, never shown as an empty catalogue', async () => {
    render(
      <ConnectionsScreen
        face={faceOf(ROWS, {
          connections: async () => {
            throw new Error('down')
          },
        })}
        t={chatFrench}
      />,
    )
    expect((await screen.findByRole('alert')).textContent).toBe(
      "Tes connexions n'ont pas pu être lues.",
    )
    expect(screen.queryByTestId('connection-row')).toBeNull()
  })

  it("a key field opens at arrival for the connector asked (a card's « Connecter »)", async () => {
    render(<ConnectionsScreen face={faceOf()} open="qonto" t={chatFrench} />)
    await screen.findAllByTestId('connection-row')
    expect(within(row('qonto')).getByTestId('connection-key')).toBeTruthy()
  })
})

/** @returns the face, that route left out (a core that does not serve it). */
const without = (face: ConnectionsFace, route: 'connectKey' | 'disconnect'): ConnectionsFace =>
  Object.fromEntries(Object.entries(face).filter(([name]) => name !== route))

describe('a route the core does not serve (C on #200)', () => {
  it('no disconnection served: no « Déconnecter » on a connected row, never a click that does nothing', async () => {
    await draw(without(faceOf(), 'disconnect'))
    expect(within(row('lemlist')).queryByRole('button', { name: 'Déconnecter' })).toBeNull()
    expect(within(row('lemlist')).queryAllByRole('button')).toHaveLength(0)
    // The key route still served: « Connecter » stays where it may.
    expect(within(row('qonto')).getByRole('button', { name: 'Connecter' })).toBeTruthy()
  })

  it('no key route served: no « Connecter », no key field', async () => {
    await draw(without(faceOf(), 'connectKey'))
    expect(within(row('qonto')).queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryByTestId('connection-key')).toBeNull()
    expect(within(row('lemlist')).getByRole('button', { name: 'Déconnecter' })).toBeTruthy()
  })
})

describe('the double, as the core will answer', () => {
  it('connects, refuses a bad key, disconnects; it never keeps a key', async () => {
    const chat = createMockChat(
      { you, agents: [], channels: [], connections: ROWS },
      () => Date.parse(at),
    )
    await chat.connectKey?.('qonto', KEY)
    const after = connectionsOf(await chat.connections?.())
    expect(after?.find(c => c.connector === 'qonto')).toMatchObject({
      state: 'connected',
      can: { connect: false, disconnect: true },
    })
    expect(JSON.stringify(await chat.connections?.())).not.toContain(KEY)
    await expect(chat.connectKey?.('brevo', 'bad-key')).rejects.toMatchObject({
      code: 'key-rejected',
    })
    await expect(chat.connectKey?.('office365', KEY)).rejects.toMatchObject({
      code: 'not-allowed',
    })
    await chat.disconnect?.('lemlist')
    expect(
      connectionsOf(await chat.connections?.())?.find(
        c => c.connector === 'lemlist',
      ),
    ).toMatchObject({ state: 'missing', account: undefined })
    expect('connections' in createMockChat({ you, agents: [], channels: [] })).toBe(false)
  })
})

/** @returns a page state for a plain member. */
function state(): PageStateRow {
  return {
    you,
    canWrite: true,
    canAdmin: false,
    missions: [],
    briefs: [],
    approvals: [],
    memories: [],
  }
}

/** @returns a face that reads the state, and refuses the rest. */
function face(): MndtFace {
  const page = state()
  return new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'state') return async () => page
        if (key === 'members') return async () => []
        if (key === 'search')
          return async () => ({ hits: [], memoryUnavailable: false })
        return async () => {
          throw new Error('non utilise')
        }
      },
    },
  ) as MndtFace
}

describe('the tile in Réglages', () => {
  const settings = async (): Promise<HTMLElement> => {
    fireEvent.click(
      within(await screen.findByTestId('side-nav')).getByRole('button', {
        name: 'Réglages',
      }),
    )
    return screen.getByTestId('team-settings')
  }

  it('shows for any member where the core serves the connections, and opens the screen', async () => {
    const chat = createMockChat(
      { you, agents: [], channels: [], connections: ROWS },
      () => Date.parse(at),
    )
    render(<CollabPage api={face()} chat={chat} tc={chatFrench} team={{}} />)
    await settings()
    fireEvent.click(await screen.findByTestId('settings-connections'))
    expect(await screen.findByTestId('team-connections')).toBeTruthy()
    expect((await screen.findAllByTestId('connection-row')).length).toBe(4)
  })

  it('stays off where the route is not served, or does not answer a list', async () => {
    const without = createMockChat({ you, agents: [], channels: [] }, () =>
      Date.parse(at),
    )
    render(
      <CollabPage api={face()} chat={without} tc={chatFrench} team={{}} />,
    )
    await settings()
    expect(screen.queryByTestId('settings-connections')).toBeNull()
    cleanup()
    const refused = createMockChat(
      { you, agents: [], channels: [], connections: ROWS },
      () => Date.parse(at),
    )
    refused.connections = async () => {
      throw new ChatRefusal('no route', 404)
    }
    render(
      <CollabPage api={face()} chat={refused} tc={chatFrench} team={{}} />,
    )
    await settings()
    await new Promise((settle) => {
      setTimeout(settle, 20)
    })
    expect(screen.queryByTestId('settings-connections')).toBeNull()
  })
})
