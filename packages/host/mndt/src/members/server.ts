/**
 * The members service's process: `node src/members/server.ts` in the workbench
 * image (its NODE_OPTIONS strip the types), as the proxy's user, on the proxy's
 * network only. Everything it needs comes from its environment:
 * - MEMBERS_GRANTS_FILE: grants.json, in the members' folder;
 * - MEMBERS_LIST_FILE: the proxy's list, in its sign-in folder;
 * - MEMBERS_EMAIL_DOMAINS: the space's mail domains, comma-separated;
 * - MEMBERS_OWNER: the instance's owner;
 * - MEMBERS_KEY_FILE: the key shared with the gateway;
 * - PORT: 8090 by default.
 * At start the list is put in step with the table, before anything is served.
 * @module
 */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createMembersService, MAX_MEMBERS_BODY } from './service.ts'

/** @param name - a variable. @returns its value, or the process ends saying which is missing. */
function required(name: string): string {
  const value = process.env[name] ?? ''
  if (value.trim() === '') {
    process.stderr.write(`mndt members: ${name} is not set; nothing is served\n`)
    process.exit(1)
  }
  return value.trim()
}

const keyFile = required('MEMBERS_KEY_FILE')
let key = ''
try {
  key = readFileSync(keyFile, 'utf8').trim()
} catch (error) {
  process.stderr.write(`mndt members: the key ${keyFile} cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'}); nothing is served\n`)
  process.exit(1)
}
if (key.length < 32) {
  process.stderr.write(`mndt members: the key ${keyFile} is shorter than 32 characters; nothing is served\n`)
  process.exit(1)
}

const service = createMembersService({
  grantsFile: required('MEMBERS_GRANTS_FILE'),
  listFile: required('MEMBERS_LIST_FILE'),
  emailDomains: required('MEMBERS_EMAIL_DOMAINS').split(','),
  owner: required('MEMBERS_OWNER'),
  key,
})

const state = await service.reconcile()
process.stderr.write(`mndt members: started, the sign-in list ${state.state === 'in-step' ? 'is in step with the role table' : `is not in step (${state.state})`}\n`)

const server = createServer((req, res) => {
  const answer = (status: number, body: unknown): void => {
    if (res.headersSent || res.destroyed) return
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  const path = new URL(req.url ?? '/', 'http://members').pathname
  if (req.method === 'GET' && path === '/health') {
    answer(200, { ok: true })
    return
  }
  if (Number(req.headers['content-length'] ?? 0) > MAX_MEMBERS_BODY) {
    answer(413, { code: 'too-large', error: 'the request is too large' })
    req.destroy()
    return
  }
  const chunks: Buffer[] = []
  let size = 0
  req.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > MAX_MEMBERS_BODY) {
      answer(413, { code: 'too-large', error: 'the request is too large' })
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('error', () => undefined)
  req.on('end', () => {
    if (size > MAX_MEMBERS_BODY) return
    const headers: Record<string, string | undefined> = {}
    for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value[0] : value
    void service.handle({ method: req.method ?? '', path, headers, body: Buffer.concat(chunks) })
      .then((result) => { answer(result.status, result.body) })
      .catch((error: unknown) => {
        process.stderr.write(`mndt members: unexpected failure (${error instanceof Error ? error.name : 'error'})\n`)
        answer(500, { code: 'internal', error: 'the members service failed: read the members again to see what holds' })
      })
  })
})
server.listen(Number(process.env.PORT ?? 8090), '0.0.0.0')
const stop = (): void => {
  service.close()
  server.close()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
