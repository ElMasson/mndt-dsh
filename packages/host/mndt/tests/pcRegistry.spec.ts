/** What is kept of the members' PCs: the protocol's proofs, the registry, the journals. */
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PcJournal } from '../src/pc/journal.ts'
import {
  keyId, newKeyPair, newPairingCode, nonce, normalCode, olderThan, openEnvelope, pairingDigits, pcName, publicKeyFrom,
  publicKeyText, readEnvelope, sealPayload,
} from '../src/pc/protocol.ts'
import type { PcEnvelope } from '../src/pc/protocol.ts'
import { MAX_PCS, PcRegistry } from '../src/pc/registry.ts'
import type { LinkedPc } from '../src/pc/registry.ts'

const lea = 'lea@exemple.fr'
const max = 'max@exemple.fr'

function pc(member: string, name: string): LinkedPc {
  const publicKey = publicKeyText(newKeyPair().publicKey)
  return { id: keyId(publicKey), member, name, platform: 'windows', publicKey, linkedAt: '2026-12-23T08:00:00.000Z' }
}

describe('the envelope', () => {
  const keys = newKeyPair()
  const open = (frame: string, speaker: 'host' | 'device', key = keys.publicKey): unknown => openEnvelope(readEnvelope(frame) as PcEnvelope, speaker, key)

  it('opens for its signer and its direction only', () => {
    const frame = sealPayload('host', keys.privateKey, { type: 'x', é: '…' })
    expect(open(frame, 'host')).toEqual({ type: 'x', é: '…' })
    expect(open(frame, 'device')).toBeUndefined()
    expect(open(frame, 'host', newKeyPair().publicKey)).toBeUndefined()
    const { v, p, s } = JSON.parse(frame) as { v: number; p: string; s: string }
    const other = Buffer.from(JSON.stringify({ type: 'y' })).toString('base64url')
    expect(open(JSON.stringify({ v, p: other, s }), 'host')).toBeUndefined()
    expect(open(JSON.stringify({ v, p, s: s.slice(0, 40) }), 'host')).toBeUndefined()
  })

  it('refuses what is not one, and says another version', () => {
    for (const bad of ['', 'null', '[]', '{"v":1}', '{"v":1,"p":"a","s":"b","x":1}', '{"v":1,"p":"é","s":"b"}']) expect(readEnvelope(bad)).toBeUndefined()
    expect(readEnvelope('{"v":2}')).toBe('version')
  })

  it('draws digits that change with either key, the pairing or the nonce', () => {
    const base = { deviceKey: publicKeyText(keys.publicKey), instanceKey: publicKeyText(newKeyPair().publicKey), pairingId: 'p', nonce: nonce() }
    const digits = pairingDigits(base)
    expect(digits).toMatch(/^\d{6}$/)
    expect(pairingDigits(base)).toBe(digits)
    const others = [
      { ...base, deviceKey: publicKeyText(newKeyPair().publicKey) }, { ...base, instanceKey: publicKeyText(newKeyPair().publicKey) },
      { ...base, pairingId: 'q' }, { ...base, nonce: nonce() },
    ].map(pairingDigits)
    // One chance in a million each: two at once would be a fault.
    expect(others.filter(other => other === digits).length).toBeLessThan(2)
  })

  it('reads a code as typed, a name as shown, a version', () => {
    const code = newPairingCode()
    expect(normalCode(` ${code.toLowerCase().replace('-', ' ')} `)).toBe(code)
    expect(normalCode('oIl0-0000')).toBe('0110-0000')
    for (const bad of ['', 'ABCD', 'ABCD-EFGU', 42, 'A'.repeat(99)]) expect(normalCode(bad)).toBeUndefined()
    expect(pcName('  Portable de Léa ')).toBe('Portable de Léa')
    for (const bad of ['', '  ', 'x'.repeat(41), 'a\nb', 'a\u202Eb', 3]) expect(pcName(bad)).toBeUndefined()
    expect([olderThan('0.1.0', '0.2.0'), olderThan('0.10.0', '0.9.9'), olderThan('1.0.0', '1.0.0')]).toEqual([true, false, false])
    expect(publicKeyFrom('A'.repeat(42))).toBeUndefined()
  })
})

