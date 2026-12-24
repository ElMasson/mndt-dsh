// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatRefusal } from '../src/client/chat.ts'
import { chatFrench } from '../src/client/chatLocales.ts'
import { DomainsScreen, catalogueOf, memberDomainsOf } from '../src/client/domains.tsx'
import type { DomainsFace } from '../src/client/domains.tsx'
import { MemoryScreen } from '../src/client/memory.tsx'

afterEach(cleanup)

const at = '2026-11-30T08:00:00.000Z'
const faceOf = (over: Partial<DomainsFace> = {}): DomainsFace => ({
  domains: async () => ({
    domains: [{ id: 'finance', label: 'Finance', members: ['sophie@datanalysis.re'] }, { id: 'rh', members: [] }],
    suggestions: [{ id: 'direction', label: 'Direction' }, { id: 'finance', label: 'Finance' }, { id: 'Pas Bon' }, 'legacy'],
  }),
  memberDomains: async () => [
    { subject: 'sophie@datanalysis.re', role: 'operator', domains: ['finance'], domainsVersion: 3 },
    { subject: 'paul@datanalysis.re', role: 'viewer', domains: [] },
  ],
  addDomain: vi.fn(async () => undefined),
  domainImpact: vi.fn(async () => ({ notes: 12 })),
  removeDomain: vi.fn(async () => undefined),
  setMemberDomains: vi.fn(async () => undefined),
  ...over,
})
const draw = async (face: DomainsFace): Promise<void> => {
  cleanup()
  render(<DomainsScreen face={face} names={{ 'sophie@datanalysis.re': 'Sophie' }} t={chatFrench} />)
  await screen.findAllByTestId('domain-row')
}
const click = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })) }
const pill = (who: string, id: string): HTMLButtonElement =>
  within(screen.getByRole('group', { name: who })).getByRole('button', { name: id })

