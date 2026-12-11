// @vitest-environment jsdom
/**
 * C's review of integ/eleventh (11/12):
 * - a proposed role is never validated from a channel's thread (« Refuser » only, read in « À traiter »);
 * - a host message the screen cannot read (system, no event, no published mission) shows nothing;
 * - the plugin's channel face refuses a method the face behind lacks, and everything when not served.
 */
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ChatAgent,
  ChatChannel,
  ChatFace,
  ChatMessage,
} from '../src/client/chat.ts'
import { ChannelThread } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { chatFrench } from '../src/client/chatLocales.ts'
import { chatFace } from '../src/client/index.ts'
import { createMockChat } from '../src/client/mockChat.ts'
import { rolesOf } from '../src/client/roles.tsx'
import { WebCard, WebMessage } from '../src/client/TeamFeed.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-12-11T09:00:00.000Z'
const ELSEWHERE =
  'Ce rôle se relit et se valide depuis « À traiter », où son écart est montré.'

const roles =
  rolesOf({
    roles: [
      {
        id: 'rol_cso',
        name: 'CSO',
        reads: { scopes: ['company'], entities: ['deal'] },
        tone: 'Direct.',
        detail: 'Court.',
        cards: ['propose_memory'],
        proactive: null,
        agents: [],
        version: 2,
      },
    ],
  }) ?? []
const channel: ChatChannel = {
  id: 'chn_c',
  name: 'compta',
  title: 'Compta',
  kind: 'team',
  members: [you],
  agents: [],
  connectors: [],
  createdBy: you,
  createdAt: at,
}
/** A readable retire of the role in force: validatable where it is read whole. */
const roleCard = (over: Record<string, unknown> = {}): ThreadCard =>
  ({
    id: 'apr_r1',
    kind: 'propose_role',
    title: 'TITRE DU MODELE',
    requestedBy: you,
    requestedAt: at,
    state: 'pending',
    canDecide: true,
    channelId: channel.id,
    roleProposal: { action: 'retire', roleId: 'rol_cso', baseVersion: 2 },
    ...over,
  }) as unknown as ThreadCard
const buttons = (element: HTMLElement): string[] =>
  within(element)
    .queryAllByRole('button')
    .map(b => b.textContent ?? '')

describe("a proposed role in a channel's thread", () => {
  it('« À traiter » (no thread): « Valider » and « Refuser », the control', () => {
    render(
      <WebCard
        you={you}
        card={roleCard()}
        canDecide
        onDecide={vi.fn()}
        roles={roles}
        t={chatFrench}
      />,
    )
    const card = screen.getByTestId('chat-card')
    expect(buttons(card)).toEqual(['Valider', 'Refuser'])
    expect(within(card).queryByTestId('role-elsewhere')).toBeNull()
  })

  it('a card of the thread with no message: « Refuser » only, and where to validate it', async () => {
    const chat = createMockChat({ you, agents: [], channels: [channel] }, () =>
      Date.parse(at),
    )
    render(
      <ChannelThread
        chat={chat}
        channel={channel}
        agents={[]}
        cards={[roleCard()]}
        canDecide
        onDecide={vi.fn()}
        roles={roles}
        you={you}
        t={chatFrench}
        pollMs={10_000}
      />,
    )
    const card = await screen.findByTestId('chat-card')
    expect(buttons(card)).toEqual(['Refuser'])
    expect(within(card).getByTestId('role-elsewhere').textContent).toBe(
      ELSEWHERE,
    )
  })

  it('a card under its message in the thread: « Refuser » only, and where to validate it', async () => {
    const message = {
      id: 'msg_1',
      channelId: channel.id,
      author: { kind: 'human', email: you },
      text: '@assistant propose un rôle',
      mentions: [],
      createdAt: at,
      updatedAt: at,
    } as unknown as ChatMessage
    const chat = createMockChat(
      { you, agents: [], channels: [channel], messages: [message] },
      () => Date.parse(at),
    )
    render(
      <ChannelThread
        chat={chat}
        channel={channel}
        agents={[]}
        cards={[roleCard({ messageId: 'msg_1' })]}
        canDecide
        onDecide={vi.fn()}
        roles={roles}
        you={you}
        t={chatFrench}
        pollMs={10_000}
      />,
    )
    const card = await screen.findByTestId('chat-card')
    expect(card.closest('[data-testid="chat-message"]')).not.toBeNull()
    expect(buttons(card)).toEqual(['Refuser'])
    expect(within(card).getByTestId('role-elsewhere').textContent).toBe(
      ELSEWHERE,
    )
  })
})

