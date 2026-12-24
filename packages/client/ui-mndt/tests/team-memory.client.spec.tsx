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
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['# Compta', 'Un lieu que tu ne lis pas'])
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
    const memory = vi.fn(async (_query: { readonly scope?: string; readonly q?: string }) => ({ notes: [] }))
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
    expect((await screen.findByRole('alert')).textContent).toBe('La mémoire ne répond pas pour l\'instant : réessaie dans un moment.')
    expect(screen.queryByText('Rien de retenu ici pour l\'instant.')).toBeNull()
    cleanup()
    draw({ memory: async () => ({ rows: [] }) })
    expect(await screen.findByRole('alert')).toBeTruthy()
    cleanup()
    draw({ memory: async () => ({ memories: [] }) })
    expect(await screen.findByTestId('old-memory')).toBeTruthy()
    cleanup()
    draw({ memory: async () => { throw new ChatRefusal('la mémoire démarre', 503, 'memory-unavailable') } })
    expect((await screen.findByRole('alert')).textContent).toBe('La mémoire ne répond pas pour l\'instant : réessaie dans un moment.')
    cleanup()
    draw({ memory: async () => { throw new ChatRefusal('no route', 404) } })
    expect(await screen.findByTestId('old-memory')).toBeTruthy()
    cleanup()
    draw({})
    expect(within(document.body).getByTestId('old-memory')).toBeTruthy()
  })
})

