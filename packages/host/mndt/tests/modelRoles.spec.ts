import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parsePrices } from '../src/core/index.ts'
import { draftingStep, NO_MODEL_ROLES, parseModelRoles, readModelRoles, resolveModel, stepRole } from '../src/model-roles.ts'
import { modelRolesReader } from '../src/gateway.ts'

const deploy = join(import.meta.dirname, '..', 'deploy', 'llm')
const prices = parsePrices(readFileSync(join(deploy, 'prices.json'), 'utf8'))
const defaultPolicy = readFileSync(join(deploy, 'roles.json'), 'utf8')
const env = { VLLM_QWEN_MODEL: 'qwen-test' }
const analyste = { provider: 'scaleway-genapi', model: 'glm-5.3' }
const assistant = { provider: 'scaleway-genapi', model: 'deepseek-v4.1-flash' }

/** @param text - a roles.json. @returns its policy, or throws with the refusal. */
function policyOf(text: string, environment: Readonly<Record<string, string | undefined>> = env) {
  const read = parseModelRoles(text, environment, prices)
  if (!read.ok) throw new Error(read.reason)
  return read
}

describe('the space\'s models by role (roles.json)', () => {
  it('the default policy: volume on Qwen, jugement on GLM, the author and the reading of advice on their agent', () => {
    const { policy } = policyOf(defaultPolicy)
    expect(policy.missionEurMax).toBe(1)
    for (const role of ['worker', 'peer', 'scheduled', 'mission'] as const) {
      expect(resolveModel(policy, role, assistant)).toEqual({ provider: 'vllm-qwen', model: 'qwen-test', route: 'volume' })
    }
    for (const role of ['verifier', 'synthesis', 'council', 'briefing'] as const) {
      expect(resolveModel(policy, role, assistant)).toEqual({ provider: 'scaleway-genapi', model: 'glm-5.3', route: 'jugement' })
    }
    for (const role of ['author', 'helpReading', 'councilMember'] as const) {
      expect(resolveModel(policy, role, assistant)).toEqual(assistant)
    }
  })

  it('the council\'s framing (cf) and its synthesis (cs) both on the jugement route, whatever agent plays them (role-routes in the rehearsal sees only the framing: its councils decide by vote)', () => {
    const { policy } = policyOf(defaultPolicy)
    for (const suffix of ['cf', 'cs']) {
      expect([suffix, resolveModel(policy, stepRole(suffix), assistant)])
        .toEqual([suffix, { provider: 'scaleway-genapi', model: 'glm-5.3', route: 'jugement' }])
    }
  })

  it('no file, no policy: every role keeps its agent\'s model, as before', () => {
    const read = parseModelRoles(undefined, env, prices)
    expect(read).toEqual({ ok: true, policy: NO_MODEL_ROLES })
    expect(resolveModel(NO_MODEL_ROLES, 'verifier', analyste)).toEqual(analyste)
  })

  it('a route whose variable is empty refuses the policy, naming the variable: never a silent fallback to the agent\'s model', () => {
    for (const unset of [{}, { VLLM_QWEN_MODEL: '' }, { VLLM_QWEN_MODEL: '  ' }]) {
      expect(parseModelRoles(defaultPolicy, unset, prices)).toEqual({ ok: false, reason: 'roles.json : la route volume nomme une variable vide de model.env (VLLM_QWEN_MODEL)' })
    }
  })

  it('refuses the whole file, in a sentence, never a silent fallback', () => {
    const refused = (text: string): string => {
      const read = parseModelRoles(text, env, prices)
      return read.ok ? 'accepted' : read.reason
    }
    expect(refused('{')).toContain('JSON')
    expect(refused('[]')).toContain('objet')
    expect(refused('{"rutes": {}}')).toContain('clé inconnue rutes')
    expect(refused('{"routes": {"x y": "a/b"}}')).toContain('nom de route invalide')
    expect(refused('{"routes": {"agent": "scaleway-genapi/glm-5.3"}}')).toContain('nom de route invalide')
    expect(refused('{"routes": {"r": "glm-5.3"}}')).toContain('fournisseur/modèle')
    expect(refused('{"routes": {"r": "mistral/mistral-large"}}')).toContain('n’a pas de prix')
    expect(refused('{"roles": {"redacteur": "agent"}}')).toContain('rôle inconnu')
    expect(refused('{"roles": {"verifier": "jugement"}}')).toContain('route inconnue « jugement »')
    expect(refused('{"routes": {"j": "scaleway-genapi/glm-5.3"}, "roles": {"author": "j"}}')).toContain('author: "agent"')
    // A model's name, never an address, a query or a key (it is served on each step).
    expect(refused('{"routes": {"r": "vllm-qwen/${VLLM_QWEN_MODEL}"}}'.replace('${VLLM_QWEN_MODEL}', 'http://10.0.0.1:8000/v1'))).toContain('fournisseur/modèle')
    expect(parseModelRoles('{"routes": {"r": "vllm-qwen/${VLLM_QWEN_MODEL}"}}', { VLLM_QWEN_MODEL: 'q?key=sk-123' }, prices).ok).toBe(false)
    expect(parseModelRoles('{"routes": {"r": "vllm-qwen/${VLLM_QWEN_MODEL}"}}', { VLLM_QWEN_MODEL: 'user:pw@host' }, prices).ok).toBe(false)
    for (const bad of ['0', '-1', '6', '"1"', 'null']) expect(refused(`{"missionEurMax": ${bad}}`)).toContain('missionEurMax')
    // A comment key and the key PR 2 reads are accepted.
    expect(refused('{"_comment": "x", "onUnreachable": {}}')).toBe('accepted')
  })

  it('gives every step suffix of turns.ts its role, and throws on one no step uses', () => {
    expect(['', 'r'].map(stepRole)).toEqual(['author', 'author'])
    expect(stepRole('v')).toBe('verifier')
    expect(stepRole('s')).toBe('synthesis')
    expect(['cf', 'cs'].map(stepRole)).toEqual(['council', 'council'])
    expect(['cpa', 'ccd'].map(stepRole)).toEqual(['councilMember', 'councilMember'])
    expect(['w1', 'w12'].map(stepRole)).toEqual(['worker', 'worker'])
    expect(['hr1'].map(stepRole)).toEqual(['helpReading'])
    expect(['h1a', 'h2b'].map(stepRole)).toEqual(['peer', 'peer'])
    for (const unknown of ['x', 'w', 'cpe', 'h1', 'vv']) expect(() => stepRole(unknown)).toThrow()
  })

  it('is read at each call, and says when the file cannot be read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roles-'))
    try {
      const file = join(dir, 'roles.json')
      // The variable names a file that is not there: refused, never « no policy » (C on #178).
      expect(await readModelRoles(file, env, prices)).toEqual({ ok: false, reason: 'roles.json est absent de l’espace' })
      // Only an unset variable means no policy.
      expect(await readModelRoles(undefined, env, prices)).toEqual({ ok: true, policy: NO_MODEL_ROLES })
      expect(await readModelRoles('', env, prices)).toEqual({ ok: true, policy: NO_MODEL_ROLES })
      await writeFile(file, defaultPolicy)
      expect((await readModelRoles(file, env, prices)).ok).toBe(true)
      expect(await readModelRoles(file, { VLLM_QWEN_MODEL: '' }, prices)).toMatchObject({ ok: false })
      await writeFile(file, '{"roles": {"verifier": "nulle-part"}}')
      expect(await readModelRoles(file, env, prices)).toMatchObject({ ok: false })
      expect(await readModelRoles(dir, env, prices)).toEqual({ ok: false, reason: 'roles.json ne se lit pas' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('the gateway\'s reader of the policy', () => {
  it('DSH_MNDT_MODEL_ROLES_FILE set and its file gone: every turn refused, the operator told once a day, never « no policy »', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roles-gw-'))
    const before = process.env.DSH_MNDT_MODEL_ROLES_FILE
    try {
      process.env.DSH_MNDT_MODEL_ROLES_FILE = join(dir, 'roles.json')
      const logged: string[] = []
      const reader = modelRolesReader({ logger: { warn: (line: string) => { logged.push(line) } } } as never, prices)
      expect(await reader()).toEqual({ ok: false, reason: 'roles.json est absent de l’espace' })
      expect(await reader()).toMatchObject({ ok: false })
      expect(logged.filter(line => line.includes('refuse every turn'))).toHaveLength(1)
    } finally {
      if (before === undefined) delete process.env.DSH_MNDT_MODEL_ROLES_FILE
      else process.env.DSH_MNDT_MODEL_ROLES_FILE = before
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('the calls that draft (14th A)', () => {
  it('the answer, the synthesis, a peer, the help\'s reading, a council member and the council\'s decision draft; the checks, the correction, the workers and the framing do not', () => {
    for (const suffix of ['', 's', 'cs', 'hr1', 'h1a', 'h2b', 'cpa', 'ccd']) expect(draftingStep(suffix), suffix).toBe(true)
    for (const suffix of ['v', 'v2', 'r', 'w1', 'cf']) expect(draftingStep(suffix), suffix).toBe(false)
  })
})
