import { describe, expect, it } from 'vitest'
import {
  fromB64u,
  generateKeyPair,
  exportKeyPair,
  importKeyPair,
  macHandshake,
  pairingFragment,
  parsePairingFragment,
  phoneHandshake,
  publicBytes,
  randomBytes,
  toB64u
} from './channel'
import { normalizeRelayUrl, relaySocketUrl } from './protocol'

async function setup() {
  const mac = await generateKeyPair(true)
  const phone = await generateKeyPair(false)
  return { mac, phone, macPub: await publicBytes(mac.publicKey), phonePub: await publicBytes(phone.publicKey) }
}

const same = (a: Uint8Array, b: Uint8Array): boolean => toB64u(a) === toB64u(b)

describe('sealed channel', () => {
  it('pairs with the QR secret, shows the same code on both sides, and carries messages both ways', async () => {
    const { mac, phone, macPub } = await setup()
    const secret = randomBytes(32)
    const start = await phoneHandshake(phone, macPub, secret)
    expect(start.hello.pair).toBe(true)
    const { answer, session: macSide } = await macHandshake(mac, start.hello, async (_pp, pairing) =>
      pairing ? { psk: secret } : null
    )
    const phoneSide = await start.finish(answer)
    expect(phoneSide.code).toMatch(/^\d{6}$/)
    expect(phoneSide.code).toBe(macSide.code)

    const a = await phoneSide.seal({ t: 'hello', name: 'iPhone' })
    const b = await phoneSide.seal({ t: 'in', term: 'x', data: 'ls\r' })
    expect(await macSide.open(a)).toEqual({ t: 'hello', name: 'iPhone' })
    expect(await macSide.open(b)).toEqual({ t: 'in', term: 'x', data: 'ls\r' })
    expect(await phoneSide.open(await macSide.seal({ t: 'out', term: 'x', data: 'ünïcødé 🚀' }))).toEqual({
      t: 'out',
      term: 'x',
      data: 'ünïcødé 🚀'
    })
  })

  it('connects a paired phone without a secret', async () => {
    const { mac, phone, macPub, phonePub } = await setup()
    const start = await phoneHandshake(phone, macPub)
    const { answer, session } = await macHandshake(mac, start.hello, async (pp, pairing) =>
      !pairing && same(pp, phonePub) ? {} : null
    )
    const phoneSide = await start.finish(answer)
    expect(same(session.peer, phonePub)).toBe(true)
    expect(await session.open(await phoneSide.seal('hi'))).toBe('hi')
  })

  it('refuses an unknown phone', async () => {
    const { mac, phone, macPub } = await setup()
    const start = await phoneHandshake(phone, macPub)
    await expect(macHandshake(mac, start.hello, async () => null)).rejects.toThrow('Unknown phone')
  })

  it('refuses to pair when no QR code is showing', async () => {
    const { mac, phone, macPub } = await setup()
    const start = await phoneHandshake(phone, macPub, randomBytes(32))
    await expect(macHandshake(mac, start.hello, async () => ({}))).rejects.toThrow('Not pairing')
  })

  it('fails pairing with the wrong secret', async () => {
    const { mac, phone, macPub } = await setup()
    const start = await phoneHandshake(phone, macPub, randomBytes(32))
    const { answer } = await macHandshake(mac, start.hello, async () => ({ psk: randomBytes(32) }))
    await expect(start.finish(answer)).rejects.toThrow(/QR code/)
  })

  it('detects a Mac that is not the paired one', async () => {
    const { phone, macPub } = await setup()
    const impostor = await generateKeyPair(true)
    const start = await phoneHandshake(phone, macPub)
    const { answer } = await macHandshake(impostor, start.hello, async () => ({}))
    await expect(start.finish(answer)).rejects.toThrow('not the Mac')
  })

  it('a phone that only copies a paired phone public key cannot connect', async () => {
    const { mac, macPub, phonePub } = await setup()
    const thief = await generateKeyPair(false)
    const start = await phoneHandshake(thief, macPub)
    const forged = { ...start.hello, pp: toB64u(phonePub) }
    const { answer } = await macHandshake(mac, forged, async (pp) => (same(pp, phonePub) ? {} : null))
    await expect(start.finish(answer)).rejects.toThrow()
  })

  it('rejects replayed, reordered and changed frames', async () => {
    const { mac, phone, macPub } = await setup()
    const start = await phoneHandshake(phone, macPub)
    const { answer, session: macSide } = await macHandshake(mac, start.hello, async () => ({}))
    const phoneSide = await start.finish(answer)
    const one = await phoneSide.seal(1)
    const two = await phoneSide.seal(2)
    await expect(macSide.open(two)).rejects.toThrow('did not open')

    const start2 = await phoneHandshake(phone, macPub)
    const r = await macHandshake(mac, start2.hello, async () => ({}))
    const p2 = await start2.finish(r.answer)
    const f = await p2.seal('x')
    expect(await r.session.open(f)).toBe('x')
    await expect(r.session.open(f)).rejects.toThrow('did not open')
    void one

    const start3 = await phoneHandshake(phone, macPub)
    const r3 = await macHandshake(mac, start3.hello, async () => ({}))
    const p3 = await start3.finish(r3.answer)
    const bytes = fromB64u(await p3.seal('secret'))
    bytes[3] ^= 1
    await expect(r3.session.open(toB64u(bytes))).rejects.toThrow('did not open')
  })

  it('keeps frames in order under load', async () => {
    const { mac, phone, macPub } = await setup()
    const start = await phoneHandshake(phone, macPub)
    const { answer, session } = await macHandshake(mac, start.hello, async () => ({}))
    const phoneSide = await start.finish(answer)
    const frames = await Promise.all(Array.from({ length: 50 }, (_, i) => session.seal(i)))
    const got = await Promise.all(frames.map((f) => phoneSide.open(f)))
    expect(got).toEqual(Array.from({ length: 50 }, (_, i) => i))
  })

  it('saves and restores the Mac key pair', async () => {
    const { mac, phone, macPub } = await setup()
    const restored = await importKeyPair(await exportKeyPair(mac))
    const start = await phoneHandshake(phone, macPub)
    const { answer } = await macHandshake(restored, start.hello, async () => ({}))
    await expect(start.finish(answer)).resolves.toBeTruthy()
  })
})

