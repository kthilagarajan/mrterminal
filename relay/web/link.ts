import { ChannelError, phoneHandshake, type Hello2, type Session } from '../../src/shared/remote/channel'
import { relaySocketUrl, type MacMessage, type PhoneMessage } from '../../src/shared/remote/protocol'

/** A Mac this phone has paired with, kept in IndexedDB. */
export interface MacRecord {
  room: string
  macPublic: Uint8Array
  /** Private half not extractable: it never leaves this browser. */
  keys: CryptoKeyPair
  name: string
  pairedAt: string
}

export type LinkStatus =
  | { s: 'connecting' }
  /** Connected to the relay, but MrTerminal is not (asleep, closed, or phone access off). */
  | { s: 'offline' }
  | { s: 'ready' }
  /** Pairing: compare this code with the one on the Mac. */
  | { s: 'confirm'; code: string }
  | { s: 'failed'; message: string }

interface Handlers {
  status: (status: LinkStatus) => void
  message: (message: MacMessage) => void
}

/**
 * The phone's connection to one Mac: a WebSocket to the relay, a sealed
 * channel inside it, reconnects when the network or the Mac comes back.
 */
export class MacLink {
  private ws: WebSocket | null = null
  private session: Session | null = null
  private pending: ((answer: Hello2) => Promise<Session>) | null = null
  private calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private nextId = 1
  private retry = 0
  private timer = 0
  private pinger = 0
  private stopped = false
  status: LinkStatus = { s: 'connecting' }

  constructor(
    private mac: Pick<MacRecord, 'room' | 'macPublic' | 'keys'>,
    private handlers: Handlers,
    /** Only while pairing: the secret from the QR code. */
    private psk?: Uint8Array
  ) {}

  connect(): void {
    this.stopped = false
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return
    window.clearTimeout(this.timer)
    this.set({ s: 'connecting' })
    const ws = new WebSocket(relaySocketUrl(location.origin, 'phone', this.mac.room))
    this.ws = ws
    ws.onopen = () => {
      this.retry = 0
      void this.handshake()
    }
    ws.onmessage = (event) => void this.receive(String(event.data))
    ws.onclose = (event) => {
      if (this.ws !== ws) return
      this.drop()
      if (this.stopped) return
      if (event.code === 4001) return this.fail('Disconnected from the Mac.')
      const wait = Math.min(30_000, 1000 * 2 ** this.retry++)
      this.set({ s: 'connecting' })
      this.timer = window.setTimeout(() => this.connect(), wait)
    }
    window.clearInterval(this.pinger)
    // Keeps phone networks from dropping an idle connection; the relay answers.
    this.pinger = window.setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), 25_000)
  }

  /** iOS freezes pages in the background; check the line when it comes back. */
  wake(): void {
    if (this.stopped) return
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) this.connect()
    else if (this.session) void this.send({ t: 'ping' })
  }

  close(): void {
    this.stopped = true
    window.clearTimeout(this.timer)
    window.clearInterval(this.pinger)
    this.ws?.close()
    this.ws = null
    this.drop()
  }

  get ready(): boolean {
    return this.session !== null && this.status.s === 'ready'
  }

  async send(message: PhoneMessage): Promise<void> {
    const session = this.session
    const ws = this.ws
    if (!session || !ws || ws.readyState !== WebSocket.OPEN) return
    const frame = await session.seal(message)
    if (ws.readyState === WebSocket.OPEN) ws.send(frame)
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.session) return Promise.reject(new Error('Not connected to the Mac'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject })
      void this.send({ t: 'call', id, method, params })
    })
  }

  /** Pairing done: from now on this is an ordinary connection, with the app's handlers. */
  paired(handlers: Handlers): void {
    this.psk = undefined
    this.handlers = handlers
    this.set({ s: 'ready' })
  }

  private async handshake(): Promise<void> {
    this.session = null
    const start = await phoneHandshake(this.mac.keys, this.mac.macPublic, this.psk)
    this.pending = start.finish
    this.ws?.send(JSON.stringify(start.hello))
  }

  private async receive(text: string): Promise<void> {
    if (text === 'pong') return
    if (text.startsWith('{')) {
      let plain: { relay?: string; h?: number; refused?: string }
      try {
        plain = JSON.parse(text)
      } catch {
        return
      }
      if (plain.relay === 'offline') {
        this.session = null
        this.set({ s: 'offline' })
      } else if (plain.refused) {
        this.fail(
          plain.refused === 'pairing'
            ? 'That QR code has expired or was already used. Make a new one on the Mac.'
            : 'This phone is not paired with that Mac any more. Forget it here, then pair again from the Mac’s Settings.'
        )
      } else if (plain.relay === 'online') {
        void this.handshake()
      } else if (plain.h === 2 && this.pending) {
        const finish = this.pending
        this.pending = null
        try {
          const session = await finish(plain as Hello2)
          this.session = session
          await this.send({ t: 'hello', name: deviceName() })
          this.set(this.psk ? { s: 'confirm', code: session.code } : { s: 'ready' })
        } catch (err) {
          this.fail(err instanceof ChannelError ? err.message : 'Could not connect securely.')
        }
      }
      return
    }
    if (!this.session) return
    let message: MacMessage
    try {
      message = await this.session.open<MacMessage>(text)
    } catch {
      // Out of step: start a fresh channel rather than show garbage.
      this.ws?.close()
      return
    }
    if (message.t === 'res') {
      const call = this.calls.get(message.id)
      this.calls.delete(message.id)
      if (message.error !== undefined) call?.reject(new Error(message.error))
      else call?.resolve(message.result)
      return
    }
    if (message.t === 'bye') {
      this.fail(message.reason)
      return
    }
    this.handlers.message(message)
  }

  private fail(message: string): void {
    this.stopped = true
    window.clearTimeout(this.timer)
    this.ws?.close()
    this.drop()
    this.set({ s: 'failed', message })
  }

  private drop(): void {
    this.session = null
    this.pending = null
    for (const call of this.calls.values()) call.reject(new Error('The connection to the Mac dropped.'))
    this.calls.clear()
  }

  private set(status: LinkStatus): void {
    this.status = status
    this.handlers.status(status)
  }
}

/** What the Mac lists this phone as until it is renamed there. */
export function deviceName(): string {
  const ua = navigator.userAgent
  const device = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android phone' : 'Browser'
  const browser = /CriOS|Chrome/.test(ua) ? 'Chrome' : /FxiOS|Firefox/.test(ua) ? 'Firefox' : /Safari/.test(ua) ? 'Safari' : ''
  return browser ? `${device} ${browser}` : device
}

// ── storage ─────────────────────────────────────────────────────────────────

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('mrterminal', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('macs', { keyPath: 'room' })
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
}

async function tx<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await db()
  return new Promise((resolve, reject) => {
    const request = work(database.transaction('macs', mode).objectStore('macs'))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export const macs = {
  list: (): Promise<MacRecord[]> => tx('readonly', (s) => s.getAll() as IDBRequest<MacRecord[]>),
  put: (mac: MacRecord): Promise<unknown> => tx('readwrite', (s) => s.put(mac)),
  remove: (room: string): Promise<unknown> => tx('readwrite', (s) => s.delete(room))
}
