/**
 * The tool policy against the real engine: an agent composed by a preset, and
 * the child it delegates to (the workflow's `agent()` is such a child: it is
 * the agent that calls the model). The child's own requests and executions are
 * what the assertions read, not a fake tools face.
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountLocalActivations, startPreparedActivation } from '../../../subagent/subagent/tests/local-activation.ts'
import { ACTION_CLOSED, channelPolicy, scopeToolPolicy, toolOrder, toolRefusal } from '../src/tool-policy.ts'
import type { OpenTools, PolicyHostLike, ScopedToolsLike } from '../src/tool-policy.ts'

/** What these connectors open: their reading tools, and the cards. */
const OPEN: OpenTools = new Map(['approvals', 'qonto', 'dolibarr', 'qonto-pro'].map(server => [server, { allow: ['list_*', 'get_*', 'request_approval'], deny: [] }]))
const FIXTURES = join(import.meta.dirname, 'fixtures')
const TOOLS = ['bash', 'mcp__qonto__list_transactions', 'mcp__dolibarr__get_invoices', 'mcp__approvals__request_approval']
const ran = (): string[] => ((globalThis as { __mndtPolicyRan?: string[] }).__mndtPolicyRan ??= [])
const contexts: Context[] = []

beforeEach(() => { ran().length = 0 })
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

/**
 * @param scope - what to do to the host and the parent before the child starts.
 * @param when - before the parent is created, or in its setup.
 * @param tools - the tools the preset registers, in this order.
 * @returns the host, its mock model, and the parent composed by the preset.
 */
async function host(scope: (ctx: Context, parentCtx: Context | undefined) => void, when: 'before' | 'setup', tools: readonly string[] = TOOLS) {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = `${pathToFileURL(FIXTURES).href}/`
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await mountAgentLoopTestDependencies(ctx)
  await mountLocalActivations(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, { default: 'team' })
  await ctx.agentPresets.register({ id: 'team', plugins: [{ name: pathToFileURL(join(FIXTURES, 'policy-preset-tools.js')).href, config: { tools } }] })
  // The child calls the shell, another channel's server, its own server, then answers.
  const adapter = new MockAdapter([
    toolCallResponse('c1', 'bash', {}),
    toolCallResponse('c2', 'mcp__dolibarr__get_invoices', {}),
    toolCallResponse('c3', 'mcp__qonto__list_transactions', {}),
    textResponse('child done'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  // What the engine's own plugins register in production: the DSH development
  // prompt (harness-dev-context, ui-deliverables) beside a section a team turn keeps.
  const prompt = (ctx as unknown as { systemPrompt: {
    section(s: { name: string; order: number; text: string; interpolate?: boolean }): () => void
    context(c: { name: string; order: number; text: string; interpolate?: boolean }): () => void
  } }).systemPrompt
  prompt.section({ name: 'harness:source', order: 1000, text: 'DEV-SECTION-SOURCE', interpolate: false })
  prompt.section({ name: 'app:web-surface', order: 1001, text: 'DEV-SECTION-WEB', interpolate: false })
  prompt.section({ name: 'ui:deliverable-file-references', order: 1002, text: 'DEV-SECTION-FILES', interpolate: false })
  prompt.section({ name: 'team:kept', order: 1003, text: 'KEPT-SECTION', interpolate: false })
  prompt.context({ name: 'harness:source', order: 10, text: 'DEV-CONTEXT-CHECKOUT', interpolate: false })
  prompt.context({ name: 'app:web-surface', order: 11, text: 'DEV-CONTEXT-URL', interpolate: false })
  prompt.context({ name: 'team:cwd', order: 12, text: 'KEPT-CONTEXT', interpolate: false })
  if (when === 'before') scope(ctx, undefined)
  const handle = await ctx.agents.create({
    sessionId: SessionId('trn_1'),
    agentOptions: { provider: 'mock', model: 'mock' },
    setup: async (agentCtx: Context) => {
      await ctx.agentPresets.mount(agentCtx, 'team')
      if (when === 'setup') scope(ctx, agentCtx)
    },
  })
  return { ctx, adapter, parent: handle.agent }
}

/** @param parent - the delegating agent. @returns the child's run, as the workflow engine starts it. */
async function child(parent: Agent) {
  const run = await startPreparedActivation({
    label: 'mndt-turn child', prompt: [{ type: 'text', text: 'bonjour' }], parent, signal: new AbortController().signal,
  }, {})
  await run.result
  return run
}

/** @param adapter - the mock model. @returns the tools offered on each request, and every tool result the model read. */
function seenBy(adapter: MockAdapter) {
  const offered = adapter.requests.map(request => (request.tools ?? []).map(tool => tool.name).sort())
  const results = JSON.stringify(adapter.requests.at(-1)?.messages ?? [])
  return { offered, results }
}

describe('a team run\'s agents get no DSH development prompt; anyone else keeps it', () => {
  const DEV = ['DEV-SECTION-SOURCE', 'DEV-SECTION-WEB', 'DEV-SECTION-FILES', 'DEV-CONTEXT-CHECKOUT', 'DEV-CONTEXT-URL']

  it('the run\'s lineage, child included: the development sections and contexts are left out, the rest kept', async () => {
    const { adapter, parent } = await host((ctx) => { scopeToolPolicy(ctx as unknown as PolicyHostLike, 'trn_1', channelPolicy(['qonto'], OPEN)) }, 'before')
    const run = await child(parent)
    expect(adapter.requests.length).toBeGreaterThan(0)
    for (const request of adapter.requests) {
      const sent = JSON.stringify(request)
      for (const mark of DEV) expect(sent).not.toContain(mark)
      expect(sent).toContain('KEPT-SECTION')
      expect(sent).toContain('KEPT-CONTEXT')
    }
    await run.dispose()
  })

  it('outside every run (the owner\'s shell): the same prompt, whole', async () => {
    // A policy scoped to another session: this agent is not of its lineage.
    const { adapter, parent } = await host((ctx) => { scopeToolPolicy(ctx as unknown as PolicyHostLike, 'trn_other', channelPolicy(['qonto'], OPEN)) }, 'before')
    const run = await child(parent)
    const sent = JSON.stringify(adapter.requests[0])
    for (const mark of [...DEV, 'KEPT-SECTION', 'KEPT-CONTEXT']) expect(sent).toContain(mark)
    await run.dispose()
  })
})

describe('the tool policy reaches the agent that calls the model', () => {
  it('scoped to the run\'s session lineage: the child sees and runs only what the channel allows', async () => {
    const { adapter, parent } = await host((ctx) => { scopeToolPolicy(ctx as unknown as PolicyHostLike, 'trn_1', channelPolicy(['qonto'], OPEN)) }, 'before')
    const run = await child(parent)
    const { offered, results } = seenBy(adapter)
    for (const tools of offered) expect(tools).toEqual(['mcp__approvals__request_approval', 'mcp__qonto__list_transactions'])
    expect(ran()).toEqual(['mcp__qonto__list_transactions'])
    // Both refusals read the same: the host's sentence, which the agent can repeat.
    expect(results.split(ACTION_CLOSED).length - 1).toBe(2)
    await run.dispose()
  })

  it('a call that names no agent is refused while a run is on, and the refusal reads as an error', async () => {
    let stop = (): void => undefined
    const { ctx } = await host((scoped) => {
      stop = scopeToolPolicy(scoped as unknown as PolicyHostLike, 'trn_1', channelPolicy(['qonto'], OPEN))
    }, 'before')
    // Registered for every agent, as a connector's tools are: only the guard stands in the way.
    const { tools } = ctx as unknown as {
      tools: { register(tool: never): unknown; execute(input: never): Promise<{ isError?: boolean }> }
    }
    tools.register({
      name: 'mcp__qonto__get_balance', description: 'x', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }] },
      execute: async () => { ran().push('mcp__qonto__get_balance'); return 'ran' },
    } as never)
    const call = () => tools.execute({ name: 'mcp__qonto__get_balance', arguments: {}, callId: 'c' as never, signal: new AbortController().signal } as never)
    const refused = await call()
    expect(ran()).toEqual([])
    expect(refused).toMatchObject({ isError: true, error: { message: ACTION_CLOSED } })
    // The witness: the same call runs once the run's guard is gone.
    stop()
    expect((await call()).isError).toBeFalsy()
    expect(ran()).toEqual(['mcp__qonto__get_balance'])
  })

  it('the differential: a restriction and a guard set on the parent alone never reach the child', async () => {
    const policy = channelPolicy(['qonto'], OPEN)
    const { adapter, parent } = await host((_ctx, parentCtx) => {
      // The first version of #63: restrict and guard on the turn's own agent.
      const tools = (parentCtx as unknown as { tools: ScopedToolsLike }).tools
      tools.restrict({ allow: tools.schemas().map(tool => tool.name).filter(name => toolRefusal(name, policy) === undefined) })
      tools.guard(execution => toolRefusal(execution.name, policy))
    }, 'setup')
    const run = await child(parent)
    const { offered } = seenBy(adapter)
    expect(offered[0]).toEqual([...TOOLS].sort())
    expect(ran()).toEqual(['bash', 'mcp__dolibarr__get_invoices', 'mcp__qonto__list_transactions'])
    await run.dispose()
  })
})

