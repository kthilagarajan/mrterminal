/**
 * The sealed channel between MrTerminal on a computer ("the Mac") and a
 * paired phone, carried by the relay (see relay/). The relay only ever sees
 * the frames this module makes; it cannot read or change them.
 *
 * Runs unchanged in Node (Electron main) and in the phone's browser: only
 * WebCrypto, no Buffer.
 *
 * Keys
 *   Each side has a long-term P-256 key pair: M on the Mac, P on the phone.
 *   Pairing (a QR code on the Mac's screen) gives the phone M's public key
 *   and a one-time secret S; the Mac learns P's public key in that handshake
 *   and keeps it in its list of paired phones once the user clicks Allow.
 *
 * Handshake (a Noise KK-style pattern, with S mixed in while pairing)
 *   phone → Mac   { h: 1, pp: P.pub, ep: e_p.pub, pair? }
 *   Mac → phone   { h: 2, em: e_m.pub, c: seal(k_m2p, #0, "mac-hello") }
 *   keys = HKDF(DH(e_p,e_m) ‖ DH(e_p,M) ‖ DH(P,e_m) ‖ DH(P,M) [‖ S],
 *               salt = SHA-256(transcript))
 *   The phone opening the Mac's hello proves the Mac holds M; the Mac opening
 *   the phone's first message proves the phone holds P. Fresh ephemeral keys
 *   give every connection new session keys.
 *
 * Frames
 *   AES-256-GCM, one key per direction, the nonce a counter that both sides
 *   keep in step (the relay forwards in order), so a replayed, dropped or
 *   reordered frame fails to open and the connection is dropped.
 */

export const PROTOCOL = 'mrt-remote-1'

const subtle = globalThis.crypto.subtle
const enc = new TextEncoder()
const dec = new TextDecoder()

// ── encoding ────────────────────────────────────────────────────────────────

export function toB64u(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromB64u(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** A copy in a plain ArrayBuffer, which every WebCrypto call accepts. */
const buf = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => concat(bytes)

export function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n))
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle.digest('SHA-256', buf(bytes)))
}

// ── keys ────────────────────────────────────────────────────────────────────

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const

/** @param extractable false keeps the private key inside the browser for good */
export async function generateKeyPair(extractable: boolean): Promise<CryptoKeyPair> {
  return (await subtle.generateKey(ECDH, extractable, ['deriveBits'])) as CryptoKeyPair
}

/** The public key as 65 raw bytes (uncompressed point). */
export async function publicBytes(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle.exportKey('raw', key))
}

export async function importPublic(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 65 || raw[0] !== 4) throw new ChannelError('Not a P-256 public key')
  return subtle.importKey('raw', buf(raw), ECDH, true, [])
}

/** Save the Mac's key pair (the caller encrypts the private half at rest). */
export async function exportKeyPair(pair: CryptoKeyPair): Promise<{ priv: string; pub: string }> {
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey))
  return { priv: toB64u(pkcs8), pub: toB64u(await publicBytes(pair.publicKey)) }
}

export async function importKeyPair(saved: { priv: string; pub: string }): Promise<CryptoKeyPair> {
  const privateKey = await subtle.importKey('pkcs8', buf(fromB64u(saved.priv)), ECDH, true, ['deriveBits'])
  return { privateKey, publicKey: await importPublic(fromB64u(saved.pub)) }
}

/** A short id for a public key, shown and stored with each paired phone. */
export async function keyId(pub: Uint8Array): Promise<string> {
  return toB64u((await sha256(pub)).subarray(0, 9))
}

async function dh(priv: CryptoKey, pub: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256))
}

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string, bytes: number): Promise<Uint8Array> {
  const key = await subtle.importKey('raw', buf(ikm), 'HKDF', false, ['deriveBits'])
  return new Uint8Array(
    await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: enc.encode(info) }, key, bytes * 8)
  )
}

// ── messages ────────────────────────────────────────────────────────────────

export class ChannelError extends Error {}

