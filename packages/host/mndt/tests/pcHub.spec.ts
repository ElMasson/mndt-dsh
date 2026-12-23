/**
 * The members' PCs through a real relay process: who a PC is, its pairing, its
 * requests, its cut. The PC here is driven by hand, to say what a program would not.
 */
import { chmodSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PcRefusal } from '../src/pc/hub.ts'
import { PC_CLOSE, keyId, newKeyPair, nonce, pairingDigits, publicKeyText, sealPayload } from '../src/pc/protocol.ts'
import { RawPc, askPairing, claim, connectRaw, greet, linkRaw, startRelay, startSpace, until } from './support/pcBench.ts'
import type { Relay, Space } from './support/pcBench.ts'

// A cut is on disk before it is answered: a busy disk makes these tests slow, not wrong.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const lea = 'lea@exemple.fr'
const max = 'max@exemple.fr'

/** @param work - what must be refused. @returns the refusal's code. */
async function refusal(work: () => unknown): Promise<string> {
  try {
    await work()
  } catch (error) {
    if (error instanceof PcRefusal) return error.code
    throw error
  }
  return 'accepted'
}

describe('the members’ PCs', () => {
  let relay: Relay
  let space: Space
  beforeEach(async () => { relay = await startRelay(); space = await startSpace(relay, [lea, max], { requestMs: 2000 }) })
  afterEach(async () => { space.stop(); await relay.stop() })

  describe('pairing', () => {
    it('shows both sides the same digits and links once both accepted', async () => {
      const { pc, keys, offer, secret } = await askPairing(relay, space)
      const claimed = await claim(space, 'Lea@Exemple.fr', String(offer.code).toLowerCase())
      expect(claimed.digits).toBe(pairingDigits({
        deviceKey: publicKeyText(keys.publicKey), instanceKey: offer.instanceKey as string, pairingId: offer.pairingId as string,
        nonce: secret,
      }))
      expect(space.hub.confirm(lea, claimed.id, 'Bureau')).toEqual({ id: claimed.id, state: 'waiting-pc' })
      const shown = await pc.next(space.keys.publicKey)
      expect(shown).toMatchObject({ type: 'pair.claimed', member: lea, name: 'Bureau' })
      expect(space.hub.list(lea)).toEqual([])
      pc.send(sealPayload('device', keys.privateKey, { type: 'pair.accept', instance: shown.instance, pairingId: shown.pairingId, member: lea }))
      expect(await pc.next(space.keys.publicKey)).toMatchObject({ type: 'pair.done', member: lea })
      expect(space.hub.pairing(lea, claimed.id).state).toBe('linked')
      expect(space.hub.list(lea)).toMatchObject([{ name: 'Bureau', state: 'offline', platform: 'windows' }])
      expect(space.hub.list(max)).toEqual([])
      expect(readFileSync(join(space.dir, 'pcs.json'), 'utf8')).not.toContain('PRIVATE')
    })

    it('a code serves once, for one member, whose pairing no one else sees', async () => {
      const { offer } = await askPairing(relay, space)
      const claimed = await claim(space, lea, offer.code)
      expect(await refusal(() => space.hub.claim(max, offer.code))).toBe('pc-code-invalid')
      expect(await refusal(() => space.hub.pairing(max, claimed.id))).toBe('pc-code-invalid')
      expect(await refusal(() => space.hub.confirm(max, claimed.id, 'x'))).toBe('pc-code-invalid')
      expect(await refusal(() => { space.hub.cancel(max, claimed.id) })).toBe('pc-code-invalid')
    })

    it('five wrong codes close the door to that member for a while, not to others', async () => {
      const { offer } = await askPairing(relay, space)
      await claim(space, max, offer.code).catch(() => undefined)
      const other = await askPairing(relay, space)
      for (let index = 0; index < 5; index += 1) expect(await refusal(() => space.hub.claim(lea, '0000-0000'))).toBe('pc-code-invalid')
      expect(await refusal(() => claim(space, lea, other.offer.code))).toBe('pc-too-many-tries')
      expect((await claim(space, max, other.offer.code)).state).toBe('claimed')
    })

    it('a code opens nothing before the PC revealed its nonce, and a nonce it did not commit to ends it', async () => {
      const keys = newKeyPair()
      const pc = await new RawPc(relay.publicUrl).open()
      pc.send(sealPayload('device', keys.privateKey, { type: 'pair.start', publicKey: publicKeyText(keys.publicKey), name: 'x', platform: 'windows', appVersion: '0.1.0', commit: nonce() }))
      const offer = await pc.next(space.keys.publicKey)
      expect(await refusal(() => claim(space, lea, offer.code))).toBe('pc-code-invalid')
      pc.send(sealPayload('device', keys.privateKey, { type: 'pair.reveal', instance: offer.instance, pairingId: offer.pairingId, nonce: nonce() }))
      expect(await pc.close()).toBe(PC_CLOSE.PROTOCOL)
    })

    it('is refused by the PC, given up by the member, or ends with the PC’s connection', async () => {
      const refused = await askPairing(relay, space)
      const one = await claim(space, lea, refused.offer.code)
      refused.pc.send(sealPayload('device', refused.keys.privateKey, { type: 'pair.refuse', instance: refused.offer.instance, pairingId: refused.offer.pairingId }))
      await until(() => space.hub.pairing(lea, one.id).state === 'refused')

      const given = await askPairing(relay, space)
      const two = await claim(space, lea, given.offer.code)
      space.hub.cancel(lea, two.id)
      expect(await given.pc.next(space.keys.publicKey)).toMatchObject({ type: 'pair.end', reason: 'refused' })

      const cut = await askPairing(relay, space)
      const three = await claim(space, lea, cut.offer.code)
      cut.pc.socket.terminate()
      await until(() => space.hub.pairing(lea, three.id).state === 'refused')
      expect(space.registry.all()).toEqual([])
    })

    it('a PC that accepts before it is asked, or for another person, is not linked', async () => {
      const early = await askPairing(relay, space)
      await claim(space, lea, early.offer.code)
      early.pc.send(sealPayload('device', early.keys.privateKey, { type: 'pair.accept', instance: early.offer.instance, pairingId: early.offer.pairingId, member: lea }))
      expect(await early.pc.close()).toBe(PC_CLOSE.PROTOCOL)

      const other = await askPairing(relay, space)
      const claimed = await claim(space, lea, other.offer.code)
      space.hub.confirm(lea, claimed.id, 'x')
      await other.pc.next(space.keys.publicKey)
      other.pc.send(sealPayload('device', other.keys.privateKey, { type: 'pair.accept', instance: other.offer.instance, pairingId: other.offer.pairingId, member: max }))
      expect(await other.pc.close()).toBe(PC_CLOSE.PROTOCOL)
      expect(space.registry.all()).toEqual([])
    })

    it('a member who lost their role meanwhile is not linked', async () => {
      const { pc, keys, offer } = await askPairing(relay, space)
      const claimed = await claim(space, lea, offer.code)
      space.hub.confirm(lea, claimed.id, 'x')
      await pc.next(space.keys.publicKey)
      space.roles.members.delete(lea)
      pc.send(sealPayload('device', keys.privateKey, { type: 'pair.accept', instance: offer.instance, pairingId: offer.pairingId, member: lea }))
      expect(await pc.next(space.keys.publicKey)).toMatchObject({ type: 'pair.end' })
      expect(space.registry.all()).toEqual([])
    })

    it('three pairings at once from one address, no more', async () => {
      for (let index = 0; index < 3; index += 1) await askPairing(relay, space)
      const keys = newKeyPair()
      const pc = await new RawPc(relay.publicUrl).open()
      pc.send(sealPayload('device', keys.privateKey, { type: 'pair.start', publicKey: publicKeyText(keys.publicKey), name: 'x', platform: 'windows', appVersion: '0.1.0', commit: nonce() }))
      expect(await pc.close()).toBe(PC_CLOSE.TOO_MANY)
    })

    it('a sixth PC, a name already used or unreadable, are refused', async () => {
      await linkRaw(relay, space, lea, 'Bureau')
      const { offer } = await askPairing(relay, space)
      const claimed = await claim(space, lea, offer.code)
      for (const name of ['bureau', '', 'a\u202Eb', undefined]) expect(await refusal(() => space.hub.confirm(lea, claimed.id, name))).toBe('pc-name-invalid')
      for (let index = 0; index < 4; index += 1) {
        const publicKey = publicKeyText(newKeyPair().publicKey)
        await space.registry.link({ id: keyId(publicKey), member: lea, name: `n${index}`, platform: 'windows', publicKey, linkedAt: 'x' })
      }
      const sixth = await askPairing(relay, space)
      expect(await refusal(() => claim(space, lea, sixth.offer.code))).toBe('pc-too-many')
    })
  })

  describe('a session', () => {
    it('answers a ping, journalled for its member alone', async () => {
      const session = await connectRaw(relay, space, await linkRaw(relay, space, lea))
      expect(session.ready).toMatchObject({ type: 'ready', member: lea, generation: 1 })
      const { id } = space.hub.list(lea)[0] as { id: string }
      const asked = space.hub.ping(lea, id)
      const request = await session.pc.next(space.keys.publicKey)
      expect(request).toMatchObject({ type: 'request', op: 'ping', args: {}, member: lea, seq: 1 })
      expect(await refusal(() => space.hub.ping(lea, id))).toBe('pc-busy')
      session.say({ type: 'result', requestId: request.requestId, ok: true }, 1)
      expect((await asked).ms).toBeGreaterThanOrEqual(0)
      const { entries } = await space.hub.journal(lea, {})
      expect(entries.map(entry => `${entry.event} ${entry.outcome}`)).toEqual(['ping ok', 'connected ok', 'linked ok'])
      expect((await space.hub.journal(max, {})).entries).toEqual([])
    })

    it('an unknown PC, a wrong key, the wrong direction or a replayed proof open nothing', async () => {
      const identity = await linkRaw(relay, space, lea)
      const stranger = await new RawPc(relay.publicUrl).open()
      stranger.send(JSON.stringify({ v: 1, type: 'hello', deviceId: 'A'.repeat(22), deviceNonce: nonce(), appVersion: '0.1.0' }))
      expect(await stranger.close()).toBe(PC_CLOSE.UNKNOWN)

      const thief = await greet(relay, space, { ...identity, keys: newKeyPair() })
      thief.pc.send(thief.auth)
      expect(await thief.pc.close()).toBe(PC_CLOSE.PROTOCOL)

      const session = await connectRaw(relay, space, identity)
      const replay = await greet(relay, space, identity)
      replay.pc.send(session.auth)
      expect(await replay.pc.close()).toBe(PC_CLOSE.PROTOCOL)

      const wrong = await greet(relay, space, identity)
      wrong.pc.send(sealPayload('host', identity.keys.privateKey, { type: 'auth' }))
      expect(await wrong.pc.close()).toBe(PC_CLOSE.PROTOCOL)
      expect(space.hub.list(lea)[0]?.state).toBe('online')
    })

    it('a message out of order, or of another session, ends it', async () => {
      const identity = await linkRaw(relay, space, lea)
      const skipped = await connectRaw(relay, space, identity)
      skipped.say({ type: 'state', state: 'paused' }, 2)
      expect(await skipped.pc.close()).toBe(PC_CLOSE.PROTOCOL)
      const repeated = await connectRaw(relay, space, identity)
      repeated.say({ type: 'state', state: 'paused' }, 1)
      repeated.say({ type: 'state', state: 'online' }, 1)
      expect(await repeated.pc.close()).toBe(PC_CLOSE.PROTOCOL)
      const later = await connectRaw(relay, space, identity)
      later.pc.send(sealPayload('device', identity.keys.privateKey, {
        type: 'state', state: 'paused', instance: later.challenge.instance, deviceId: identity.deviceId, sessionId: repeated.challenge.sessionId, seq: 1,
      }))
      expect(await later.pc.close()).toBe(PC_CLOSE.PROTOCOL)
    })

    it('a new connection takes the place of the old one', async () => {
      const identity = await linkRaw(relay, space, lea)
      const first = await connectRaw(relay, space, identity)
      const second = await connectRaw(relay, space, identity)
      expect(await first.pc.close()).toBe(PC_CLOSE.REPLACED)
      expect(second.pc.closed).toBeUndefined()
      expect(space.hub.list(lea)[0]?.state).toBe('online')
    })

    it('paused, silent, or gone: each is told, and nothing is asked twice', async () => {
      const identity = await linkRaw(relay, space, lea)
      const { id } = space.hub.list(lea)[0] as { id: string }
      expect(await refusal(() => space.hub.ping(lea, id))).toBe('pc-offline')
      const session = await connectRaw(relay, space, identity)
      expect(await refusal(() => space.hub.ping(lea, id))).toBe('pc-timeout')
      const late = await session.pc.next(space.keys.publicKey)
      // Its answer after the end is dropped, and answers no later request.
      const next = space.hub.ping(lea, id)
      await session.pc.next(space.keys.publicKey)
      session.say({ type: 'result', requestId: late.requestId, ok: true }, 1)
      session.say({ type: 'state', state: 'paused' }, 2)
      expect(await refusal(() => next)).toBe('pc-timeout')
      expect(await refusal(() => space.hub.ping(lea, id))).toBe('pc-paused')
      session.say({ type: 'state', state: 'online' }, 3)
      await until(() => space.hub.list(lea)[0]?.state === 'online')
      const cut = space.hub.ping(lea, id)
      await session.pc.next(space.keys.publicKey)
      session.pc.socket.terminate()
      expect(await refusal(() => cut)).toBe('pc-offline')
    })

    it('is not asked anything when its journal cannot be written', async () => {
      const session = await connectRaw(relay, space, await linkRaw(relay, space, lea))
      await until(async () => (await space.hub.journal(lea, {})).entries.length === 2)
      const folder = join(space.dir, 'journal')
      const file = join(folder, readdirSync(folder)[0] as string)
      chmodSync(file, 0o400)
      expect(await refusal(() => space.hub.ping(lea, (space.hub.list(lea)[0] as { id: string }).id))).toBe('pc-unavailable')
      chmodSync(file, 0o600)
      expect(session.pc.frames).toHaveLength(2)
    })

    it('no member reaches another’s PC, by any gesture', async () => {
      const session = await connectRaw(relay, space, await linkRaw(relay, space, lea))
      const { id } = space.hub.list(lea)[0] as { id: string }
      expect(await refusal(() => space.hub.ping(max, id))).toBe('pc-not-found')
      expect(await refusal(() => space.hub.rename(max, id, 'À moi'))).toBe('pc-not-found')
      await space.hub.unlink(max, id)
      expect(space.hub.list(lea)).toMatchObject([{ id, state: 'online' }])
      expect(session.pc.frames).toHaveLength(2)
    })
  })

  describe('a cut', () => {
    it('ends the connection and what it was asked, and is told again to a PC that comes back', async () => {
      const identity = await linkRaw(relay, space, lea)
      const session = await connectRaw(relay, space, identity)
      const { id } = space.hub.list(lea)[0] as { id: string }
      const asked = refusal(() => space.hub.ping(lea, id))
      await session.pc.next(space.keys.publicKey)
      await space.hub.unlink(lea, id)
      expect(await asked).toBe('pc-offline')
      expect(await session.pc.next(space.keys.publicKey)).toMatchObject({ type: 'revoked', seq: 2 })
      expect(await session.pc.close()).toBe(PC_CLOSE.REVOKED)
      const back = await greet(relay, space, identity)
      expect(back.challenge).toMatchObject({ type: 'revoked', deviceId: id })
      expect(await back.pc.close()).toBe(PC_CLOSE.REVOKED)
      // Twice is once.
      await space.hub.unlink(lea, id)
      expect(space.registry.generation).toBe(2)
    })

    it('made on the PC, its notice cuts it, and no one else’s does', async () => {
      const identity = await linkRaw(relay, space, lea)
      const other = await linkRaw(relay, space, max)
      const instance = keyId(publicKeyText(space.keys.publicKey))
      const forged = await new RawPc(relay.publicUrl).open()
      forged.send(sealPayload('device', other.keys.privateKey, { type: 'unlink', instance, deviceId: identity.deviceId }))
      await forged.close()
      expect(space.hub.list(lea)).toHaveLength(1)
      const notice = sealPayload('device', identity.keys.privateKey, { type: 'unlink', instance, deviceId: identity.deviceId })
      for (let index = 0; index < 2; index += 1) {
        const pc = await new RawPc(relay.publicUrl).open()
        pc.send(notice)
        expect(await pc.close()).toBe(PC_CLOSE.REVOKED)
      }
      expect([space.hub.list(lea).length, space.hub.list(max).length]).toEqual([0, 1])
    })

    it('follows a role taken away; roles that cannot be read cut nothing and serve nothing', async () => {
      const identity = await linkRaw(relay, space, lea)
      const session = await connectRaw(relay, space, identity)
      const { id } = space.hub.list(lea)[0] as { id: string }
      space.roles.readable = false
      await space.hub.sweepRoles()
      expect(space.hub.list(lea)).toHaveLength(1)
      expect(await refusal(() => space.hub.ping(lea, id))).toBe('pc-unavailable')
      const late = await greet(relay, space, identity)
      late.pc.send(late.auth)
      expect(await late.pc.close()).toBe(PC_CLOSE.NO_HOST)
      space.roles.readable = true
      space.roles.members.delete(lea)
      await space.hub.sweepRoles()
      expect(await session.pc.close()).toBe(PC_CLOSE.REVOKED)
      expect(space.hub.list(lea)).toEqual([])
    })
  })

  it('a registry older than what a PC has seen refuses that PC', async () => {
    const identity = await linkRaw(relay, space, lea)
    const { pc, auth } = await greet(relay, space, identity, 7)
    pc.send(auth)
    expect(await pc.close()).toBe(PC_CLOSE.UNKNOWN)
    expect(space.warnings.join('\n')).toContain('older copy')
  })

  it('the operator’s lines and the relay’s name no person, no PC and no address', async () => {
    const session = await connectRaw(relay, space, await linkRaw(relay, space, lea, 'Bureau de Léa'))
    session.say({ type: 'state', state: 'paused' }, 5)
    await session.pc.close()
    const lines = `${space.warnings.join('\n')}\n${relay.output()}`
    for (const word of [lea, 'Bureau', '127.0.0.1', relay.token]) expect(lines).not.toContain(word)
  })

  describe('the relay', () => {
    /** @returns the status an upgrade is refused with, or 101. */
    const upgrade = (options: ConstructorParameters<typeof RawPc>[1]): Promise<number> => new Promise((resolve) => {
      const { socket } = new RawPc(relay.publicUrl, options)
      socket.on('unexpected-response', (_request, response) => { resolve(response.statusCode ?? 0) })
      socket.on('open', () => { resolve(101) })
    })

    it('serves one path, to a program and not to a page, ten times a minute', async () => {
      expect(await upgrade({ path: '/pc-link/' })).toBe(404)
      expect(await upgrade({ path: '/pc-link?x=1' })).toBe(404)
      expect(await upgrade({ path: '/host', headers: { authorization: `Bearer ${relay.token}` } })).toBe(404)
      expect(await upgrade({ headers: { origin: 'https://exemple.fr' } })).toBe(403)
      expect(await upgrade({ protocol: 'autre' })).toBe(400)
      for (let index = 0; index < 10; index += 1) expect(await upgrade({ headers: { 'x-forwarded-for': `9.9.9.${index}, 1.1.1.1` } })).toBe(101)
      expect(await upgrade({ headers: { 'x-forwarded-for': '1.1.1.1' } })).toBe(429)
      expect(await upgrade({ headers: { 'x-forwarded-for': '2.2.2.2' } })).toBe(101)
    })

    it('cuts a first frame too large, and a binary one', async () => {
      const large = await new RawPc(relay.publicUrl).open()
      large.send('x'.repeat(5000))
      expect(await large.close()).toBe(PC_CLOSE.PROTOCOL)
      const binary = await new RawPc(relay.publicUrl).open()
      binary.socket.send(Buffer.from('x'))
      expect(await binary.close()).toBe(PC_CLOSE.PROTOCOL)
    })

    it('says when the host is not there, and refuses a host without the token', async () => {
      const intruder = new RawPc(relay.hostUrl, { path: '', headers: { authorization: 'Bearer x' } })
      const status = await new Promise((resolve) => { intruder.socket.on('unexpected-response', (_request, response) => { resolve(response.statusCode) }) })
      expect(status).toBe(401)
      space.stop()
      await until(() => relay.output().includes('gone'))
      const pc = await new RawPc(relay.publicUrl).open()
      expect(await pc.close()).toBe(PC_CLOSE.NO_HOST)
    })

    it('does not start without a token', async () => {
      await expect(startRelay({ token: 'court' })).rejects.toThrow('not started')
    })
  })
})
