/**
 * The bench's favicon check (coordination, 23/12): it reads the team page at « / » as a member who is
 * not the owner, fetches each /team-assets/mndt-icon-*.png it declares, and is OK only for the four
 * icons served as PNG. It must be able to fail: each fault below turns it KO.
 */
import { execFile } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const checks = fileURLToPath(new URL('../deploy/rehearsal/checks.sh', import.meta.url))
const run = promisify(execFile)
const member = 'smarion@datanalysis.re'
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0])
const stops: (() => void)[] = []
afterEach(() => { for (const stop of stops.splice(0)) stop() })

/** A page and its icons, as a fault may serve them. */
interface Fault {
  readonly sizes?: readonly number[]
  readonly type?: string
  readonly empty?: number
  readonly missing?: number
  readonly ownerOnly?: boolean
}

/** @returns the base URL of a gateway stand-in, and the e-mails it was asked for. */
async function site(fault: Fault = {}): Promise<{ base: string; asked: string[] }> {
  const asked: string[] = []
  const sizes = fault.sizes ?? [16, 32, 48, 180]
  const server = createServer((req, res) => {
    const who = String(req.headers['x-forwarded-email'] ?? '')
    asked.push(who)
    if (fault.ownerOnly === true && who !== 'duke@datanalysis.re') { res.writeHead(404); res.end(); return }
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(`<!doctype html><title>mndt</title>${sizes.map(s => `<link rel="icon" href="/team-assets/mndt-icon-${s}.png" />`).join('')}`)
      return
    }
    const size = Number(/mndt-icon-(\d+)\.png$/u.exec(req.url ?? '')?.[1])
    if (!sizes.includes(size) || size === fault.missing) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': fault.type ?? 'image/png' })
    res.end(size === fault.empty ? Buffer.alloc(0) : PNG)
  })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', () => { done() }) })
  stops.push(() => { server.closeAllConnections(); server.close() })
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked }
}

/** @returns the line team_favicon_check prints and its exit status. */
async function verdict(base: string): Promise<{ line: string; status: number }> {
  const work = mkdtempSync(join(tmpdir(), 'favicon-check-'))
  try {
    const { stdout } = await run('bash', ['-c', '. "$0"; team_favicon_check "$@"', checks, base, member, work])
    return { line: stdout.trim(), status: 0 }
  } catch (error) {
    const failed = error as { stdout: string; code: number }
    return { line: failed.stdout.trim(), status: failed.code }
  }
}

describe('team-favicon: the mndt icon on the page a member opens', () => {
  it('OK for the four icons served as PNG, read as the member', async () => {
    const { base, asked } = await site()
    const answer = await verdict(base)
    expect(answer).toEqual({ line: 'OK  team-favicon   4 icons served under /team-assets/ to a member (16, 32, 48, 180 px)', status: 0 })
    expect(new Set(asked)).toEqual(new Set([member]))
  })

  for (const [name, fault] of [
    ['an icon not declared', { sizes: [16, 32, 48] }],
    ['an icon not served', { missing: 32 }],
    ['an icon of another type', { type: 'text/html' }],
    ['an empty icon', { empty: 180 }],
    ['a page given to the owner alone', { ownerOnly: true }],
  ] as const) {
    it(`KO for ${name}`, async () => {
      const { base } = await site(fault)
      const answer = await verdict(base)
      expect(answer.status).toBe(1)
      expect(answer.line).toMatch(/^KO {2}team-favicon {3}\d\/4 icons served to a member/u)
    })
  }
})