describe('a team run\'s agents are offered their tools in one order, on the real engine', () => {
  // Where the engine's own order (by name, code unit) and ours (by server, then
  // by name) differ: « qonto-pro » sorts before « qonto » by name, after it by server.
  const NAMES = ['mcp__qonto-pro__list_accounts', 'mcp__qonto__list_transactions', 'mcp__approvals__request_approval', 'mcp__qonto__get_balance']
  const SORTED = ['mcp__approvals__request_approval', 'mcp__qonto__get_balance', 'mcp__qonto__list_transactions', 'mcp__qonto-pro__list_accounts']

  it('the assembly the engine sends carries the tools, sorted by toolOrder, whatever order they were registered in', async () => {
    expect([...NAMES].sort((a, b) => toolOrder({ name: a }, { name: b }))).toEqual(SORTED)
    // The engine alone would send them by name: our order is the one that reaches the model.
    expect([...NAMES].sort()).not.toEqual(SORTED)
    const sent: string[][] = []
    for (const registered of [NAMES, [...NAMES].reverse()]) {
      const { adapter, parent } = await host((ctx) => {
        scopeToolPolicy(ctx as unknown as PolicyHostLike, 'trn_1', channelPolicy(['qonto', 'qonto-pro'], OPEN))
      }, 'before', registered)
      const run = await child(parent)
      expect(adapter.requests.length).toBeGreaterThan(0)
      for (const request of adapter.requests) sent.push((request.tools ?? []).map(tool => tool.name))
      await run.dispose()
    }
    for (const names of sent) expect(names).toEqual(SORTED)
  })
})
