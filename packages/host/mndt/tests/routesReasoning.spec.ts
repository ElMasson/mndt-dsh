import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import yaml from 'js-yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { assemble } from '../../../llm/llm-pi-ai/tests/assemble.ts'
import {
  closeMockServers,
  mockServer,
  textEvents,
} from '../../../llm/llm-pi-ai/tests/mock-server.ts'

/**
 * The tenant's LLM routes as render-llm-routes.py writes them, through the real
 * pi-ai adapter, against a fake server that records each request body.
 * Scaleway's reasoning models reason BY DEFAULT when reasoning_effort is absent,
 * and those tokens are billed: a turn that asks no effort must send « none ».
 */
const routes = join(
  import.meta.dirname,
  '..',
  'deploy',
  'llm',
  'render-llm-routes.py',
)

/** @returns the scaleway-genapi provider of the rendered routes. */
function scalewayRoute(): Record<string, unknown> {
  return renderedRoute('scaleway-genapi')
}

/** @param name - a provider of the rendered routes. @returns its route, as render-llm-routes.py writes it. */
function renderedRoute(name: string): Record<string, unknown> {
  const rendered = execFileSync('python3', [routes, '--print'], {
    env: {
      ...process.env,
      SCW_PROJECT_ID: '11111111-2222-3333-4444-555555555555',
      VLLM_QWEN_BASE_URL: 'http://qwen.invalid/v1',
      VLLM_QWEN_MODEL: 'qwen-test',
    },
    encoding: 'utf8',
  })
  const rows = yaml.load(rendered) as {
    id: string
    config?: { providers?: Record<string, Record<string, unknown>> }
  }[]
  const provider = rows.find(row => row.id === 'llm-pi-ai')?.config
    ?.providers?.[name]
  if (provider === undefined)
    throw new Error(`no ${name} route in the rendered routes`)
  return provider
}

afterEach(async () => {
  await closeMockServers()
  vi.unstubAllEnvs()
})

describe('the reasoning of the Scaleway routes', () => {
  for (const model of ['deepseek-v4.1-flash', 'glm-5.3']) {
    it(`${model}: sends reasoning_effort « none » when no effort is asked, and a declared level when one is`, async () => {
      vi.stubEnv('SCW_GENAPI_KEY', 'test-key')
      const server = await mockServer([
        { events: textEvents },
        { events: textEvents },
      ])
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(LlmPiAi, {
        providers: {
          'scaleway-genapi': {
            ...scalewayRoute(),
            baseURL: `${server.url}/v1`,
          },
        },
      })
      await assemble(ctx, { provider: 'scaleway-genapi', model, messages: [] })
      expect(server.requests[0]).toMatchObject({
        model,
        reasoning_effort: 'none',
      })
      await assemble(ctx, {
        provider: 'scaleway-genapi',
        model,
        reasoningEffort: ReasoningEffortId('high'),
        messages: [],
      })
      expect(server.requests[1]).toMatchObject({
        model,
        reasoning_effort: 'high',
      })
    })
  }
})

describe('the thought of the vLLM route (Qwen)', () => {
  it('sends chat_template_kwargs enable_thinking false when no effort is asked, true when « high » is, and never a reasoning_effort', async () => {
    vi.stubEnv('VLLM_API_KEY', 'placeholder')
    const server = await mockServer([
      { events: textEvents },
      { events: textEvents },
    ])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'vllm-qwen': { ...renderedRoute('vllm-qwen'), baseURL: `${server.url}/v1` },
      },
    })
    await assemble(ctx, { provider: 'vllm-qwen', model: 'qwen-test', messages: [] })
    expect(server.requests[0]).toMatchObject({ model: 'qwen-test', chat_template_kwargs: { enable_thinking: false } })
    expect(server.requests[0]).not.toHaveProperty('reasoning_effort')
    await assemble(ctx, { provider: 'vllm-qwen', model: 'qwen-test', reasoningEffort: ReasoningEffortId('high'), messages: [] })
    expect(server.requests[1]).toMatchObject({ chat_template_kwargs: { enable_thinking: true } })
    expect(server.requests[1]).not.toHaveProperty('reasoning_effort')
  })
})

