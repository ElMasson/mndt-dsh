// @vitest-environment jsdom
/**
 * Gestures in reach (Stéphane, 23/12: at 1 900 px a note's « … » sat 1 000 px from its text). The other
 * places with a gesture at a card's edge: a message's « Supprimer », shown on hover only — so never on a
 * phone —, and the « + » of Canaux and a task's buttons, at the edge of a card the whole window wide.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TEAM_CSS } from '../src/client/teamStyles.ts'

const source = (name: string): string => readFileSync(resolve(import.meta.dirname, '../src/client', name), 'utf8')
const collabPage = source('CollabPage.tsx')
const scheduledScreen = source('scheduledScreen.tsx')

describe('gestures in reach', () => {
  it('a message\'s gesture: revealed by hover or focus, and always shown where there is no hover', () => {
    expect(TEAM_CSS).toContain('.mw-message:hover .mw-message-actions, :where(.mw-app) .mw-message-actions:focus-within { opacity: 1; }')
    expect(TEAM_CSS).toMatch(/@media \(hover: none\) \{ :where\(\.mw-app\) \.mw-message-actions \{ opacity: 1; \} \}/u)
  })

  it('Canaux and Tâches planifiées: their list card at a reading width, as « À traiter »', () => {
    expect(TEAM_CSS).toMatch(/\.mw-card\.mw-capped \{ max-width: 768px; \}/u)
    expect(TEAM_CSS).toMatch(/\.mw-queue \{[^}]*max-width: 768px;/u)
    expect(collabPage).toMatch(/<div className="mw-card mw-capped">\s*<ChannelList/u)
    expect(scheduledScreen).toMatch(/<div className="mw-card mw-capped mw-scheduled-list"/u)
  })
})
