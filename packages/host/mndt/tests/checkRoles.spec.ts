/**
 * check-roles.py (create-tenant.sh, before anything is written) and the
 * workbench's own reader (model-roles.ts) must accept and refuse the same
 * policies: both run here on the same cases. One rule more for the first: a
 * declared missionEurMax.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { parsePrices } from '../src/core/index.ts'
import { parseModelRoles, STEP_ROLES } from '../src/model-roles.ts'

const llm = join(import.meta.dirname, '..', 'deploy', 'llm')
const dir = mkdtempSync(join(tmpdir(), 'check-roles-'))
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })
const GRID = '{"models": {"vllm-qwen/*": {"input": 0, "output": 0}, "scaleway-genapi/glm-5.3": {"input": 1, "output": 2}, "scaleway-genapi/deepseek-v4.1-flash": {"input": 1, "output": 2}, "vllm-qwen/sans": null}}'

/** @returns the script's verdict on a policy. */
function script(roles: string, env: Readonly<Record<string, string>>, grid: string | null = GRID, ...flags: string[]) {
  const [rolesFile, pricesFile, envFile] = ['roles.json', 'prices.json', 'model.env'].map(name => join(dir, name)) as [string, string, string]
  writeFileSync(rolesFile, roles)
  if (grid === null) rmSync(pricesFile, { force: true })
  else writeFileSync(pricesFile, grid)
  writeFileSync(envFile, Object.entries(env).map(([name, value]) => `${name}=${value}\n`).join(''))
  const run = spawnSync('python3', [join(llm, 'check-roles.py'), ...flags, rolesFile, pricesFile, envFile], { encoding: 'utf8' })
  return { ok: run.status === 0, out: run.stdout, said: run.stderr }
}

const route = (value: unknown): string => JSON.stringify({ routes: { r: value }, missionEurMax: 1 })
const roles = (value: object): string => JSON.stringify({ routes: { j: 'scaleway-genapi/glm-5.3' }, roles: value, missionEurMax: 1 })
const CASES: readonly (readonly [string, string])[] = [
  ['the shipped default', readFileSync(join(llm, 'roles.json'), 'utf8')],
  ['an empty policy', '{"missionEurMax": 1}'], ['a comment key', '{"_x": 1, "missionEurMax": 1}'], ['onUnreachable', '{"onUnreachable": {}, "missionEurMax": 1}'],
  ['not JSON', '{'], ['NaN', '{"missionEurMax": NaN}'], ['an array', '[]'], ['a string', '"x"'], ['null', 'null'],
  ['an unknown key', '{"rutes": {}, "missionEurMax": 1}'], ['routes null', '{"routes": null, "missionEurMax": 1}'], ['roles an array', '{"roles": [], "missionEurMax": 1}'],
  ['a route name', '{"routes": {"X y": "scaleway-genapi/glm-5.3"}, "missionEurMax": 1}'], ['a route named agent', '{"routes": {"agent": "scaleway-genapi/glm-5.3"}, "missionEurMax": 1}'],
  ['a route not a string', route(3)], ['no slash', route('glm-5.3')], ['no model', route('scaleway-genapi/')], ['unpriced', route('mistral/large')],
  ['priced null, over its wildcard', route('vllm-qwen/sans')], ['wildcard', route('vllm-qwen/x')], ['a space', route('vllm-qwen/a b')], ['an address', route('vllm-qwen/http://h/v1')],
  ['credentials', route('vllm-qwen/u:p@h')], ['a trailing newline', route('vllm-qwen/x\n')], ['an unset variable', route('vllm-qwen/${NULLE_PART}')], ['a set variable', route('vllm-qwen/${VLLM_QWEN_MODEL}')],
  ['an unknown role', roles({ redacteur: 'agent' })], ['an unknown route', roles({ verifier: 'nulle-part' })], ['a route of the prototype', roles({ verifier: 'constructor' })],
  ['author not agent', roles({ author: 'j' })], ['author agent', roles({ author: 'agent', verifier: 'j' })], ['a role not a string', roles({ verifier: 1 })],
  ...(['{"r": "refuse"}', '{"r": "s"}', '{"r": "r"}', '{"r": "nulle"}', '{"nulle": "r"}', '{"r": "s", "s": "r"}', '[]', 'null', '{"r": 1}', '{"constructor": "r"}']
    .map(rules => [`onUnreachable ${rules}`, `{"routes": {"r": "vllm-qwen/a", "s": "scaleway-genapi/glm-5.3"}, "onUnreachable": ${rules}, "missionEurMax": 1}`] as const)),
  ...['0', '-1', '5', '5.01', '"1"', 'null', 'true', '1e999'].map(bound => [`missionEurMax ${bound}`, `{"missionEurMax": ${bound}}`] as const),
  ...STEP_ROLES.map(role => [`the role ${role}`, roles({ [role]: 'agent' })] as const),
]

describe('check-roles.py reads a policy as the workbench does', { timeout: 60_000 }, () => {
  it.each(CASES)('%s: one verdict', (_name, text) => {
    const env = { VLLM_QWEN_MODEL: 'qwen3.5' }
    const workbench = parseModelRoles(text, env, parsePrices(GRID))
    const said = script(text, env)
    expect([said.ok, said.said]).toEqual([workbench.ok, workbench.ok ? '' : expect.stringMatching(/^refused: /)])
  })

  it('an empty variable, a missing or broken price grid, no declared bound: refused', () => {
    const shipped = readFileSync(join(llm, 'roles.json'), 'utf8')
    expect(script(shipped, { VLLM_QWEN_MODEL: '' }).said).toContain('empty variable of model.env (VLLM_QWEN_MODEL)')
    expect(script(shipped, { VLLM_QWEN_MODEL: 'q' }, null).said).toContain('prices.json is missing')
    expect(script(shipped, { VLLM_QWEN_MODEL: 'q' }, '{').said).toContain('prices.json is not valid JSON')
    expect(script(shipped, { VLLM_QWEN_MODEL: 'q' }, '{"models": {"vllm-qwen/*": {"input": -1, "output": 0}}}').said).toContain('non-negative')
    expect(script('{}', {}).said).toContain('declares no missionEurMax')
  })

  it('the default names only what model.env configures, and is itself accepted by the workbench', () => {
    const shipped = readFileSync(join(llm, 'roles.json'), 'utf8')
    const bare = script(shipped, {}, GRID, '--default')
    expect(bare.ok).toBe(true)
    expect(JSON.parse(bare.out)).toMatchObject({ routes: { jugement: 'scaleway-genapi/glm-5.3' }, roles: { worker: 'agent', scheduled: 'agent', mission: 'agent', verifier: 'jugement', briefing: 'jugement' }, missionEurMax: 1 })
    expect(bare.out).not.toContain('vllm-qwen')
    expect(parseModelRoles(bare.out, {}, parsePrices(GRID)).ok).toBe(true)
    const full = script(shipped, { VLLM_QWEN_MODEL: 'q' }, GRID, '--default')
    expect(JSON.parse(full.out)).toEqual(JSON.parse(shipped))
  })
})
