// @vitest-environment jsdom
/**
 * A connector is shown by the page's name where it has one (23/12): « machine » reads « Ordinateur des
 * agents » in the channel's panel, the agent's sheet and its form; what is sent stays « machine ». A
 * connector with no name of its own keeps its server's.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatAgent, ChatChannel } from '../src/client/chat.ts'
import { chatEnglish, chatFrench } from '../src/client/chatLocales.ts'
import { connectorLabel } from '../src/client/connectorLabel.ts'
import { TeamAgentForm } from '../src/client/TeamAgentForm.tsx'
import { TeamAgentSheet } from '../src/client/TeamAgentSheet.tsx'
import { TeamContext } from '../src/client/TeamContext.tsx'

afterEach(cleanup)

const you = 'stephane@datanalysis.re'
const at = '2026-12-23T08:00:00.000Z'
const mounted = [{ module: 'm', server: 'machine', enabled: true }, { module: 'm', server: 'qonto', enabled: true }]
const agent: ChatAgent = {
  id: 'agt_1', handle: 'assistant', name: 'Assistant', provider: 'scaleway-genapi', model: 'deepseek-v4.1-flash',
  connectors: ['machine', 'qonto'], eurPerMonth: 5, eurThisMonth: 0, createdBy: you, createdAt: at,
}
const channel: ChatChannel = {
  id: 'chn_1', name: 'compta', title: 'Compta', kind: 'team', members: [you], agents: ['agt_1'], connectors: ['qonto'], createdBy: you, createdAt: at,
}

describe('a connector by the page\'s name', () => {
  it('« machine » is « Ordinateur des agents »; any other keeps its name', () => {
    expect(connectorLabel('machine', chatFrench)).toBe('Ordinateur des agents')
    expect(connectorLabel('machine', chatEnglish)).toBe('Agents\' computer')
    expect(connectorLabel('qonto', chatFrench)).toBe('qonto')
    expect(connectorLabel('constructor', chatFrench)).toBe('constructor')
  })

  it('the channel\'s panel: the pill reads the name, the toggle still sends « machine »', async () => {
    const onToggleConnector = vi.fn(async () => undefined)
    render(
      <TeamContext
        channel={channel} agents={[agent]} t={chatFrench} onMemory={vi.fn()} mounted={mounted} canManage canSetConnectors
        onToggleConnector={onToggleConnector}
      />,
    )
    const pills = screen.getByTestId('connector-pills')
    expect(pills.textContent).toContain('Ordinateur des agents')
    expect(pills.textContent).not.toMatch(/machine/u)
    const pill = within(pills).getByRole('button', { name: /Ordinateur des agents/u })
    fireEvent.click(pill)
    await waitFor(() => { expect(onToggleConnector).toHaveBeenCalledWith('machine', true) })
  })

  it('the agent\'s sheet: the name, never « machine »', () => {
    render(<TeamAgentSheet agent={agent} channels={[channel]} mounted={mounted} onClose={vi.fn()} t={chatFrench} />)
    const sheet = screen.getByTestId('agent-sheet')
    expect(sheet.textContent).toContain('Ordinateur des agents')
    expect(sheet.textContent).toContain('qonto')
    expect(sheet.textContent).not.toMatch(/machine/u)
  })

  it('the agent\'s form: the pill reads the name, what is saved says « machine »', async () => {
    const onSave = vi.fn(async () => undefined)
    render(
      <TeamAgentForm
        agent={{ ...agent, connectors: ['qonto'] }} models={[{ provider: 'scaleway-genapi', model: 'deepseek-v4.1-flash' }]} mounted={mounted}
        canRaiseCeiling onSave={onSave} onCancel={vi.fn()} t={chatFrench}
      />,
    )
    const pill = screen.getByRole('button', { name: /Ordinateur des agents/u })
    expect(pill.textContent).toBe('Ordinateur des agents')
    expect(document.body.textContent).not.toMatch(/\bmachine\b/u)
    fireEvent.click(pill)
    fireEvent.click(screen.getByRole('button', { name: /Enregistrer/u }))
    await waitFor(() => { expect(onSave).toHaveBeenCalled() })
    expect((onSave.mock.calls[0] as unknown as [{ connectors: string[] }])[0].connectors).toEqual(['qonto', 'machine'])
  })
})