describe('the registry', () => {
  let dir: string
  let state: { generation: number }
  const path = (): string => join(dir, 'pcs.json')
  const witness = {
    read: () => Promise.resolve(state.generation),
    write: (generation: number) => { state.generation = generation; return Promise.resolve() },
  }
  const opened = async (): Promise<PcRegistry> => {
    const registry = new PcRegistry(path(), witness)
    await registry.load()
    return registry
  }
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mndt-registry-')); state = { generation: 0 } })

  it('keeps the PCs in a file of mode 600, one generation per link and per cut', async () => {
    const registry = await opened()
    const one = pc(lea, 'Un')
    expect(await registry.link(one)).toBeUndefined()
    expect(statSync(path()).mode & 0o777).toBe(0o600)
    expect([registry.generation, state.generation]).toEqual([1, 1])
    await registry.rename(one.id, lea, 'Deux')
    expect(registry.generation).toBe(1)
    expect((await registry.revoke([one.id], 'x')).map(cut => cut.name)).toEqual(['Deux'])
    expect(state.generation).toBe(2)
    const again = await opened()
    expect([again.all().length, again.wasRevoked(one.id), again.generation]).toEqual([0, true, 2])
    // Cut, it does not come back with the same key.
    expect(await again.link(one)).toBe('known')
  })

  it('five PCs a member, one name each, and no gesture on another member’s', async () => {
    const registry = await opened()
    for (let index = 0; index < MAX_PCS; index += 1) expect(await registry.link(pc(lea, `PC ${index}`))).toBeUndefined()
    expect(await registry.link(pc(lea, 'encore'))).toBe('too-many')
    expect(await registry.link(pc(max, 'PC 1'))).toBeUndefined()
    expect(await registry.link(pc(max, 'pc 1'))).toBe('name-taken')
    const first = registry.of(lea)[0] as LinkedPc
    expect(await registry.rename(first.id, max, 'À moi')).toBe('not-found')
    expect(await registry.rename(first.id, lea, 'pc 2')).toBe('name-taken')
  })

  it('stays closed behind the state, once lost, or damaged; a reset opens it empty and only then', async () => {
    const registry = await opened()
    const one = pc(lea, 'Un')
    await registry.link(one)
    const old = readFileSync(path(), 'utf8')
    await registry.revoke([one.id], 'x')
    expect(await registry.reset('2026-12-23')).toBe(false)

    writeFileSync(path(), old)
    const restored = await opened()
    expect(restored.closed).toBe('stale')
    expect(() => restored.all()).toThrow()
    await expect(restored.link(pc(lea, 'Autre'))).rejects.toThrow()

    for (const damaged of ['', '{', '{"v":1,"generation":9,"pcs":[{}],"revoked":[]}', old.replace(lea, 'LEA@exemple.fr').replace('"generation": 1', '"generation": 9'),
      old.replace(one.id, 'A'.repeat(22)).replace('"generation": 1', '"generation": 9')]) {
      writeFileSync(path(), damaged)
      expect((await opened()).closed).toBe('unreadable')
    }
    const closed = await opened()
    expect(await closed.reset('2026-12-23')).toBe(true)
    expect([closed.closed, closed.all().length, closed.generation, state.generation]).toEqual([undefined, 0, 3, 3])
    expect(readdirSync(dir).some(name => name.endsWith('.old'))).toBe(true)
    expect((await opened()).closed).toBeUndefined()
  })

  it('when a PC was last there waits in memory, and goes to disk with the next change', async () => {
    const registry = await opened()
    const one = pc(lea, 'Un')
    await registry.link(one)
    const { ino, mtimeMs } = statSync(path())
    for (let index = 10; index < 40; index += 1) await registry.seen(one.id, { at: `2026-12-23T08:00:${index}.000Z`, appVersion: '0.2.0' })
    expect(statSync(path())).toMatchObject({ ino, mtimeMs })
    expect(registry.get(one.id)).toMatchObject({ lastSeenAt: '2026-12-23T08:00:39.000Z', appVersion: '0.2.0' })
    await registry.rename(one.id, lea, 'Deux')
    expect(readFileSync(path(), 'utf8')).toContain('2026-12-23T08:00:39.000Z')
    await registry.seen(one.id, { at: '2026-12-23T09:00:00.000Z' })
    // A cut never waits.
    await registry.revoke([one.id], 'x')
    expect(JSON.parse(readFileSync(path(), 'utf8'))).toMatchObject({ pcs: [], revoked: [{ id: one.id }] })
  })

  it('what waits is written after a while, or when asked', async () => {
    const registry = new PcRegistry(path(), witness, 30)
    await registry.load()
    const one = pc(lea, 'Un')
    await registry.link(one)
    await registry.seen(one.id, { at: '2026-12-23T08:00:01.000Z' })
    await vi.waitFor(() => { expect(readFileSync(path(), 'utf8')).toContain('08:00:01') }, 5000)
    const slow = await opened()
    await slow.seen(one.id, { at: '2026-12-23T08:00:02.000Z' })
    await slow.flush()
    expect(readFileSync(path(), 'utf8')).toContain('08:00:02')
  })

  it('a lost file reads as stale once something was linked', async () => {
    state.generation = 4
    expect((await opened()).closed).toBe('stale')
  })

  it('a cut that cannot be written is not said done', async () => {
    const registry = await opened()
    const one = pc(lea, 'Un')
    await registry.link(one)
    chmodSync(dir, 0o500)
    try {
      await expect(registry.revoke([one.id], 'x')).rejects.toThrow()
      expect(registry.get(one.id)).toBeDefined()
    } finally {
      chmodSync(dir, 0o700)
    }
    expect((await registry.revoke([one.id], 'x')).length).toBe(1)
  })
})

