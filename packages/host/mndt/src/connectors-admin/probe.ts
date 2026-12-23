/**
 * Asking a remote MCP server for its tools (`tools/list`, Streamable HTTP), and nothing else.
 *
 * Every request connects to an address host-guard.ts has just checked, for that request:
 * the socket goes to the address, the name only serves TLS and the Host header. A
 * redirect is never followed (it could lead inside, or carry the key elsewhere): it is a
 * failure, said. What the server says is bounded in time and size, and never reaches the
 * operator's log nor a refusal: only a category does.
 */
import { createHash } from 'node:crypto'
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { BlockList } from 'node:net'
import { isIP } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { hostOf, publicAddressOf, systemResolve } from './host-guard.ts'
import type { Resolve } from './host-guard.ts'
import { ConnectorRefusal } from './types.ts'
import type { ProbeFailure } from './types.ts'

/** One tool as a server lists it. */
export interface ListedTool {
  readonly name: string
  readonly description: string
  /** What the server says of its effects; its own claim, shown to the model as such. */
  readonly annotations?: Readonly<Record<string, unknown>>
  /** Fingerprint of its whole definition. */
  readonly digest: string
}

/** What a probe gave: the tools kept, and how many were set aside (a name the proxy could not carry, a name twice). */
export interface ProbeResult {
  readonly tools: readonly ListedTool[]
  readonly ignored: number
}

/** What a probe is asked. */
export interface ProbeRequest {
  readonly url: string
  /** The header that authenticates, when there is one. */
  readonly header?: { readonly name: string; readonly value: string }
  /** The secret itself: an answer that carries it is refused whole. */
  readonly secret?: string
}

/** Lists a server's tools. The host's own is {@link mcpProbe}; tests give another. */
export type ToolsProbe = (request: ProbeRequest) => Promise<ProbeResult>

/** Opens one request (node's https.request). */
export type Dial = (
  options: RequestOptions & { readonly servername?: string; readonly rejectUnauthorized?: boolean },
  answer: (response: IncomingMessage) => void,
) => ClientRequest

const PROBE_TIMEOUT_MS = 20_000
const MAX_ANSWER_BYTES = 2 * 1024 * 1024
/** The most tools kept, and pages read. */
export const MAX_TOOLS = 200
const MAX_PAGES = 10
const MAX_DESCRIPTION = 1000
const MAX_TITLE = 200
const PROTOCOL = '2025-06-18'
/**
 * A tool's name as the connectors' proxy lists it (render-connectors.py PATTERN): no comma,
 * and never a final `*`, which the proxy would read as a prefix opening other tools.
 */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/

/** @param reason - why. @returns the refusal. */
const failed = (reason: ProbeFailure): ConnectorRefusal => new ConnectorRefusal('probe-failed', reason)

type Json = Readonly<Record<string, unknown>>

/** @param value - anything. @returns it as an object, or undefined. */
function objectOf(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined
}

/** @param text - JSON, maybe. @param id - a request's id. @returns the answer to that request, when the text is one. */
function answerTo(text: string, id: number): Json | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  return (Array.isArray(parsed) ? parsed : [parsed]).map(objectOf)
    .find(message => message?.id === id && (message.result !== undefined || message.error !== undefined))
}

/** One answer of the server: its session, and the message answering the request (none for a notification). */
interface Answer {
  readonly session?: string
  readonly message?: Json
}

/**
 * @param dial - opens the request. @param options - its options. @param body - its JSON-RPC message.
 * @param id - the id awaited, or undefined for a notification. @param signal - the probe's deadline.
 * @returns the server's answer.
 */
function exchange(dial: Dial, options: RequestOptions, body: string, id: number | undefined, signal: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = dial({ ...options, signal }, (response) => {
      const status = response.statusCode ?? 0
      const refuse = (reason: ProbeFailure): void => { reject(failed(reason)); response.destroy() }
      response.on('error', () => { reject(failed(signal.aborted ? 'timeout' : 'unreachable')) })
      if (status >= 300 && status < 400) { refuse('redirected'); return }
      if (status === 401 || status === 403) { refuse('unauthorized'); return }
      if (status >= 500) { refuse('unreachable'); return }
      if (status < 200 || status > 299) { refuse('not-mcp'); return }
      const session = response.headers['mcp-session-id']
      const done = (message?: Json): void => {
        resolve({ ...(typeof session === 'string' ? { session } : {}), ...(message === undefined ? {} : { message }) })
        response.destroy()
      }
      if (id === undefined) { done(); return }
      const stream = (response.headers['content-type'] ?? '').startsWith('text/event-stream')
      const decoder = new StringDecoder('utf8')
      let text = ''
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_ANSWER_BYTES) { refuse('not-mcp'); return }
        text += decoder.write(chunk)
        if (!stream || !chunk.includes('\n')) return
        // A stream may stay open after the answer: read event by event, left at the awaited one.
        const events = text.replaceAll('\r\n', '\n').split('\n\n')
        text = events.pop() ?? ''
        for (const event of events) {
          const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice('data:'.length).trimStart()).join('\n')
          const message = answerTo(data, id)
          if (message !== undefined) { done(message); return }
        }
      })
      response.on('end', () => {
        const message = stream ? undefined : answerTo(text, id)
        if (message === undefined) refuse('not-mcp')
        else done(message)
      })
    })
    request.on('error', () => { reject(failed(signal.aborted ? 'timeout' : 'unreachable')) })
    request.end(body)
  })
}

