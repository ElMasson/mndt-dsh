import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')
/** @param yaml - a patch. @param id - a row. @returns the row's own lines, trimmed. */
const row = (yaml: string, id: string): string[] => {
  const lines = yaml.split('\n')
  const start = lines.findIndex(line => line.trim() === `- id: ${id}`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(line => line.trim() === '' || line.trim().startsWith('- '))
  return rest.slice(0, end < 0 ? undefined : end).map(line => line.trim())
}

describe('cordis.patch.yml', () => {
  it('replaces the four rows with the settings the engine gives them', () => {
    const base = read('../../../bundle/base/cordis.patch.yml')
    const mine = read('../cordis.patch.yml')
    for (const id of ['session-persistence-jsonl', 'session-projection-cache', 'spill-local', 'attachment-local']) expect(row(mine, id)).toEqual(['disabled: true'])
    const settings = (id: string): string[] => row(base, id).filter(line => !/^(name|config):/.test(line))
    expect(row(mine, 'private-turns')).toEqual([
      "name: '@deepseek-ai/dsh-host-private-turns'", 'config:',
      'sessions:', ...settings('session-persistence-jsonl'), 'projections:', ...settings('session-projection-cache'),
    ])
    expect([settings('spill-local'), settings('attachment-local')]).toEqual([[], []])
  })
})