export interface Hello1 {
  h: 1
  v: typeof PROTOCOL
  /** The phone's long-term public key. */
  pp: string
  /** The phone's ephemeral public key. */
  ep: string
  /** Set while pairing: the one-time secret from the QR code is mixed in. */
  pair?: true
}

export interface Hello2 {
  h: 2
  /** The Mac's ephemeral public key. */
  em: string
  /** The Mac's first sealed frame, which proves it holds M. */
  c: string
}

/** One direction of a sealed connection, in step with the other side. */
class Sealer {
  private counter = 0
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private key: CryptoKey,
    private aad: Uint8Array<ArrayBuffer>
  ) {}

  private nonce(n: number): Uint8Array<ArrayBuffer> {
    const iv = new Uint8Array(12)
    new DataView(iv.buffer).setBigUint64(4, BigInt(n))
    return iv
  }

  /** Calls finish in the order they were made, whatever WebCrypto's timing. */
  private inOrder<T>(work: (n: number) => Promise<T>): Promise<T> {
    const n = this.counter++
    const next = this.queue.then(() => work(n))
    this.queue = next.catch(() => undefined)
    return next
  }

  seal(text: string): Promise<string> {
    return this.inOrder(async (n) =>
      toB64u(
        new Uint8Array(
          await subtle.encrypt({ name: 'AES-GCM', iv: this.nonce(n), additionalData: this.aad }, this.key, enc.encode(text))
        )
      )
    )
  }

  open(frame: string): Promise<string> {
    return this.inOrder(async (n) => {
      try {
        const plain = await subtle.decrypt(
          { name: 'AES-GCM', iv: this.nonce(n), additionalData: this.aad },
          this.key,
          buf(fromB64u(frame))
        )
        return dec.decode(plain)
      } catch {
        throw new ChannelError('A frame did not open: wrong key, or replayed, dropped or changed on the way')
      }
    })
  }
}

/** An open, authenticated connection. Seal and open JSON messages. */
export class Session {
  /** Six digits both screens show while pairing; they match only without a man in the middle. */
  readonly code: string

  constructor(
    private out: Sealer,
    private inn: Sealer,
    code: string,
    /** The other side's long-term public key. */
    readonly peer: Uint8Array
  ) {
    this.code = code
  }

  seal(message: unknown): Promise<string> {
    return this.out.seal(JSON.stringify(message))
  }

  async open<T = unknown>(frame: string): Promise<T> {
    return JSON.parse(await this.inn.open(frame)) as T
  }
}

interface Derived {
  p2m: CryptoKey
  m2p: CryptoKey
  code: string
  aad: Uint8Array<ArrayBuffer>
}

async function derive(
  shared: Uint8Array[],
  psk: Uint8Array | undefined,
  pp: Uint8Array,
  ep: Uint8Array,
  mp: Uint8Array,
  em: Uint8Array
): Promise<Derived> {
  const transcript = await sha256(
    concat(enc.encode(PROTOCOL), pp, ep, mp, em, new Uint8Array([psk ? 1 : 0]))
  )
  const ikm = concat(...shared, psk ?? new Uint8Array(0))
  const okm = await hkdf(ikm, transcript, `${PROTOCOL} keys`, 64)
  const aes = (bytes: Uint8Array): Promise<CryptoKey> =>
    subtle.importKey('raw', buf(bytes), 'AES-GCM', false, ['encrypt', 'decrypt'])
  const sas = await hkdf(ikm, transcript, `${PROTOCOL} code`, 4)
  const code = String(new DataView(buf(sas).buffer).getUint32(0) % 1_000_000).padStart(6, '0')
  return { p2m: await aes(okm.subarray(0, 32)), m2p: await aes(okm.subarray(32)), code, aad: buf(transcript) }
}

const MAC_HELLO = 'mac-hello'

/**
 * The phone's side. Returns the first message to send and a function that
 * takes the Mac's answer and gives the open session.
 *
 * @param psk the one-time secret from the QR code, only while pairing
 */