describe('the space\'s domains', () => {
  it('a member\'s domain changes in one click, with the version read', async () => {
    const face = faceOf()
    await draw(face)
    expect(pill('Sophie', 'Finance').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(pill('Sophie', 'rh'))
    await waitFor(() => {
      expect(face.setMemberDomains).toHaveBeenCalledWith('sophie@datanalysis.re', { domains: ['finance', 'rh'], version: 3 })
    })
  })

  it('a row with no version, or domains it cannot read whole, is not changed', async () => {
    await draw(faceOf())
    expect(within(screen.getAllByTestId('domain-member')[1] as HTMLElement).getByRole('button', { name: 'rh' })).toHaveProperty('disabled', true)
    expect(memberDomainsOf([{ subject: 'a@x', role: 'king', domains: ['ok', 'Pas Bon'], domainsVersion: 1 }, null, { subject: ' ' }]))
      .toEqual([{ subject: 'a@x', role: undefined, domains: [], version: undefined }])
  })

  it('a change made meanwhile is said, and the page read again; never the served text', async () => {
    const face = faceOf({ setMemberDomains: async () => { throw new ChatRefusal('sk-live', 409, 'domains-changed') } })
    const reads = vi.spyOn(face, 'memberDomains')
    await draw(face)
    fireEvent.click(pill('Sophie', 'rh'))
    expect((await screen.findByTestId('domains-error')).textContent).toBe('Ces domaines ont changé entre-temps : les voici à jour.')
    expect(reads.mock.calls.length).toBe(2)
  })

  it('removing says its effect first; unknown, nothing is removed', async () => {
    const face = faceOf()
    await draw(face)
    click('Retirer finance')
    expect((await screen.findByTestId('domain-confirm')).textContent).toContain('12 notes ne seront plus lisibles que par l\'owner.')
    expect(face.removeDomain).not.toHaveBeenCalled()
    click('Retirer finance : confirmer')
    await waitFor(() => { expect(face.removeDomain).toHaveBeenCalledWith('finance') })
    for (const odd of [{}, { notes: -1 }, { notes: 'x' }, undefined]) {
      const blind = faceOf({ domainImpact: async () => odd })
      await draw(blind)
      click('Retirer rh')
      expect((await screen.findByTestId('domains-error')).textContent).toBe('Le changement n\'a pas été fait : réessaie dans un moment.')
      expect(screen.queryByTestId('domain-confirm')).toBeNull()
    }
  })

  it('a suggestion in one click, those taken or unreadable left out; a bad name is not sent', async () => {
    const face = faceOf()
    await draw(face)
    expect(within(screen.getByRole('group', { name: 'Suggestions' })).getAllByRole('button').map(b => b.textContent)).toEqual(['+ Direction'])
    click('+ Direction')
    await waitFor(() => { expect(face.addDomain).toHaveBeenCalledWith('direction') })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Pas Bon' } })
    click('Ajouter')
    expect((await screen.findByTestId('domains-error')).textContent).toContain('Lettres minuscules')
    expect(face.addDomain).toHaveBeenCalledTimes(1)
  })

  it('unreadable is said, not shown as empty', async () => {
    for (const domains of [async () => ({}), async () => { throw new Error('10.0.0.4') }]) {
      cleanup()
      render(<DomainsScreen face={faceOf({ domains })} t={chatFrench} />)
      expect((await screen.findByRole('alert')).textContent).toBe('Les domaines ne répondent pas pour l\'instant : réessaie dans un moment.')
      expect(screen.queryByText('Aucun domaine pour l\'instant.')).toBeNull()
    }
    expect(catalogueOf(null)).toBeUndefined()
    // Served as A1 serves it: the label shown, members counted from their subjects, unreadable members not said.
    expect(catalogueOf({ domains: [{ id: 'finance', label: ' Finance ', members: ['a', 'b'] }, { id: 'rh', members: [1] }], suggestions: [] }))
      .toEqual({ domains: [{ id: 'finance', label: 'Finance', members: 2 }, { id: 'rh', label: undefined, members: undefined }], suggestions: [] })
  })
})

describe('erasing a note for good', () => {
  const note = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id, scope: { kind: 'person', id: 'a@x' }, kind: 'fact', text: `note ${id}`, createdBy: 'a@x', createdAt: at, ...over,
  })
  const drawNotes = async (eraseMemory: (id: string) => Promise<void>, rows: Record<string, unknown>[], days?: unknown): Promise<void> => {
    cleanup()
    const memory = async (): Promise<unknown> => ({ notes: rows, eraseRetentionDays: days })
    render((
      <MemoryScreen face={{ memory, eraseMemory }} channels={[]} agents={[]} title="Mémoire" fallback={undefined} t={chatFrench} />
    ))
    await screen.findAllByTestId('memory-note')
  }
  it('three clicks, the delay served, then gone with no undo', async () => {
    const rows = [note('n1', { canErase: true }), note('n2')]
    const erase = vi.fn(async (id: string) => { rows.splice(rows.findIndex(r => r.id === id), 1) })
    await drawNotes(erase, rows, 35)
    expect(screen.getAllByRole('button', { name: 'Plus sur cette note' })).toHaveLength(1)
    // Never in clear (Stéphane's rule): erasing is behind the « … » only.
    expect(screen.queryByRole('button', { name: /Effacer/u })).toBeNull()
    click('Plus sur cette note')
    click('Effacer définitivement')
    expect(erase).not.toHaveBeenCalled()
    expect(screen.getByTestId('memory-erase-confirm').textContent).toContain('au plus tard dans 35 jours')
    click('Effacer définitivement')
    expect((await screen.findByTestId('memory-erased')).textContent).toBe('Note effacée.')
    expect(erase).toHaveBeenCalledWith('n1')
    expect(screen.queryByText('note n1')).toBeNull()
    expect(screen.queryByRole('button', { name: /Annuler/u })).toBeNull()
  })
  it('no delay served: the next rotation; refused: said, the note stays', async () => {
    for (const days of [undefined, 0, '35', 1.5]) {
      await drawNotes(async () => { throw new ChatRefusal('sk-live', 403) }, [note('n1', { canErase: true })], days)
      click('Plus sur cette note')
      click('Effacer définitivement')
      expect(screen.getByTestId('memory-erase-confirm').textContent).toContain('à leur prochaine rotation')
    }
    click('Effacer définitivement')
    expect((await screen.findByRole('alert')).textContent).toBe('La note n\'a pas été effacée : réessaie dans un moment.')
    expect(screen.getByText('note n1')).toBeTruthy()
  })
  it('offered only when the host says so in so many words', async () => {
    for (const canErase of [undefined, false, 'true', 1]) {
      await drawNotes(async () => undefined, [note('n1', { canErase })], 35)
      expect(screen.queryByRole('button', { name: 'Plus sur cette note' })).toBeNull()
    }
  })
})
