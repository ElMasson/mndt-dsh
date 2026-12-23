// @vitest-environment jsdom
/**
 * « Mon ordinateur » becomes « Ordinateur des agents » everywhere (coordination, 23/12): a computer on
 * the mndt server, used by the agents, never the member's PC. « Mes PC » is the member's own.
 */
import { describe, expect, it } from 'vitest'
import { chatEn, chatFr } from '../src/client/chatLocales.ts'
import { en, fr } from '../src/client/locales.ts'

const copies = (table: Record<string, string>): string[] => Object.values(table)

describe('« Ordinateur des agents »', () => {
  it('the place is named so, in French and in English', () => {
    expect(fr['shell.machine']).toBe('Ordinateur des agents')
    expect(en['shell.machine']).toBe('Agents\' computer')
  })

  it('its intro says it is on the mndt server and cannot reach the member\'s PC', () => {
    expect(chatFr.machineIntro).toContain('sur le serveur mndt')
    expect(chatFr.machineIntro).toContain('Il n\'a pas accès à ton PC.')
    expect(chatEn.machineIntro).toContain('on the mndt server')
    expect(chatEn.machineIntro).toContain('It cannot reach your PC.')
  })

  it('no copy calls it « mon / ton ordinateur » any more: that would be the member\'s PC', () => {
    for (const copy of [...copies(fr), ...copies(chatFr)]) expect(copy).not.toMatch(/\b(mon|ton) (propre )?ordinateur\b/iu)
    for (const copy of [...copies(en), ...copies(chatEn)]) expect(copy).not.toMatch(/\b(my|your) (own )?computer\b/iu)
  })
})