describe('the journal', () => {
  let dir: string
  let now: Date
  beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), 'mndt-journal-')), 'journal'); now = new Date('2026-12-23T08:00:00Z') })
  const line = (name = 'PC'): Parameters<PcJournal['note']>[1] => ({ pcId: 'p', pcName: name, event: 'connected', outcome: 'ok' })

  it('is one member’s alone, newest first, in pages, an action’s end in its start’s place', async () => {
    const journal = new PcJournal(dir, () => now)
    await journal.note(lea, { ...line('un'), id: 'a', event: 'ping', outcome: 'started' })
    for (const name of ['deux', 'trois']) await journal.note('LEA@exemple.fr', line(name))
    await journal.note(lea, { ...line('un'), id: 'a', event: 'ping', outcome: 'ok', ms: 5 })
    await journal.note(max, line('de Max'))
    const first = await journal.read(lea, { limit: 2 })
    expect(first.entries.map(entry => entry.pcName)).toEqual(['trois', 'deux'])
    const second = await journal.read(lea, { limit: 2, before: first.nextBefore as string })
    expect(second).toMatchObject({ entries: [{ id: 'a', outcome: 'ok', ms: 5 }] })
    expect(second.nextBefore).toBeUndefined()
    expect(readdirSync(dir).join(' ')).not.toContain('lea')
    // Another member's line is no page of one's own.
    expect(await journal.read(max, { before: 'a' })).toEqual({ entries: [] })
  })

  it('drops the lines past 90 days, and the oldest once full; full never refuses', async () => {
    const journal = new PcJournal(dir, () => now, 4000)
    await journal.note(lea, line('vieux'))
    now = new Date('2027-04-01T08:00:00Z')
    expect((await journal.read(lea)).entries).toEqual([])
    await journal.sweep()
    expect(readdirSync(dir)).toEqual([])
    for (let index = 0; index < 60; index += 1) await journal.note(lea, line(`n${index}`))
    const kept = (await journal.read(lea, { limit: 200 })).entries.map(entry => entry.pcName)
    expect(kept[0]).toBe('n59')
    expect(kept).not.toContain('n0')
    expect(statSync(join(dir, readdirSync(dir)[0] as string)).size).toBeLessThanOrEqual(4000)
  })

  it('a line cut by a stop hides no other; one that cannot be written rejects', async () => {
    const journal = new PcJournal(dir, () => now)
    await journal.note(lea, line('un'))
    const file = join(dir, readdirSync(dir)[0] as string)
    appendFileSync(file, '{"id":"b"\n')
    await journal.note(lea, line('deux'))
    expect((await journal.read(lea)).entries.map(entry => entry.pcName)).toEqual(['deux', 'un'])
    chmodSync(file, 0o400)
    await expect(journal.note(lea, line('trois'))).rejects.toThrow()
    expect(existsSync(file)).toBe(true)
  })
})
