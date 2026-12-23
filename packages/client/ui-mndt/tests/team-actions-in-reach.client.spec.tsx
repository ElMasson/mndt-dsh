// @vitest-environment jsdom
/**
 * Gestures in reach (Stéphane, 23/12: at 1 900 px a note's « … » sat 1 000 px from its text). The other
 * places with a gesture at a card's edge: a message's « Supprimer », shown on hover only — so never on a
 * phone —, and the « + » of Canaux and a task's buttons, at the edge of a card the whole window wide.
 */
import { describe, expect, it } from 'vitest'
import collabPage from '../src/client/CollabPage.tsx?raw'
import scheduledScreen from '../src/client/scheduledScreen.tsx?raw'
import { TEAM_CSS } from '../src/client/teamStyles.ts'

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
