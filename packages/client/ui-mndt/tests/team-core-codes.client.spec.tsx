// @vitest-environment jsdom
/**
 * β, the core's codes of the twelfth said in their own fixed words (C on the integration, 22/12), and
 * the « N cartes attendent » banner on the « À traiter » counter's rule (ticket 5).
 */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import type { ChatMessage } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { reasonOf } from '../src/client/ChannelView.tsx'
import type { ThreadCard } from '../src/client/ChannelView.tsx'
import { refusalOf } from '../src/client/connections.tsx'
import { directRefusal } from '../src/client/directs.tsx'
import { memoryRefusedWords } from '../src/client/memory.tsx'
import { WebMessage } from '../src/client/TeamFeed.tsx'
import { decisionRefusal } from '../src/client/CollabPage.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-12-22T08:00:00.000Z'
const raw = (code: string, status: number): ChatRefusal => new ChatRefusal(`raw ${code} /srv/x`, status, code)

describe('the core\'s codes, each its sentence', () => {
  it('a connection the vault or the list cannot read now: momentary, never « Déconnexion refusée. »', () => {
    expect(refusalOf(raw('vault-unavailable', 503), 'Qonto', chatFrench, 'disconnect'))
      .toBe('Tes connexions personnelles sont momentanément indisponibles. Réessaie dans un instant.')
    expect(refusalOf(raw('connections-unreadable', 503), 'Qonto', chatFrench, 'disconnect'))
      .toBe('Tes connexions ne peuvent pas être lues pour l\'instant. Réessaie dans un instant.')
    expect(refusalOf(raw('connections-unreadable', 503), 'Qonto', chatFrench, 'connect')).not.toContain('refusée')
    expect(refusalOf(new ChatRefusal('x', 403, 'not-allowed'), 'Qonto', chatFrench, 'disconnect')).toBe('Déconnexion refusée.')
  })

  it('not-in-direct: what a direct does not hold, said', () => {
    expect(reasonOf(raw('not-in-direct', 400), chatFrench))
      .toBe('Cela ne se fait pas dans un message direct : fais-le dans un canal ou ta lane.')
  })

  it('invalid-members on a direct: its own sentence', () => {
    expect(directRefusal(raw('invalid-members', 400), chatFrench)).toBe('Une des adresses n\'est pas valide.')
  })

  it('a scheduled task\'s card whose agent left the channel (service.ts:1240): the fixed sentence, never the English', () => {
    expect(decisionRefusal('its agent is not an agent of its channel now', chatFrench)).toBe('L\'espace a refusé cette action.')
  })

  it('a card\'s refusedBecause not-personal: its own sentence, never the generic one', () => {
    const words = memoryRefusedWords({ canApprove: false, refusedBecause: 'not-personal' }, undefined, chatFrench)
    expect(words).toBe('Seule une note personnelle se déplace : celle d\'un canal, d\'un agent ou de l\'entreprise reste où elle est.')
  })
})

describe('« N cartes attendent » under a message: the reader\'s to decide, as « À traiter » counts', () => {
  const message = {
    id: 'msg_1', channelId: 'chn_1', author: { kind: 'agent', agentId: 'agt_1' }, text: 'Voici.', createdAt: at,
  } as unknown as ChatMessage
  const card = (id: string, over: Record<string, unknown>): ThreadCard => ({
    id, kind: 'propose_context', title: 't', requestedBy: you, requestedAt: at, state: 'pending', ...over,
  }) as unknown as ThreadCard
  const draw = (cards: readonly ThreadCard[], canDecide: boolean): void => {
    cleanup()
    render(
      <WebMessage
        message={message} header agents={new Map()} cards={cards} canDecide={canDecide} onDecide={vi.fn()} onPending={vi.fn()} you={you}
        t={chatFrench}
      />,
    )
  }

  it('a card served canDecide false is not counted; decided ones neither', () => {
    draw([card('a', { canDecide: true }), card('b', { canDecide: false }), card('c', { state: 'approved' })], false)
    expect(screen.getByRole('button', { name: '1 carte attend dans À traiter' })).toBeTruthy()
  })

  it('nothing the reader has to decide: no banner', () => {
    draw([card('b', { canDecide: false })], true)
    expect(screen.queryByRole('button', { name: /attend/u })).toBeNull()
  })

  it('without canDecide served, whoever administers decides (the counter\'s fallback)', () => {
    draw([card('a', {}), card('b', {})], true)
    expect(screen.getByRole('button', { name: /^2 cartes attendent/u })).toBeTruthy()
    draw([card('a', {})], false)
    expect(screen.queryByRole('button', { name: /attend/u })).toBeNull()
  })
})