describe('the host never asks a reasoning effort', () => {
  /**
   * The only files that may speak of reasoning or effort outside a comment,
   * each for a reason: anything else that names one would bypass the routes'
   * « off » (a kind of call asking « high » by itself, a provider flag such as
   * `enable_thinking` set in a connector or an environment file).
   */
  const EXCEPTIONS: Readonly<Record<string, string>> = {
    'deploy/llm/routes.patch.yml.template': 'declares each Scaleway model\'s levels, « off » sent as « none », and Qwen\'s template switch, off by default',
    'deploy/rehearsal/fake-llm.mjs': 'logs the effort each call sent (rehearse.sh scaleway-reasoning-none)',
    'deploy/rehearsal/rehearse.sh': 'checks those logs (scaleway-reasoning-none)',
    'deploy/rehearsal/expected-checks-rehearse.txt': 'names that check',
    'deploy/llm/measure-reasoning-low.mjs': 'the measure of « low » against « none », run by hand on the server (--pay), never by the product',
  }
  /**
   * Literals a file may hold, and nothing else of the kind: a turn's trace (src/traces.ts)
   * names the step type « reasoning » and reads the engine's own « reasoning-chunks »
   * records (for a reflection's duration). Any other word of the kind there, an
   * identifier or an effort, still bites.
   */
  const LITERALS: Readonly<Record<string, readonly string[]>> = {
    'src/traces.ts': ["'reasoning'", "'reasoning-chunks'", 'reasoningKinds'],
    // A turn's record says which reflections its trace holds (traces.ts reasoningKinds), for the screen.
    'src/core/types.ts': ['traceReasoningKinds', 'traceReasoning'],
    // The way back to the 13th removes that record (review C), and the rehearsal checks it: its name only.
    'deploy/rollback-fourteenth.mjs': ['traceReasoningKinds'],
    'deploy/rehearsal/update-measures.sh': ['traceReasoningKinds'],
    'src/core/conversation.ts': ['traceReasoningKinds', 'traceReasoning', 'withReasoning', 'const reasoning =', 'reasoning ?'],
    // The same record, and the one ask of an effort: « low » on a drafting call (model-roles.ts draftingStep),
    // which the runner sends only where the model offers it.
    // The runner sends « low » only for a drafting call whose model declares it (toolPolicy.spec 14th A),
    // reading the levels the model declares (modelLimits). Any other effort there still bites.
    'src/runner.ts': [
      "const effort = input.reasoning === 'low' && limits.efforts.includes('low') ? { reasoningEffort: 'low' as never } : {}",
      '...effort }', 'readonly efforts: readonly string[]', 'reasoning?: { efforts?: readonly { id?: unknown }[] }',
      "const efforts = (info?.reasoning?.efforts ?? []).map(effort => effort.id).filter((id): id is string => typeof id === 'string')",
      'outputCap, efforts,', 'efforts: []',
    ],
    'src/turns.ts': ['traceReasoningKinds', 'reasoningKinds', 'const reasoning =', 'reasoning.length', ': reasoning }', "reasoning?: 'low'", "reasoning: 'low' as const"],
  }
  const COMMENT = /^\s*(\/\/|\/\*|\*|#)/
  const SPOKEN = /effort|thinking|reasoning/i

  /**
   * @param text - a file's text. @param file - its path in the package, for its tolerated literals.
   * @returns whether a line outside a comment names an effort, a thinking or a reasoning.
   */
  function namesEffort(text: string, file: string): boolean {
    const tolerated = LITERALS[file] ?? []
    return text.split('\n').some(line => !COMMENT.test(line) && SPOKEN.test(tolerated.reduce((rest, literal) => rest.split(literal).join(''), line)))
  }

  /** @param bytes - a file. @returns whether it is text: no NUL byte in its first 8 KiB. */
  function isText(bytes: Buffer): boolean {
    return !bytes.subarray(0, 8192).includes(0)
  }

  /** @param root - the package. @returns every text file of src/ and deploy/ that names one, sorted. */
  function filesNamingEffort(root: string): string[] {
    return ['src', 'deploy'].flatMap(dir => readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
      .map(file => `${dir}/${file.split('\\').join('/')}`))
      .filter(file => !file.split('/').some(part => part === '__pycache__' || part === 'node_modules'))
      .filter(file => statSync(join(root, file)).isFile())
      .filter((file) => {
        const bytes = readFileSync(join(root, file))
        return isText(bytes) && namesEffort(bytes.toString('utf8'), file)
      })
      .sort()
  }

  it('no text file of src/ nor deploy/ names an effort, a thinking or a reasoning outside a comment, but the named exceptions', () => {
    expect(filesNamingEffort(join(import.meta.dirname, '..'))).toEqual(Object.keys(EXCEPTIONS).sort())
  })

  it('the guard bites, through its own predicate: any text file, an environment example or a Dockerfile included; a comment and a binary pass', async () => {
    const root = await mkdtemp(join(tmpdir(), 'effort-guard-'))
    try {
      const write = async (file: string, body: string | Buffer) => {
        await mkdir(dirname(join(root, file)), { recursive: true })
        await writeFile(join(root, file), body)
      }
      await write('src/turn.ts', "    reasoningEffort: 'high',\n")
      await write('deploy/llm/llm.env.example', 'VLLM_ENABLE_THINKING=true\n')
      await write('deploy/Dockerfile.workbench', 'ENV CHAT_TEMPLATE_KWARGS=\'{"enable_thinking": true}\'\n')
      await write('deploy/notes.txt', 'reasoning: on\n')
      await write('src/commented.ts', '  // the effort is the route\'s\n  # Its reasoning models REASON BY DEFAULT\n')
      await write('deploy/blob.bin', Buffer.from([0, 1, 2, ...Buffer.from('reasoning_effort high')]))
      await write('deploy/__pycache__/x.pyc', 'reasoning')
      expect(filesNamingEffort(root)).toEqual(['deploy/Dockerfile.workbench', 'deploy/llm/llm.env.example', 'deploy/notes.txt', 'src/turn.ts'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('the trace\'s literals pass, nothing else of the kind in that file: an effort or an identifier there bites', async () => {
    const root = await mkdtemp(join(tmpdir(), 'effort-guard-traces-'))
    try {
      await mkdir(join(root, 'src'), { recursive: true })
      await mkdir(join(root, 'deploy'), { recursive: true })
      const file = join(root, 'src', 'traces.ts')
      await writeFile(file, "    case 'reasoning': return 1\n    if (record.type === 'reasoning-chunks') n += 1\n")
      expect(filesNamingEffort(root)).toEqual([])
      await writeFile(file, "    case 'reasoning': return 1\n    reasoningEffort: 'high',\n")
      expect(filesNamingEffort(root)).toEqual(['src/traces.ts'])
      await writeFile(file, '    const reasoning = 1\n')
      expect(filesNamingEffort(root)).toEqual(['src/traces.ts'])
      // The same literal elsewhere is no exception.
      await rm(file)
      await writeFile(join(root, 'src', 'turn.ts'), "    kind: 'reasoning',\n")
      expect(filesNamingEffort(root)).toEqual(['src/turn.ts'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
