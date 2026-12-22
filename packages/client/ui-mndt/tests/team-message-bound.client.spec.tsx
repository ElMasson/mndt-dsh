// @vitest-environment jsdom
/**
 * β, the bound of a message and the vault, on the screen:
 * - a text over the core's bound (MAX_MASKED_LENGTH, 64 Ki UTF-16 code units, its `length`) is refused before it is sent,
 *   in « Message trop long. », the composer keeping it to shorten, in a lane and in a channel;
 * - every 413 the core answers, coded or not, reads « Message trop long. »;
 * - `vault-unavailable` on a send reads the fixed sentence, never the core's.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import type { ChatChannel } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { ChannelThread, MAX_MESSAGE_LENGTH } from '../src/client/ChannelView.tsx'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-12-11T09:00:00.000Z'
const channelOf = (kind: 'solo' | 'team'): ChatChannel => ({
  id: kind === 'solo' ? 'chn_l' : 'chn_c',
  name: kind === 'solo' ? 'lane' : 'compta',
  title: kind === 'solo' ? '' : 'Compta',
  kind,
  members: [you],
  agents: [],
  connectors: [],
  createdBy: you,
  createdAt: at,
})

/** @returns the composer, its send spied (rejecting with `refusal` when given). */
async function composer(kind: 'solo' | 'team', refusal?: ChatRefusal): Promise<{ box: HTMLTextAreaElement; post: ReturnType<typeof vi.fn> }> {
  const channel = channelOf(kind)
  const chat = createMockChat({ you, agents: [], channels: [channel] }, () => Date.parse(at))
  const post = vi.spyOn(chat, 'post')
  if (refusal !== undefined) post.mockRejectedValue(refusal)
  render(
    <ChannelThread
      chat={chat} channel={channel} agents={[]} cards={[]} canDecide={false} onDecide={vi.fn()} t={chatFrench} pollMs={10_000}
    />,
  )
  const box = await screen.findByRole('textbox') as HTMLTextAreaElement
  return { box, post: post as unknown as ReturnType<typeof vi.fn> }
}

const send = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Publier' })) }

describe('a message over the core\'s bound', { timeout: 20_000 }, () => {
  it.each(['solo', 'team'] as const)('in a %s: refused before it is sent, the text kept', async (kind) => {
    const { box, post } = await composer(kind)
    const long = 'x'.repeat(MAX_MESSAGE_LENGTH + 1)
    fireEvent.change(box, { target: { value: long } })
    send()
    const said = await screen.findByRole('alert')
    expect(said.textContent).toBe('Message trop long.')
    expect(post).not.toHaveBeenCalled()
    expect(box.value).toBe(long)
  })

  it('at the bound exactly: sent', async () => {
    const { box, post } = await composer('team')
    fireEvent.change(box, { target: { value: 'x'.repeat(MAX_MESSAGE_LENGTH) } })
    send()
    await vi.waitFor(() => { expect(post).toHaveBeenCalledTimes(1) })
  })

  it('the bound is the core\'s: 64 Ki UTF-16 code units', () => {
    expect(MAX_MESSAGE_LENGTH).toBe(64 * 1024)
  })

  // An emoji is two UTF-16 units: counted as the core counts it (`text.length`), never as one character.
  it('emojis just under the bound: sent', async () => {
    const { box, post } = await composer('team')
    const under = '😀'.repeat(MAX_MESSAGE_LENGTH / 2)
    expect(under.length).toBe(MAX_MESSAGE_LENGTH)
    fireEvent.change(box, { target: { value: under } })
    send()
    await vi.waitFor(() => { expect(post).toHaveBeenCalledTimes(1) })
  })

  it('emojis just over the bound (fewer characters than the bound, more units): refused', async () => {
    const { box, post } = await composer('team')
    const over = `${'😀'.repeat(MAX_MESSAGE_LENGTH / 2)}x`
    expect(Array.from(over).length).toBeLessThan(MAX_MESSAGE_LENGTH)
    fireEvent.change(box, { target: { value: over } })
    send()
    expect((await screen.findByRole('alert')).textContent).toBe('Message trop long.')
    expect(post).not.toHaveBeenCalled()
  })
})

describe('what the core answers a send', { timeout: 20_000 }, () => {
  it.each([
    ['a coded 413', new ChatRefusal('message trop long', 413, 'message-too-long')],
    ['a 413 without a code (a proxy)', new ChatRefusal('Request Entity Too Large', 413)],
  ])('%s: « Message trop long. », the text kept', async (_, refusal) => {
    const { box, post } = await composer('solo', refusal)
    fireEvent.change(box, { target: { value: 'court' } })
    send()
    const said = await screen.findByRole('alert')
    expect(post).toHaveBeenCalledTimes(1)
    expect(said.textContent).toBe('Message trop long.')
    expect(box.value).toBe('court')
  })

  it.each(['solo', 'team'] as const)('vault-unavailable in a %s: the fixed sentence, never the core\'s', async (kind) => {
    const { box } = await composer(kind, new ChatRefusal(`keys closed for ${you}`, 503, 'vault-unavailable'))
    fireEvent.change(box, { target: { value: 'bonjour' } })
    send()
    const said = await screen.findByRole('alert')
    expect(said.textContent).toBe('Tes connexions personnelles sont momentanément indisponibles. Réessaie dans un instant.')
    expect(said.textContent).not.toContain('keys closed')
    expect(box.value).toBe('bonjour')
  })
})