describe('a host message the screen cannot read', () => {
  const draw = (over: Record<string, unknown>): void => {
    const m = {
      id: 'msg_s',
      channelId: channel.id,
      author: { kind: 'system' },
      text: 'TEXTE BRUT DU CŒUR',
      mentions: [],
      createdAt: at,
      updatedAt: at,
      ...over,
    } as unknown as ChatMessage
    render(
      <WebMessage
        message={m}
        header
        agents={new Map<string, ChatAgent>()}
        cards={[]}
        canDecide={false}
        onDecide={vi.fn()}
        t={chatFrench}
      />,
    )
  }

  it('system, without an event: nothing of its text', () => {
    draw({})
    expect(screen.getByTestId('chat-message').dataset.author).toBe('system')
    expect(document.body.textContent).not.toContain('TEXTE BRUT DU CŒUR')
  })

  it('system, with an unknown event: nothing of its text either', () => {
    draw({ systemEvent: { kind: 'renamed', to: 'x' } })
    expect(document.body.textContent).not.toContain('TEXTE BRUT DU CŒUR')
  })

  it("a person's message is still shown as written (the control)", () => {
    draw({ author: { kind: 'human', email: you } })
    expect(document.body.textContent).toContain('TEXTE BRUT DU CŒUR')
  })
})

describe("the plugin's channel face (index.ts chatFace)", () => {
  /** A face behind with the required methods only: none of the optional ones. */
  const bare = (): ChatFace =>
    ({
      channels: vi.fn(async () => []),
      createChannel: vi.fn(),
      messages: vi.fn(async () => ({ messages: [], cursor: at })),
      changes: vi.fn(async () => ({ messages: [], cursor: at })),
      post: vi.fn(),
      remove: vi.fn(),
      cards: vi.fn(async () => []),
      agents: vi.fn(async () => []),
      addAgents: vi.fn(),
    })

  it('a method the face behind lacks: a refusal, never a success', async () => {
    const face = chatFace(Promise.resolve('served'), bare())
    const absent: readonly [string, () => Promise<unknown> | undefined][] = [
      ['pauseChannel', () => face.pauseChannel?.('chn_x')],
      ['resumeChannel', () => face.resumeChannel?.('chn_x')],
      ['connections', () => face.connections?.()],
      ['connectKey', () => face.connectKey?.('qonto', 'k')],
      ['disconnect', () => face.disconnect?.('qonto')],
      ['teamConnections', () => face.teamConnections?.()],
      ['openDirect', () => face.openDirect?.([you])],
      ['directLimits', () => face.directLimits?.()],
      ['leaveChannel', () => face.leaveChannel?.('chn_x')],
      ['roles', () => face.roles?.()],
      ['roleTemplates', () => face.roleTemplates?.()],
      ['proposeRoleTemplate', () => face.proposeRoleTemplate?.('tpl_x')],
    ]
    for (const [name, call] of absent) {
      await expect(call(), name).rejects.toThrow(`${name} is not served here`)
    }
  })

  it('a method the face behind has: forwarded once, with its arguments', async () => {
    const pause = vi.fn(async () => undefined)
    const behind = { ...bare(), pauseChannel: pause } as ChatFace
    await chatFace(Promise.resolve('served'), behind).pauseChannel?.(
      'chn_agents',
    )
    expect(pause).toHaveBeenCalledTimes(1)
    expect(pause).toHaveBeenCalledWith('chn_agents')
  })

  it('the product API not served: every call refuses, the face behind never called', async () => {
    const roles = vi.fn(async () => ({ roles: [] }))
    const channels = vi.fn(async () => [])
    const behind = { ...bare(), roles, channels } as ChatFace
    const face = chatFace(Promise.resolve('absent'), behind)
    await expect(face.roles?.()).rejects.toThrow(
      'the product API is not served on this workstation',
    )
    await expect(face.channels()).rejects.toThrow(
      'the product API is not served on this workstation',
    )
    await waitFor(() => {
      expect(roles).not.toHaveBeenCalled()
    })
    expect(channels).not.toHaveBeenCalled()
  })
})
