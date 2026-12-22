/**
 * C on #211 (20d3b9e2a0): no raw cause of a turn whatever its status, and no copy that names the engine.
 */
import { describe, expect, it } from 'vitest'
import { chatEn, chatFr, chatFrench } from '../src/client/chatLocales.ts'
import { en, fr } from '../src/client/locales.ts'
import { turnEndWords } from '../src/client/turnReason.ts'

describe('the end of a turn without the core\'s category', () => {
  const raw = 'llm-pi-ai: provider route refused (internal)'
  it('refused, cancelled or failed: never the reason as carried; the status line says it, a failure its word', () => {
    expect(turnEndWords({ status: 'refused', reason: raw }, chatFrench)).toBeUndefined()
    expect(turnEndWords({ status: 'cancelled', reason: raw }, chatFrench)).toBeUndefined()
    expect(turnEndWords({ status: 'failed', reason: raw }, chatFrench)).toBe('fin inattendue')
  })
  it('a turn that ended well says nothing, even with a reason carried', () => {
    expect(turnEndWords({ status: 'done', reason: raw }, chatFrench)).toBeUndefined()
  })
})

describe('the copy names no engine (ε, C on #211)', () => {
  it('no string of the mndt locales (en, fr, chat en, chat fr) contains « DSH » or « DeepSeek »', () => {
    const copies = [en, fr, chatEn, chatFr]
    // Not vacuous: every copy read has keys.
    for (const copy of copies) expect(Object.keys(copy).length).toBeGreaterThan(0)
    const named = copies
      .flatMap(copy => Object.entries(copy))
      .filter(([, text]) => /\bDSH\b|deepseek/iu.test(text))
      .map(([key]) => key)
    expect(named).toEqual([])
  })
})