/** @param tool - a tool, as listed. @returns the fingerprint of what an admin decides on. */
function digestOf(tool: Json): string {
  return createHash('sha256').update(JSON.stringify([tool.name, tool.description ?? null, tool.inputSchema ?? null, tool.annotations ?? null])).digest('hex')
}

/**
 * @param value - a tool's annotations. @returns the protocol's own fields alone, or undefined
 * when there is none: anything else the server wrote there reaches neither the model nor the screen.
 */
function knownAnnotations(value: unknown): Json | undefined {
  const given = objectOf(value)
  const known: Record<string, unknown> = {}
  for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
    if (typeof given?.[hint] === 'boolean') known[hint] = given[hint]
  }
  if (typeof given?.title === 'string') known.title = given.title.slice(0, MAX_TITLE)
  return Object.keys(known).length === 0 ? undefined : known
}

/** @param text - a description. @returns it, cut where it is too long: the cut is shown, never silent. */
function shortened(text: string): string {
  return text.length <= MAX_DESCRIPTION ? text : `${text.slice(0, MAX_DESCRIPTION - 1)}…`
}

/** @param listed - what the server listed. @returns the tools that can be decided on, and how many cannot. */
function keptTools(listed: readonly unknown[]): ProbeResult {
  const tools = listed.map(objectOf)
  const times = new Map<unknown, number>()
  for (const tool of tools) times.set(tool?.name, (times.get(tool?.name) ?? 0) + 1)
  const kept = tools.filter((tool): tool is Json & { readonly name: string } =>
    typeof tool?.name === 'string' && TOOL_NAME.test(tool.name) && times.get(tool.name) === 1).slice(0, MAX_TOOLS)
  return {
    tools: kept.map((tool) => {
      const annotations = knownAnnotations(tool.annotations)
      return {
        name: tool.name,
        description: shortened(typeof tool.description === 'string' ? tool.description : ''),
        ...(annotations === undefined ? {} : { annotations }),
        digest: digestOf(tool),
      }
    }),
    ignored: listed.length - kept.length,
  }
}

/**
 * The host's probe.
 * @param options - the instance's own addresses, refused; the resolver, the request and the deadline (tests).
 * @returns the probe.
 */
export function mcpProbe(options: {
  readonly denied?: BlockList
  readonly resolve?: Resolve
  readonly dial?: Dial
  readonly timeoutMs?: number
} = {}): ToolsProbe {
  const resolve = options.resolve ?? systemResolve
  const dial: Dial = options.dial ?? httpsRequest
  return async ({ url, header, secret }) => {
    const target = new URL(url)
    if (target.protocol !== 'https:') throw new ConnectorRefusal('invalid-url')
    const host = hostOf(url)
    const signal = AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS)
    const expired = new Promise<never>((_resolve, reject) => { signal.addEventListener('abort', () => { reject(failed('timeout')) }, { once: true }) })
    let session: string | undefined
    let next = 1
    const send = async (method: string, params: Json | undefined, awaited: boolean): Promise<Json | undefined> => {
      // Resolved and checked for each request, and connected to by its address.
      const address = await Promise.race([publicAddressOf(host, resolve, options.denied), expired])
      const id = awaited ? next++ : undefined
      const body = JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) })
      const answer = await exchange(dial, {
        host: address,
        port: 443,
        method: 'POST',
        path: target.pathname,
        // Its own connection each time: none is reused from a pool opened under another check.
        agent: false,
        // Said here, so that no variable of the environment turns the check off.
        rejectUnauthorized: true,
        ...(isIP(host) === 0 ? { servername: host } : {}),
        headers: {
          host: target.host,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          accept: 'application/json, text/event-stream',
          'user-agent': 'mndt',
          ...(method === 'initialize' ? {} : { 'mcp-protocol-version': PROTOCOL }),
          ...(session === undefined ? {} : { 'mcp-session-id': session }),
          ...(header === undefined ? {} : { [header.name]: header.value }),
        },
      } as RequestOptions, body, id, signal)
      session ??= answer.session
      return answer.message
    }
    const listed: unknown[] = []
    const work = async (): Promise<void> => {
      const hello = await send('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'mndt', version: '1' } }, true)
      if (objectOf(hello?.result)?.protocolVersion === undefined) throw failed('not-mcp')
      await send('notifications/initialized', undefined, false)
      let cursor: string | undefined
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = objectOf((await send('tools/list', cursor === undefined ? {} : { cursor }, true))?.result)
        if (!Array.isArray(result?.tools)) throw failed('not-mcp')
        // One by one: a list spread as arguments overflows the stack.
        for (const tool of result.tools as unknown[]) listed.push(tool)
        if (typeof result.nextCursor !== 'string' || result.nextCursor === '' || listed.length >= MAX_TOOLS) return
        cursor = result.nextCursor
      }
    }
    await Promise.race([work(), expired])
    // A server that repeats the key it was given would put it in the answer and the model's prompt.
    // The whole key only: a part of it, or the key encoded or reversed, is not recognised (nothing
    // tells it from ordinary text). state.json is out of reach either way: it keeps tool names alone.
    if (secret !== undefined && JSON.stringify(listed).includes(JSON.stringify(secret).slice(1, -1))) throw failed('not-mcp')
    return keptTools(listed)
  }
}
