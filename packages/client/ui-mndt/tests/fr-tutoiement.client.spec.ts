/**
 * Stéphane chose « tu » everywhere (22/12). A « vous », « votre », « vos » or a « -ez » imperative
 * in a French text is a sentence written for someone else, and « toi seul » puts a gender on the
 * reader: the lane says « toi uniquement ». One case per key, so a failure names the text.
 */
import { describe, expect, it } from 'vitest'
import { chatFr } from '../src/client/chatLocales.ts'
import { fr } from '../src/client/locales.ts'

const formal = /(?<!\p{L})(?:vous|votre|vos)(?!\p{L})/iu
const gendered = /(?<!\p{L})toi seule?(?!\p{L})/iu
// Words ending in « -ez » that are not a « vous » form. None is in the texts today: add one only if it truly is not a verb.
const notVerbs = new Set(['chez', 'assez', 'nez'])

/** @returns the « -ez » words of a text that read as a « vous » form. @param text - a French text. */
const vousForms = (text: string): readonly string[] =>
  [...text.matchAll(/\p{L}+ez(?!\p{L})/gu)].map(m => m[0]).filter(word => !notVerbs.has(word.toLowerCase()))

describe.each([
  ['chatFr', Object.entries(chatFr)],
  ['fr', Object.entries(fr)],
] as const)('%s says « tu »', (_table, entries) => {
  it('has texts to read', () => {
    expect(entries.length).toBeGreaterThan(100)
  })

  it.each(entries)('%s', (_key, text) => {
    expect(text).not.toMatch(formal)
    expect(text).not.toMatch(gendered)
    expect(vousForms(text)).toEqual([])
  })
})

describe('the guard bites', () => {
  it('sees each form it forbids, and lets « tu » through', () => {
    expect('Demandez à un agent : il vous le proposera.').toMatch(formal)
    expect(vousForms('Réessayez dans un moment.')).toEqual(['Réessayez'])
    expect('Visible par toi seul.').toMatch(gendered)
    expect('Demande à un agent : il te le proposera. Réessaie chez toi, assez vite.').not.toMatch(formal)
    expect(vousForms('Demande à un agent : il te le proposera. Réessaie chez toi, assez vite.')).toEqual([])
  })
})
