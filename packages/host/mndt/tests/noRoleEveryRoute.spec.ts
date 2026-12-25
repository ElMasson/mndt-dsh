/**
 * On a team instance, a person the sign-on proxy proved but the role table does
 * not name is served nothing but who they are: every route of the API answers
 * 403 `no-role`, /me, /org and the page's static files aside. The routes are
 * read from api.ts itself, so a route added later is covered without a change here.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryStore, WorkbenchService } from '../src/core/index.ts'
import { createMndtApi } from '../src/api.ts'

const owner = 'duke@datanalysis.re'
const stranger = 'stranger@datanalysis.re'
const SECRET = 'gateway-secret-for-tests'
const as = (who: string) => ({ 'x-forwarded-email': who, 'x-mndt-gateway': SECRET })

/** @returns one concrete path for each route api.ts names: its literals, its prefixes, its patterns. */
function routesOfTheApi(): string[] {
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'api.ts'), 'utf8')
  const literals = [...source.matchAll(/path === '(\/[^']*)'/g)].map(match => match[1] ?? '')
  const prefixes = [...source.matchAll(/path\.startsWith\('(\/[^']*)'\)/g)].map(match => `${match[1] ?? ''}x/y`)
  const patterns = [...source.matchAll(/\/\^(\\\/[^\s$]*)\$\//g)].map(match => (match[1] ?? '')
    .replace(/\(\?:[^()]*(\([^()]*\))?[^()]*\)\?/g, '')
    .replace(/\(\[\^\/\]\+\)|\[\^\/\]\+/g, 'x')
    .replace(/\(([a-z-]+)\|[^)]*\)/g, '$1')
    .replaceAll('\\/', '/'))
  // Every pattern became a path: a new shape of pattern fails here rather than going unchecked.
  expect(patterns.filter(path => !/^[a-z0-9/_-]+$/i.test(path))).toEqual([])
  expect(patterns.length).toBeGreaterThan(10)
  return [...new Set([...literals, ...prefixes, ...patterns, '/channels/x/messages', '/no-such-route'])]
}

describe('a proven person without a role, on a team instance', () => {
  const api = createMndtApi({
    service: new WorkbenchService({ store: new MemoryStore() }),
    runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
    identity: { proxyUserHeader: 'x-forwarded-email', gatewaySecret: SECRET },
    grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }] }) },
  })
  const open = new Set(['/health', '/me', '/org'])

  it('is refused 403 no-role on every route, whatever the method', async () => {
    const routes = routesOfTheApi()
    expect(routes.length).toBeGreaterThan(60)
    for (const path of routes) {
      if (open.has(path) || path === '/team' || path.startsWith('/team/')) continue
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const answer = await api({ method, path, headers: as(stranger), body: '{}' })
        expect([answer.status, (answer.body as { code?: string }).code], `${method} ${path}`).toEqual([403, 'no-role'])
      }
    }
  })

  it('still learns who they are (/me, /org), and the owner is served', async () => {
    expect((await api({ method: 'GET', path: '/me', headers: as(stranger) })).body).toMatchObject({ you: stranger })
    expect((await api({ method: 'GET', path: '/org', headers: as(stranger) })).status).toBe(200)
    expect((await api({ method: 'GET', path: '/members', headers: as(owner) })).status).toBe(200)
  })
})