export async function phoneHandshake(
  phone: CryptoKeyPair,
  macPublic: Uint8Array,
  psk?: Uint8Array
): Promise<{ hello: Hello1; finish: (answer: Hello2) => Promise<Session> }> {
  const eph = await generateKeyPair(false)
  const pp = await publicBytes(phone.publicKey)
  const ep = await publicBytes(eph.publicKey)
  const M = await importPublic(macPublic)
  const hello: Hello1 = { h: 1, v: PROTOCOL, pp: toB64u(pp), ep: toB64u(ep), ...(psk ? { pair: true as const } : {}) }

  async function finish(answer: Hello2): Promise<Session> {
    if (answer?.h !== 2 || typeof answer.em !== 'string' || typeof answer.c !== 'string') {
      throw new ChannelError('The Mac answered with something that is not a handshake')
    }
    const em = fromB64u(answer.em)
    const Em = await importPublic(em)
    const shared = [
      await dh(eph.privateKey, Em),
      await dh(eph.privateKey, M),
      await dh(phone.privateKey, Em),
      await dh(phone.privateKey, M)
    ]
    const keys = await derive(shared, psk, pp, ep, macPublic, em)
    const session = new Session(new Sealer(keys.p2m, keys.aad), new Sealer(keys.m2p, keys.aad), keys.code, macPublic)
    let first: unknown
    try {
      first = await session.open(answer.c)
    } catch {
      throw new ChannelError(
        psk ? 'Pairing failed: the QR code is old or was already used. Make a new one on the Mac.' : 'This is not the Mac you paired with.'
      )
    }
    if (first !== MAC_HELLO) throw new ChannelError('The Mac answered with something that is not a handshake')
    return session
  }

  return { hello, finish }
}

/**
 * The Mac's side. `trust` says whether a phone key may connect, and gives the
 * pairing secret when it may connect only to pair.
 */
export async function macHandshake(
  mac: CryptoKeyPair,
  hello: Hello1,
  trust: (phonePublic: Uint8Array, pairing: boolean) => Promise<{ psk?: Uint8Array } | null>
): Promise<{ answer: Hello2; session: Session }> {
  if (hello?.h !== 1 || hello.v !== PROTOCOL || typeof hello.pp !== 'string' || typeof hello.ep !== 'string') {
    throw new ChannelError('Not a handshake, or from an incompatible version')
  }
  const pp = fromB64u(hello.pp)
  const ep = fromB64u(hello.ep)
  const allowed = await trust(pp, hello.pair === true)
  if (!allowed) throw new ChannelError(hello.pair ? 'Not pairing right now' : 'Unknown phone')
  if (hello.pair && !allowed.psk) throw new ChannelError('Not pairing right now')

  const P = await importPublic(pp)
  const Ep = await importPublic(ep)
  const eph = await generateKeyPair(false)
  const em = await publicBytes(eph.publicKey)
  const mp = await publicBytes(mac.publicKey)
  const shared = [
    await dh(eph.privateKey, Ep),
    await dh(mac.privateKey, Ep),
    await dh(eph.privateKey, P),
    await dh(mac.privateKey, P)
  ]
  const keys = await derive(shared, hello.pair ? allowed.psk : undefined, pp, ep, mp, em)
  const session = new Session(new Sealer(keys.m2p, keys.aad), new Sealer(keys.p2m, keys.aad), keys.code, pp)
  return { answer: { h: 2, em: toB64u(em), c: await session.seal(MAC_HELLO) }, session }
}

// ── pairing links ───────────────────────────────────────────────────────────

export interface PairingLink {
  room: string
  macPublic: Uint8Array
  secret: Uint8Array
}

/**
 * Everything after `#`, which browsers never send to a server, so the relay
 * does not learn the secret even from the page load.
 */
export function pairingFragment(link: PairingLink): string {
  return `pair=${link.room}.${toB64u(link.macPublic)}.${toB64u(link.secret)}`
}

export function parsePairingFragment(hash: string): PairingLink | null {
  const m = /^#?pair=([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(hash)
  if (!m) return null
  try {
    const macPublic = fromB64u(m[2])
    const secret = fromB64u(m[3])
    if (macPublic.length !== 65 || secret.length < 16) return null
    return { room: m[1], macPublic, secret }
  } catch {
    return null
  }
}
