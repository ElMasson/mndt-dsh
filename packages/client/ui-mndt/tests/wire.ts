/**
 * The wire, for the client's HTTP tests (C, 09/12): a real `node:http` server on 127.0.0.1 that
 * records each request (method, path, body), a `fetch` that reaches it over a socket (to put in
 * place with `vi.stubGlobal('fetch', …)`), and the faces the page receives from the real plugin
 * (`apply` of index.ts), not from a face built by the test. Shared as is by the lots B1 to B7.
 */
import { Buffer } from 'node:buffer'
import { createServer, request } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/client/index.ts'
import type { ChatFace } from '../src/client/chat.ts'
import type { MndtFace } from '../src/client/face.ts'

/** One request as it reached the server. */
export interface WireRequest {
  readonly method: string
  /** The path and query, as sent (`/mndt-api/...`). */
  readonly path: string
  /** The JSON body, parsed; the raw text when it is not JSON; undefined when empty. */
  readonly body: unknown
}

/** What the server answers. */
export interface WireAnswer {
  readonly status: number
  readonly body: unknown
}

/** @param seen - a request. @returns its answer, or undefined for a 404 `not-found`. */
export type WireRoute = (seen: WireRequest) => WireAnswer | undefined

/** The open server. */
export interface Wire {
  /** Every request received, in order (the health probe included). */
  readonly requests: WireRequest[]
  /** A `fetch` over the socket, for `vi.stubGlobal('fetch', wire.fetch)`. */
  readonly fetch: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>
  /** @param method - the method. @param path - the path. @returns the requests that match both. */
  readonly sent: (method: string, path: string) => readonly WireRequest[]
  readonly close: () => Promise<void>
}

/** @param raw - a body as received. @returns it parsed, as text when not JSON, or undefined. */
function parsed(raw: string): unknown {
  if (raw === '') return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

/**
 * Open the server. `/mndt-api/health` answers 200 (the product API is served); everything else
 * goes to `route`, and a 404 `not-found` when it has no answer.
 * @param route - the answers. @returns the open wire.
 */
export async function openWire(route: WireRoute): Promise<Wire> {
  const requests: WireRequest[] = []
  const answer = async (
    incoming: IncomingMessage,
    outgoing: ServerResponse,
  ): Promise<void> => {
    const chunks: Buffer[] = []
    for await (const chunk of incoming)
      chunks.push(Buffer.from(chunk as Uint8Array))
    const seen: WireRequest = {
      method: incoming.method ?? 'GET',
      path: incoming.url ?? '',
      body: parsed(Buffer.concat(chunks).toString('utf8')),
    }
    requests.push(seen)
    const out =
      seen.path === '/mndt-api/health'
        ? { status: 200, body: { ok: true } }
        : (route(seen) ?? {
          status: 404,
          body: { error: 'no route', code: 'not-found' },
        })
    outgoing.writeHead(out.status, { 'content-type': 'application/json' })
    outgoing.end(JSON.stringify(out.body))
  }
  const server = createServer((incoming, outgoing) => {
    void answer(incoming, outgoing)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  const wireFetch = (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      const path =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? `${input.pathname}${input.search}`
            : input.url
      const payload = typeof init?.body === 'string' ? init.body : undefined
      const sending = request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: init?.method ?? 'GET',
          headers:
            payload === undefined
              ? {}
              : {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              },
        },
        (response) => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => {
            chunks.push(chunk)
          })
          response.on('end', () => {
            resolve(
              new Response(Buffer.concat(chunks).toString('utf8'), {
                status: response.statusCode ?? 500,
                headers: { 'content-type': 'application/json' },
              }),
            )
          })
        },
      )
      sending.on('error', reject)
      init?.signal?.addEventListener('abort', () => {
        sending.destroy(new Error('aborted'))
      })
      if (payload !== undefined) sending.write(payload)
      sending.end()
    })
  return {
    requests,
    fetch: wireFetch,
    sent: (method, path) =>
      requests.filter(seen => seen.method === method && seen.path === path),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      }),
  }
}

/**
 * Install the real plugin (`apply` of index.ts) on a bench context and read what the page receives.
 * `fetch` must already reach the wire.
 * @returns the face and the channel face the page is given.
 */
export function pluginFaces(): {
  readonly api: MndtFace
  readonly chat: ChatFace
} {
  const ctx = new Context()
  const registrations: {
    readonly inject?: () => { readonly api: MndtFace; readonly chat: ChatFace }
  }[] = []
  Object.defineProperty(ctx, 'layout', {
    value: {
      selectPanel: () => undefined,
      panelInfo: {
        getSnapshot: () => ({ activePanelId: null }),
        subscribe: () => () => undefined,
      },
    },
  })
  Object.defineProperty(ctx, 'get', { value: () => undefined })
  // The plugin's effects (its stylesheets among them) are undone once the faces are read: jsdom
  // does not evaluate media queries, so the team sheet's narrow rules would hide the rail.
  const disposers: (() => void)[] = []
  Object.defineProperty(ctx, 'effect', {
    value: (run: () => unknown) => {
      const dispose = run()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
      return () => undefined
    },
  })
  ctx.provide('locale', {
    register: () => () => undefined,
    addLanguage: () => () => undefined,
    bind: () => (key: string) => key,
  } as never)
  ctx.provide('slots', {
    inject: (_name: string, callback: () => unknown) => {
      callback()
      return () => undefined
    },
    register: (options: {
      readonly inject?: () => {
        readonly api: MndtFace
        readonly chat: ChatFace
      }
    }) => {
      registrations.push(options)
      return () => undefined
    },
  } as never)
  apply(ctx)
  const injected = registrations[0]?.inject?.()
  if (injected === undefined) throw new Error('the plugin registered no page')
  for (const dispose of disposers) dispose()
  return { api: injected.api, chat: injected.chat }
}
