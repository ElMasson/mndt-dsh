// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import type { ChatAgent, ChatChannel, ChatFace } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { MemoryScreen, audienceOf, noteOf } from '../src/client/memory.tsx'
import { createMockChat } from '../src/client/mockChat.ts'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-11-30T08:00:00.000Z'
const channel: ChatChannel = {
  id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: [], connectors: [], createdBy: you, createdAt: at,
}
const agent: ChatAgent = {
  id: 'agt_1', handle: 'analyste', name: 'Analyste', provider: 'p', model: 'm', connectors: [], eurPerMonth: 5, createdBy: you, createdAt: at,
}
const note = (id: string, kind: string, scopeId: string, text: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, scope: { kind, id: scopeId }, kind: 'fact', text, createdBy: you, createdAt: at, ...over,
})
const NOTES = [
  note('n1', 'person', you, 'Je préfère le matin'),
  note('n2', 'group', 'chn_1', 'Clôture le 30', { kind: 'decision', source: { kind: 'message', ref: 'msg_1', at, readable: true } }),
  note('n3', 'group', 'chn_gone', 'Ailleurs'),
  note('n4', 'company', 'space', 'Orange paie à 60 jours', { audience: { minRole: 'operator', domains: ['finance'] }, supersedes: 'n0' }),
  note('n5', 'agent', 'agt_1', '<img src=x onerror=alert(1)> **gras**'),
]
const draw = (face: Pick<ChatFace, 'memory'>): void => {
  render((
    <MemoryScreen
      face={face} channels={[channel]} agents={[agent]} names={{ [you]: 'Stéphane' }} title="Mémoire"
      fallback={<p data-testid="old-memory" />} t={chatFrench}
    />
  ))
}
const face = (): ChatFace => createMockChat({ you, agents: [agent], channels: [channel], memory: NOTES }, () => Date.parse(at))
const tab = (name: string): void => { fireEvent.click(screen.getByRole('tab', { name })) }
const texts = (): readonly (string | null | undefined)[] => screen.queryAllByTestId('memory-note').map(n => n.querySelector('.mw-memory-text')?.textContent)

describe('the memory, by scope', () => {
  it('four tabs; mine first; a channel\'s grouped under it, one not read said so without its name', async () => {
    draw(face())
    await waitFor(() => { expect(texts()).toEqual(['Je préfère le matin']) })
    expect(screen.getAllByRole('tab').map(n => n.textContent?.trim())).toEqual(['Moi', 'Mes canaux', 'Entreprise', 'Agents'])
    tab('Mes canaux')
    await waitFor(() => { expect(texts()).toEqual(['Clôture le 30', 'Ailleurs']) })
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['# Compta', 'Un lieu que vous ne lisez pas'])
    expect(screen.getByTestId('memory-source').textContent).toContain('d\'après un message')
  })

  it('a company\'s note says who reads it, its domains included; an unreadable audience is said, never « everyone »', async () => {
    draw(face())
    tab('Entreprise')
    expect((await screen.findByTestId('memory-audience')).textContent).toBe('lisible par : operator et plus · finance')
    cleanup()
    const odd = note('n9', 'company', 'space', 'x', { audience: { minRole: 'king', domains: [] } })
    draw({ memory: async () => ({ notes: [odd] }) })
    tab('Entreprise')
    expect((await screen.findByTestId('memory-audience')).textContent).toBe('audience non précisée')
  })

  it('a note is plain text: neither HTML nor Markdown', async () => {
    draw(face())
    tab('Agents')
    const card = await screen.findByTestId('memory-note')
    expect(card.querySelector('img, strong')).toBeNull()
    expect(card.textContent).toContain('**gras**')
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('@analyste')
  })

  it('the core searches: the words go to it, on the tab shown', async () => {
    const memory = vi.fn(async (_query: { readonly scope: string; readonly q?: string }) => ({ notes: [] }))
    draw({ memory })
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: '  orange ' } })
    await waitFor(() => { expect(memory).toHaveBeenLastCalledWith({ scope: 'person', q: 'orange' }) })
    expect(await screen.findByText('Rien ne correspond ici.')).toBeTruthy()
  })
})

describe('what is served is not trusted blindly', () => {
  it('a note of another scope than asked for is never shown; nor one it cannot read', async () => {
    draw({ memory: async () => ({ notes: [...NOTES, null, { id: 'x' }, note('n7', 'everyone', 'x', 'y')] }) })
    await waitFor(() => { expect(texts()).toEqual(['Je préfère le matin']) })
    expect(noteOf(note('n', 'person', you, '  '))).toBeUndefined()
    expect(noteOf({ ...note('n', 'person', you, 'x'), createdAt: 'hier' })).toBeUndefined()
    // The core's bound: a longer text served is cut, never laid out whole.
    expect(noteOf(note('n', 'person', you, 'y'.repeat(5000)))?.text.length).toBe(4000)
    for (const bad of [undefined, {}, { minRole: 'admin' }, { minRole: 'admin', domains: ['Finance !'] }, { minRole: 'constructor', domains: [] }]) {
      expect(audienceOf(bad)).toBeUndefined()
    }
  })

  it('a late answer never replaces the tab shown now', async () => {
    const waiting: (() => void)[] = []
    draw({ memory: async ({ scope }) => {
      if (scope === 'person') await new Promise<void>((resolve) => { waiting.push(resolve) })
      return { notes: NOTES }
    } })
    tab('Entreprise')
    await waitFor(() => { expect(texts()).toEqual(['Orange paie à 60 jours']) })
    waiting.forEach((go) => { go() })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(texts()).toEqual(['Orange paie à 60 jours'])
  })

  it('a failure reads a fixed sentence, not « nothing »; no route, the former view', async () => {
    draw({ memory: async () => { throw new ChatRefusal('pg 10.0.0.4 sk-live', 503, 'memory-unavailable') } })
    expect((await screen.findByRole('alert')).textContent).toBe('La mémoire ne répond pas pour l\'instant : réessayez dans un moment.')
    expect(screen.queryByText('Rien de retenu ici pour l\'instant.')).toBeNull()
    cleanup()
    draw({ memory: async () => ({ rows: [] }) })
    expect(await screen.findByRole('alert')).toBeTruthy()
    cleanup()
    draw({ memory: async () => ({ memories: [] }) })
    expect(await screen.findByTestId('old-memory')).toBeTruthy()
    cleanup()
    draw({ memory: async () => { throw new ChatRefusal('la mémoire démarre', 503, 'memory-unavailable') } })
    expect((await screen.findByRole('alert')).textContent).toBe('La mémoire ne répond pas pour l\'instant : réessayez dans un moment.')
    cleanup()
    draw({ memory: async () => { throw new ChatRefusal('no route', 404) } })
    expect(await screen.findByTestId('old-memory')).toBeTruthy()
    cleanup()
    draw({})
    expect(within(document.body).getByTestId('old-memory')).toBeTruthy()
  })
})