describe('pairing link', () => {
  it('round-trips', async () => {
    const { macPub } = await setup()
    const link = { room: toB64u(randomBytes(18)), macPublic: macPub, secret: randomBytes(32) }
    const parsed = parsePairingFragment(`#${pairingFragment(link)}`)
    expect(parsed?.room).toBe(link.room)
    expect(same(parsed!.macPublic, macPub)).toBe(true)
    expect(same(parsed!.secret, link.secret)).toBe(true)
  })

  it('ignores anything else', () => {
    expect(parsePairingFragment('')).toBeNull()
    expect(parsePairingFragment('#pair=short.a.b')).toBeNull()
    expect(parsePairingFragment('#other')).toBeNull()
  })
})

describe('relay address', () => {
  it('normalises what people paste', () => {
    expect(normalizeRelayUrl('mrterminal-relay.me.workers.dev/')).toBe('https://mrterminal-relay.me.workers.dev')
    expect(normalizeRelayUrl(' https://relay.example.com/path?x ')).toBe('https://relay.example.com')
    expect(normalizeRelayUrl('http://localhost:8787')).toBe('http://localhost:8787')
    expect(normalizeRelayUrl('ftp://x')).toBeNull()
    expect(normalizeRelayUrl('')).toBeNull()
    expect(relaySocketUrl('https://r.dev', 'desk', 'abc')).toBe('wss://r.dev/ws/desk/abc')
  })
})