describe('« Partager avec un canal » (recipe step 4, 22/12)', () => {
  const sophie = 'sophie@datanalysis.re'
  const lane: ChatChannel = { ...channel, id: 'chn_lane', name: 'lane', title: '', kind: 'solo' }
  const direct: ChatChannel = { ...channel, id: 'chn_dm', name: 'dm', title: '', kind: 'direct', members: [you, sophie] }
  const elsewhere: ChatChannel = { ...channel, id: 'chn_x', name: 'rh', title: 'RH', members: [sophie] }
  const team: ChatChannel = { ...channel, members: [you, sophie] }
  const show = (memory: readonly Record<string, unknown>[], over: Partial<ChatFace> = {}): ChatFace => {
    const made = createMockChat({ you, agents: [agent], channels: [team, lane, direct, elsewhere], memory }, () => Date.parse(at))
    const chat = { ...made, ...over }
    render((
      <MemoryScreen
        face={chat} channels={[team, lane, direct, elsewhere]} you={you} agents={[agent]}
        names={{ [you]: 'Stéphane', [sophie]: 'Sophie' }} title="Mémoire" fallback={<p />} t={chatFrench}
      />
    ))
    return chat
  }
  const shareOpen = async (): Promise<HTMLElement> => screen.findByRole('button', { name: 'Partager avec un canal' })

  it('« Partager avec un canal » in clear under the note, a text button; no « … » when there is nothing rare to offer', async () => {
    show([note('n1', 'person', you, 'Je préfère le matin')])
    const share = await shareOpen()
    expect(share.className).toBe('mw-text-button mw-note-share')
    const card = share.closest('[data-testid="memory-note"]')
    expect(card).toBeTruthy()
    // Under the text and its meta, never above nor beside the card.
    const text = card?.querySelector('.mw-memory-text')
    expect(text !== null && text !== undefined && (text.compareDocumentPosition(share) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    // A member's own note: sharing is all there is, no « … ».
    expect(screen.queryByRole('button', { name: 'Plus sur cette note' })).toBeNull()
    const { TEAM_CSS } = await import('../src/client/teamStyles.ts')
    // Read at a reading width, as « À traiter »; the « … » in the flow, never thrown to the card's corner.
    expect(TEAM_CSS).toMatch(/\.mw-memory-screen > \* \{ max-width: 768px; \}/u)
    const more = /\.mw-note-more \{([^}]*)\}/u.exec(TEAM_CSS)?.[1] ?? ''
    expect(more).not.toContain('position: absolute')
    expect(more).toContain('border: 1px solid var(--mw-slate)')
    expect(TEAM_CSS).not.toMatch(/mw-note-more[^{]*\{[^}]*opacity: 0/u)
    expect(TEAM_CSS).not.toMatch(/:hover\s+\.mw-note-(more|share|actions)/u)
    expect(/\.mw-ctx-actions \{[^}]*gap:/u.test(TEAM_CSS)).toBe(true)
  })

  it('an owner\'s own note: « Partager » in clear, the « … » right after it holding « Effacer » alone, never in clear', async () => {
    show([note('n1', 'person', you, 'Je préfère le matin', { canErase: true })], { eraseMemory: async () => undefined })
    const share = await shareOpen()
    const row = screen.getByTestId('memory-actions')
    expect([...row.querySelectorAll('button')].map(b => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['Partager avec un canal', 'Plus sur cette note'])
    expect(share.parentElement).toBe(row)
    expect(screen.queryByRole('button', { name: /Effacer/u })).toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'Plus sur cette note' }))
    const panel = screen.getByRole('button', { name: 'Effacer définitivement' }).parentElement
    expect([...(panel?.querySelectorAll('button') ?? [])].map(b => b.textContent)).toEqual(['Effacer définitivement', 'Annuler'])
    // One panel at a time: opening the share closes the « … ».
    fireEvent.click(share)
    expect(screen.queryByRole('button', { name: 'Effacer définitivement' })).toBeNull()
    expect(screen.getByTestId('memory-share')).toBeTruthy()
  })

  it('the share panel: « Partager » filled, « Annuler » outlined, one width; the button toggles it', async () => {
    show([note('n1', 'person', you, 'Je préfère le matin')])
    const share = await shareOpen()
    expect(share.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(share)
    expect(share.getAttribute('aria-expanded')).toBe('true')
    const box = screen.getByTestId('memory-share')
    expect(box.className).toBe('mw-note-panel')
    expect(within(box).getByRole('button', { name: 'Partager' }).className).toBe('mw-primary')
    expect(within(box).getByRole('button', { name: 'Annuler' }).className).toBe('mw-secondary')
    const { TEAM_CSS } = await import('../src/client/teamStyles.ts')
    expect(/\.mw-note-panel \{ width: 360px;/u.test(TEAM_CSS)).toBe(true)
    expect(/\.mw-note-panel \.mw-ctx-small \{ overflow-wrap: anywhere;/u.test(TEAM_CSS)).toBe(true)
    fireEvent.click(share)
    expect(screen.queryByTestId('memory-share')).toBeNull()
  })

  it('my personal note: shared with a channel or a direct I am in, never my lane nor a channel I am not in; who reads it said first', async () => {
    const chat = show([note('n1', 'person', you, 'Je préfère le matin')])
    const share = vi.spyOn(chat, 'shareNote' as never)
    fireEvent.click(await shareOpen())
    const box = screen.getByTestId('memory-share')
    const options = within(box).getAllByRole('option').map(o => o.textContent)
    expect(options).toEqual(['Choisis un canal', '# Compta', 'Sophie'])
    expect(within(box).getByRole('button', { name: 'Partager' })).toHaveProperty('disabled', true)
    fireEvent.change(within(box).getByRole('combobox'), { target: { value: 'chn_1' } })
    expect(screen.getByTestId('memory-share-readers').textContent).toBe('Tout le monde dans # Compta lira cette note : Stéphane, Sophie.')
    fireEvent.click(within(box).getByRole('button', { name: 'Partager' }))
    await waitFor(() => { expect(share).toHaveBeenCalledWith('n1', 'chn_1') })
    expect((await screen.findByTestId('memory-shared')).textContent).toBe('Note partagée avec # Compta.')
    await waitFor(() => { expect(texts()).toEqual([]) })
    tab('Mes canaux')
    await waitFor(() => { expect(texts()).toContain('Je préfère le matin') })
  })

  it('a note that is not mine, or not personal: no « Partager »; nothing to offer, no « … »', async () => {
    show([note('n1', 'person', you, 'La sienne', { createdBy: sophie })])
    await waitFor(() => { expect(texts()).toEqual(['La sienne']) })
    expect(screen.queryByRole('button', { name: 'Plus sur cette note' })).toBeNull()
    cleanup()
    show([note('n2', 'group', 'chn_1', 'Du canal')])
    tab('Mes canaux')
    await waitFor(() => { expect(texts()).toEqual(['Du canal']) })
    expect(screen.queryByRole('button', { name: 'Plus sur cette note' })).toBeNull()
  })

  it('to a direct: its people named, never « dans » a person', async () => {
    show([note('n1', 'person', you, 'Je préfère le matin')])
    fireEvent.click(await shareOpen())
    fireEvent.change(within(screen.getByTestId('memory-share')).getByRole('combobox'), { target: { value: 'chn_dm' } })
    expect(screen.getByTestId('memory-share-readers').textContent).toBe('Cette note sera lue par Stéphane, Sophie.')
  })

  it('« Partager » clicked twice: one call', async () => {
    let release: () => void = () => undefined
    const shareNote = vi.fn(async () => new Promise<void>((resolve) => { release = resolve }))
    show([note('n1', 'person', you, 'Je préfère le matin')], { shareNote })
    fireEvent.click(await shareOpen())
    const box = screen.getByTestId('memory-share')
    fireEvent.change(within(box).getByRole('combobox'), { target: { value: 'chn_1' } })
    const button = within(box).getByRole('button', { name: 'Partager' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(shareNote).toHaveBeenCalledTimes(1)
    release()
    expect(await screen.findByTestId('memory-shared')).toBeTruthy()
    expect(shareNote).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['not-personal', 403, 'Seule une note personnelle se partage ainsi.'],
    ['not-author', 403, 'Seul l\'auteur d\'une note la partage.'],
    ['unknown-channel', 404, 'Ce canal n\'existe plus.'],
    ['not-a-member', 403, 'Tu n\'es pas membre de ce canal.'],
    ['not-found', 404, 'Cette note n\'existe plus.'],
    ['invalid', 400, 'L\'espace a refusé cette action.'],
  ])('refused %s: its fixed sentence, never the core\'s', async (code, status, words) => {
    show([note('n1', 'person', you, 'Je préfère le matin')], {
      shareNote: async () => { throw new ChatRefusal(`raw ${code} /srv/memory.db`, status, code) },
    })
    fireEvent.click(await shareOpen())
    fireEvent.change(within(screen.getByTestId('memory-share')).getByRole('combobox'), { target: { value: 'chn_1' } })
    fireEvent.click(within(screen.getByTestId('memory-share')).getByRole('button', { name: 'Partager' }))
    expect((await screen.findByRole('alert')).textContent).toBe(words)
    expect(document.body.textContent).not.toContain('/srv/')
  })
})
