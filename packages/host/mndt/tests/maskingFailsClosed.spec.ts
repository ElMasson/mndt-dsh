/**
 * The masking of a pasted key fails closed (C on #207): whatever it throws, the message is
 * refused (503 vault-unavailable), never kept, and neither its text nor the error's (which
 * might quote it) is served or logged: one operator line names the error's kind alone.
 * A writer holding more connection files than the masking reads is refused the same way.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const failing = vi.hoisted(() => ({ on: false }))
vi.mock('../src/connections/mask.ts', async (original) => {
  const real = await original<typeof import('../src/connections/mask.ts')>()
  return {
    ...real,
    maskPastedKeys: (text: string, known?: readonly string[]) => {
      if (failing.on) throw new RangeError(`unforeseen, quoting the text: ${text}`)
      return real.maskPastedKeys(text, known)
    },
  }
})

const { MemoryStore, WorkbenchService } = await import('../src/core/index.ts')
const { createMndtApi } = await import('../src/api.ts')
const { ConnectionVault, MAX_KNOWN_KEYS } = await import('../src/connections/index.ts')
type Channel = import('../src/core/index.ts').Channel
type VaultKey = import('../src/connections/index.ts').VaultKey

const owner = 'duke@datanalysis.re'
const lea = 'lea@datanalysis.re'
const SECRET = 'datanalysis-1234:Zx9fakeQontoSecretKeyAbc0123456789'

describe('the masking fails closed', () => {
  let service: InstanceType<typeof WorkbenchService>
  let vault: InstanceType<typeof ConnectionVault>
  let channel: Channel
  let warned: string[]
  let call: (method: string, path: string, who: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>

  beforeEach(async () => {
    failing.on = false
    warned = []
    service = new WorkbenchService({ store: new MemoryStore() })
    const keys: VaultKey[] = [{ key: randomBytes(32), version: '1' }]
    vault = new ConnectionVault(mkdtempSync(join(tmpdir(), 'mndt-vault-')), () => keys)
    const api = createMndtApi({
      service,
      connections: { vault },
      runner: { run: async () => ({ title: 't', markdown: 'm', sources: [] }) },
      identity: { tokens: { owner: { user: owner }, lea: { user: lea } } },
      grants: { grants: async () => ({ ok: true, grants: [{ subject: owner, role: 'owner' }, { subject: lea, role: 'operator' }] }) },
      warn: (line: string) => { warned.push(line) },
    })
    call = async (method, path, who, body) => {
      const answer = await api({ method, path, authorization: `Bearer ${who}`, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: answer.status, body: (answer.body ?? {}) as Record<string, unknown> }
    }
    channel = (await call('POST', '/channels', 'owner', { name: 'finances', members: [lea] })).body.channel as Channel
  })

  it('an error of the masking: 503 vault-unavailable, nothing kept, neither the text nor the error served or logged', async () => {
    const before = (await service.messages(channel.id)).length
    failing.on = true
    const refused = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: `tiens ${SECRET}` })
    expect([refused.status, refused.body.code]).toEqual([503, 'vault-unavailable'])
    expect(JSON.stringify(refused.body)).not.toContain(SECRET)
    expect((await service.messages(channel.id)).length).toBe(before)
    expect(warned).toEqual(['mndt: a message refused before it was kept: its masking failed (RangeError)'])
    expect(warned.join('\n')).not.toContain(SECRET)
    failing.on = false
    expect((await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: 'bonjour' })).status).toBe(201)
  })

  it('a writer holding more files than the masking reads is refused whole (503), said once to the operator', async () => {
    for (let index = 0; index <= MAX_KNOWN_KEYS; index += 1) await vault.put(lea, `extra${index}`, `${SECRET}${index}`)
    const refused = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: `tiens ${SECRET}0` })
    expect([refused.status, refused.body.code]).toEqual([503, 'vault-unavailable'])
    expect(JSON.stringify(refused.body)).not.toContain(SECRET)
    expect(warned).toEqual([`mndt: a message refused before it was kept: its writer's keys cannot be opened (${MAX_KNOWN_KEYS + 1} connection files, more than the masking reads)`])
    // One file less, and every key of hers is masked, the out-of-catalog ones included.
    await vault.remove(lea, 'extra0')
    const kept = await call('POST', `/channels/${channel.id}/messages`, 'lea', { text: `tiens ${SECRET}7 fin` })
    expect(kept.status).toBe(201)
    expect(JSON.stringify(kept.body)).not.toContain(`${SECRET}7`)
  })
})
