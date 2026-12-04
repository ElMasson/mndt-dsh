// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { TEAM_CSS } from '../src/client/teamStyles.ts'

/**
 * The selectors of a style sheet, each rule's list split on its commas; at-rules opened, keyframes skipped.
 * @param css - the sheet.
 * @returns every selector, trimmed.
 */
function selectorsOf(css: string): string[] {
  const out: string[] = []
  const text = css.replace(/\/\*[\s\S]*?\*\//gu, '')
  let i = 0
  let depth = 0
  let rule = false
  while (i < text.length) {
    const c = text[i] ?? ''
    if (c === '}') { depth -= 1; rule = false; i += 1; continue }
    if (rule || /\s/u.test(c)) { i += 1; continue }
    const open = text.indexOf('{', i)
    if (open < 0) break
    const prelude = text.slice(i, open).trim()
    if (prelude.startsWith('@keyframes')) {
      let level = 0
      let k = open
      for (; k < text.length; k += 1) {
        if (text[k] === '{') level += 1
        if (text[k] === '}') { level -= 1; if (level === 0) break }
      }
      i = k + 1
      continue
    }
    depth += 1
    if (!prelude.startsWith('@')) {
      rule = true
      out.push(...prelude.split(',').map(part => part.trim()))
    }
    i = open + 1
  }
  expect(depth).toBe(0)
  return out
}

describe('the team\'s sheet, loaded in the DSH page too (C on #198)', () => {
  it('scopes every rule under .mw-app: nothing reaches a DSH element outside the thread', () => {
    const selectors = selectorsOf(TEAM_CSS)
    expect(selectors.length).toBeGreaterThan(200)
    const loose = selectors.filter(sel => !/^(?:\.mw-app(?=$|[\s.:[>])|:where\(\.mw-app\)\s)/u.test(sel))
    expect(loose).toEqual([])
  })

  it('the advanced page\'s container keeps the host\'s height, background and type', () => {
    const embedded = /\.mw-app\.mw-embedded \{([^}]*)\}/u.exec(TEAM_CSS)?.[1] ?? ''
    for (const kept of ['height: auto', 'background: none', 'font-size: inherit', 'font-family: inherit', 'color: inherit']) {
      expect(embedded).toContain(kept)
    }
    // Its thread scrolls in its own box, as the team page's channel does.
    expect(TEAM_CSS).toContain('.mw-app.mw-embedded .mndt-thread-feed')
  })
})
