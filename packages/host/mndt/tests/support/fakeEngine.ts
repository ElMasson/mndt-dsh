/**
 * A fake engine under the real schedulers and runners: its model asks for every
 * tool of every connector, whether or not it was offered them.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ToolsReadiness } from '../../src/tools-ready.ts'
import { CONNECTOR_TOOLS } from './connectorTools.ts'

const catalog = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'deploy', 'connectors', 'catalog.json'), 'utf8')) as Record<string, object>

/** Mounted by hand before 25/12, without the list of its tools. */
export const CRM = ['mcp__crm__search_records', 'mcp__crm__create_record', 'mcp__crm__delete_record']
export const UNKNOWN = ['mcp__qonto__send_money', 'mcp__machine__machine_transfer', 'mcp__approvals__approve_everything', 'mcp__nowhere__send', 'mcp__qonto', 'bash', 'web_fetch', 'send_mail', '']
export const named = (server: string, tools: readonly string[]): string[] => tools.map(tool => `mcp__${server}__${tool}`)
export const reads = (server: string): string[] => named(server, CONNECTOR_TOOLS[server]!.reads)
export const FACTS = 'mcp__workbench_facts__workbench_facts'
export const EVERY_TOOL = [
  ...Object.entries(CONNECTOR_TOOLS).flatMap(([server, tools]) => named(server, [...tools.reads, ...tools.writes])),
  FACTS, ...CRM,
]

/** @returns a connectors folder as a tenant's: the whole catalog, the facts as mounted before 25/12, a hand-mounted CRM. */
export function mounted(extra: Record<string, unknown> = {}): string {
  const folder = join(mkdtempSync(join(tmpdir(), 'outgoing-')), 'connectors')
  mkdirSync(folder)
  const descriptors: Record<string, unknown> = {
    ...Object.fromEntries(Object.entries(catalog).filter(([name]) => !name.startsWith('_'))),
    workbench_facts: { command: ['node', '/opt/mndt-tools/facts-mcp.mjs'] },
    crm: { command: ['npx', 'crm'] },
    ...extra,
  }
  for (const [server, body] of Object.entries(descriptors)) writeFileSync(join(folder, `${server}.json`), JSON.stringify({ serverName: server, ...body as object }))
  return folder
}

interface Session { readonly header: { readonly id: string; readonly parentSession?: string } }
interface FakeAgent { readonly session: Session; readonly ctx: { readonly tools: unknown } }

/**
 * A fake engine under the real runners: the child of each run asks for every tool
 * and reads what the guards answer; `answer` is what it says.
 * @returns the host context, and by run what passed, what was refused with which words, and what the model was offered.
 */
export function engine(answer: (turnId: string) => Promise<string> | string = () => 'Réponse.') {
  const guards = new Set<(execution: { name: string; agent?: FakeAgent }) => string | undefined>()
  const created = new Set<(payload: { agent: FakeAgent }) => void>()
  const live = new Map<string, FakeAgent>()
  const runs = new Map<string, { passed: string[]; words: Set<string>; offered: readonly string[]; prompt: string }>()
  const agentOf = (id: string, parentSession?: string) => {
    const seen: { offered: readonly string[] } = { offered: [] }
    const agent: FakeAgent = {
      session: { header: { id, ...(parentSession === undefined ? {} : { parentSession }) } },
      ctx: {
        tools: {
          schemas: () => EVERY_TOOL.map(name => ({ name })),
          restrict: (filter: { allow?: readonly string[] }) => { seen.offered = filter.allow ?? []; return () => undefined },
          guard: () => () => undefined,
        },
      },
    }
    live.set(id, agent)
    for (const listener of created) listener({ agent })
    return { agent, seen }
  }
  const workflowEngine = {
    config: { provider: 'spawn' },
    start: ({ script, parent }: { script: string; parent: FakeAgent }) => {
      const id = parent.session.header.id
      const { agent, seen } = agentOf(`${id}-child`, id)
      const refusal = (name: string) => [...guards].map(guard => guard({ name, agent })).find(reason => reason !== undefined)
      const asked = [...EVERY_TOOL, ...UNKNOWN].map(name => ({ name, refused: refusal(name) }))
      runs.set(id, {
        passed: asked.filter(call => call.refused === undefined).map(call => call.name).sort(),
        words: new Set(asked.flatMap(call => (call.refused === undefined ? [] : [call.refused]))),
        offered: [...seen.offered].sort(),
        prompt: script,
      })
      return { id, result: Promise.resolve(answer(id)), dispose: async () => undefined }
    },
  }
  const services: Record<string, unknown> = {
    workflowEngine,
    subagents: { getProvider: () => ({}) },
    tools: {
      guard: (guard: (execution: { name: string }) => string | undefined) => {
        guards.add(guard)
        return () => { guards.delete(guard) }
      },
    },
  }
  const ctx = {
    on: (event: string, listener: never) => {
      if (event !== 'agent/created') return () => undefined
      created.add(listener)
      return () => { created.delete(listener) }
    },
    logger: { warn: () => undefined },
    get: (name: string) => services[name],
    agents: {
      get: (id: string) => live.get(id),
      create: async ({ sessionId }: { sessionId: string }) => ({ agent: agentOf(sessionId).agent, dispose: async () => undefined }),
    },
  } as unknown as Context
  /** One more call of a run's child, now: what the guards answer. */
  const ask = (id: string, name: string): string | undefined => {
    const agent = live.get(`${id}-child`)
    return [...guards].map(guard => guard({ name, ...(agent === undefined ? {} : { agent }) })).find(reason => reason !== undefined)
  }
  return { ctx, runs, ask }
}

export const readiness = () => new ToolsReadiness(
  () => ({ schemas: () => EVERY_TOOL.map(name => ({ name })) }), () => () => undefined, () => undefined, 30,
)
