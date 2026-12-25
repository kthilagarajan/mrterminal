import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  exportKeyPair,
  fromB64u,
  generateKeyPair,
  importKeyPair,
  keyId,
  macHandshake,
  pairingFragment,
  randomBytes,
  toB64u,
  type Hello1,
  type Session
} from '@shared/remote/channel'
import {
  normalizeRelayUrl,
  relaySocketUrl,
  type MacMessage,
  type PairedPhone,
  type PhoneMessage,
  type RelayStatus,
  type RelayToDesk,
  type RemoteState
} from '@shared/remote/protocol'
import type { GlobalCommand } from '@shared/types'

/**
 * Phone access: keeps this computer connected to the user's relay (a
 * Cloudflare Worker, see relay/) and serves paired phones through it.
 *
 * The relay only carries sealed frames (shared/remote/channel.ts). This
 * module decides which phones may connect: the list of paired phones lives
 * here, in `~/.mrterminal/remote.json`, and removing a phone takes effect at
 * once whatever the relay does.
 *
 * A phone does what the app's own controls do: it calls the same `mrt`
 * control methods (run, open, restart, read…) and types into terminals with
 * the same `write` the window uses. Terminals it opens are shown on screen.
 */

export interface RemoteDeps {
  dir: string
  /** The `mrt` control methods (main/control.ts). */
  control: (method: string, params: Record<string, unknown>) => Promise<unknown>
  /** Asks the renderer, which owns the xterm buffers and their sizes. */
  renderer: (method: string, params: Record<string, unknown>) => Promise<unknown>
  ptys: { has: (id: string) => boolean; write: (id: string, data: string) => void }
  globalCommands: () => GlobalCommand[]
  version: string
  platform: string
  macName: string
  /** Encrypts the Mac's private key and relay token at rest (Keychain on macOS). */
  secrets: { seal: (text: string) => string; open: (text: string) => string }
  keepAwake: (on: boolean) => void
  onState: (state: RemoteState) => void
  WebSocket?: typeof WebSocket
}

interface Saved {
  enabled: boolean
  relayUrl: string
  room: string
  /** Proves to the relay that this computer owns the room (sealed at rest). */
  token: string
  /** The Mac's long-term key pair; the private half sealed at rest. */
  key: { priv: string; pub: string }
  phones: PairedPhone[]
}

interface Attachment {
  fit: boolean
  /** Output that arrived while the snapshot was being taken. */
  pending: string[] | null
  out: string
}

interface Conn {
  cid: string
  session: Session | null
  /** Pairing, not yet allowed: nothing but the hello is acted on. */
  pairing: boolean
  phone: PairedPhone | null
  name: string
  hello: boolean
  attached: Map<string, Attachment>
  flush: NodeJS.Timeout | null
  changed: NodeJS.Timeout | null
}

const PAIRING_MS = 2 * 60_000
const FLUSH_MS = 30
const FLUSH_BYTES = 256 * 1024

export class RemoteManager {
  private saved: Saved | null = null
  private mac: CryptoKeyPair | null = null
  private ws: WebSocket | null = null
  private relay: RelayStatus = 'off'
  private error: string | undefined
  private retry = 0
  private retryTimer: NodeJS.Timeout | null = null
  private pinger: NodeJS.Timeout | null = null
  private conns = new Map<string, Conn>()
  private pairing: { secret: Uint8Array; expiresAt: number; cid?: string; code?: string; timer: NodeJS.Timeout } | null = null
  /** Terminals sized by a phone: which connection holds them. */
  private sizedBy = new Map<string, string>()
  private readonly file: string
  private readonly WS: typeof WebSocket

  constructor(private deps: RemoteDeps) {
    this.file = join(deps.dir, 'remote.json')
    this.WS = deps.WebSocket ?? globalThis.WebSocket
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  async start(): Promise<void> {
    await this.load()
    if (this.saved?.enabled) this.connect()
    this.emit()
  }

  stop(): void {
    this.disconnect()
    this.deps.keepAwake(false)
  }

  state(): RemoteState {
    const s = this.saved
    const connected = new Set([...this.conns.values()].filter((c) => c.phone && c.hello).map((c) => c.phone!.id))
    return {
      enabled: s?.enabled ?? false,
      relayUrl: s?.relayUrl ?? '',
      relay: this.relay,
      error: this.error,
      phones: (s?.phones ?? []).map(({ publicKey: _, ...p }) => ({ ...p, connected: connected.has(p.id) })),
      pairing:
        this.pairing && s
          ? {
              url: `${s.relayUrl}/#${pairingFragment({ room: s.room, macPublic: fromB64u(s.key.pub), secret: this.pairing.secret })}`,
              expiresAt: this.pairing.expiresAt,
              pending: this.pairing.code
                ? { code: this.pairing.code, name: this.conns.get(this.pairing.cid ?? '')?.name ?? 'Phone' }
                : undefined
            }
          : undefined,
      keepAwake: !!s?.enabled
    }
  }

  async setRelayUrl(input: string): Promise<RemoteState> {
    const url = input.trim() ? normalizeRelayUrl(input) : ''
    if (url === null) throw new Error('That is not a web address. Paste the address wrangler printed, like https://mrterminal-relay.you.workers.dev')
    const s = await this.ensure()
    if (s.relayUrl !== url) {
      s.relayUrl = url
      this.save()
      if (s.enabled) this.reconnect()
    }
    this.emit()
    return this.state()
  }

  async setEnabled(on: boolean): Promise<RemoteState> {
    const s = await this.ensure()
    s.enabled = on
    this.save()
    if (on) this.connect()
    else {
      this.cancelPairing()
      this.disconnect()
    }
    this.emit()
    return this.state()
  }

  async startPairing(): Promise<RemoteState> {
    const s = await this.ensure()
    if (!s.relayUrl) throw new Error('Add your relay address first.')
    if (!s.enabled) await this.setEnabled(true)
    this.cancelPairing()
    const timer = setTimeout(() => this.cancelPairing(), PAIRING_MS)
    this.pairing = { secret: randomBytes(32), expiresAt: Date.now() + PAIRING_MS, timer }
    this.emit()
    return this.state()
  }

  cancelPairing(): void {
    if (!this.pairing) return
    clearTimeout(this.pairing.timer)
    const cid = this.pairing.code ? this.pairing.cid : undefined
    this.pairing = null
    const conn = cid ? this.conns.get(cid) : undefined
    if (conn?.pairing) void this.bye(conn, 'Pairing was cancelled on the Mac.')
    this.emit()
  }

  async answerPairing(allow: boolean, name: string): Promise<RemoteState> {
    const pairing = this.pairing
    const conn = pairing?.cid ? this.conns.get(pairing.cid) : undefined
    if (!pairing || !conn || !conn.session || !conn.pairing) {
      this.cancelPairing()
      throw new Error('The phone is no longer connected. Scan a new code.')
    }
    clearTimeout(pairing.timer)
    this.pairing = null
    if (!allow) {
      await this.bye(conn, 'Pairing was declined on the Mac.')
      this.emit()
      return this.state()
    }
    const s = this.saved!
    const publicKey = toB64u(conn.session.peer)
    const phone: PairedPhone = {
      id: await keyId(conn.session.peer),
      name: name.trim() || conn.name || 'Phone',
      publicKey,
      pairedAt: new Date().toISOString(),
      lastSeen: new Date().toISOString()
    }
    s.phones = [...s.phones.filter((p) => p.publicKey !== publicKey), phone]
    this.save()
    conn.pairing = false
    conn.phone = phone
    await this.send(conn, { t: 'paired', id: phone.id, mac: this.deps.macName })
    await this.sendInfo(conn)
    this.emit()
    return this.state()
  }

  async removePhone(id: string): Promise<RemoteState> {
    const s = await this.ensure()
    s.phones = s.phones.filter((p) => p.id !== id)
    this.save()
    for (const conn of this.conns.values()) if (conn.phone?.id === id) await this.bye(conn, 'This phone was removed on the Mac.')
    this.emit()
    return this.state()
  }

  async renamePhone(id: string, name: string): Promise<RemoteState> {
    const s = await this.ensure()
    const phone = s.phones.find((p) => p.id === id)
    if (phone && name.trim()) {
      phone.name = name.trim()
      this.save()
    }
    this.emit()
    return this.state()
  }

  /** Drop a phone's connection now; it stays paired and can connect again. */
  async disconnectPhone(id: string): Promise<RemoteState> {
    for (const conn of this.conns.values()) if (conn.phone?.id === id) await this.bye(conn, 'Disconnected from the Mac.')
    this.emit()
    return this.state()
  }

  /** Forget every phone and make a new room and key: old pairings and links stop working. */
  async reset(): Promise<RemoteState> {
    const s = await this.ensure()
    for (const conn of this.conns.values()) await this.bye(conn, 'Phone access was reset on the Mac.')
    this.cancelPairing()
    const fresh = await this.create()
    this.saved = { ...fresh, enabled: s.enabled, relayUrl: s.relayUrl }
    this.save()
    this.reconnect()
    this.emit()
    return this.state()
  }

  // ── events from the terminals ───────────────────────────────────────────

  onPtyData(id: string, data: string): void {
    for (const conn of this.conns.values()) {
      const a = conn.attached.get(id)
      if (!a) continue
      if (a.pending) a.pending.push(data)
      else {
        a.out += data
        this.scheduleFlush(conn, a.out.length > FLUSH_BYTES)
      }
    }
  }

  onPtyExit(id: string, code: number): void {
    for (const conn of this.conns.values()) {
      if (conn.attached.has(id)) {
        this.flushNow(conn)
        void this.send(conn, { t: 'exit', term: id, code })
      }
    }
    this.onChange()
  }

  /** The window resized a terminal (not a phone): phones showing it at the Mac's size follow. */
  onPtyResize(id: string, cols: number, rows: number): void {
    if (this.sizedBy.has(id)) return
    for (const conn of this.conns.values()) {
      const a = conn.attached.get(id)
      if (a && !a.fit) {
        this.flushNow(conn)
        void this.send(conn, { t: 'size', term: id, cols, rows })
      }
    }
  }

  /** A command started or stopped, a tab opened or closed. */
  onChange(): void {
    for (const conn of this.conns.values()) {
      if (!conn.hello || conn.pairing || conn.changed) continue
      conn.changed = setTimeout(() => {
        conn.changed = null
        void this.send(conn, { t: 'changed' })
      }, 300)
    }
  }

  // ── relay connection ────────────────────────────────────────────────────

  private connect(): void {
    const s = this.saved
    if (!s?.enabled) return
    this.deps.keepAwake(true)
    if (!s.relayUrl) {
      this.setRelay('error', 'Add your relay address to connect.')
      return
    }
    if (this.ws) return
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.setRelay('connecting')
    let ws: WebSocket
    try {
      ws = new this.WS(`${relaySocketUrl(s.relayUrl, 'desk', s.room)}?token=${encodeURIComponent(this.deps.secrets.open(s.token))}`)
    } catch (err) {
      this.setRelay('error', (err as Error).message)
      return
    }
    this.ws = ws
    let opened = false
    ws.onopen = () => {
      opened = true
      this.retry = 0
      this.setRelay('online')
    }
    ws.onmessage = (event) => void this.fromRelay(String(event.data))
    ws.onerror = () => {
      if (!opened) this.error = `Can't reach the relay at ${s.relayUrl}.`
    }
    ws.onclose = (event) => {
      if (this.ws !== ws) return
      this.ws = null
      this.dropAll()
      if (!this.saved?.enabled) return this.setRelay('off')
      if (event.code === 4000) this.error = 'Another copy of MrTerminal took over this relay room.'
      const wait = Math.min(30_000, 1000 * 2 ** this.retry++)
      this.setRelay(opened ? 'connecting' : 'error', opened ? undefined : this.error ?? `Can't reach the relay at ${s.relayUrl}.`)
      this.retryTimer = setTimeout(() => this.connect(), wait)
    }
    if (this.pinger) clearInterval(this.pinger)
    // Keeps home routers from dropping the idle line; the relay answers without waking.
    this.pinger = setInterval(() => {
      if (ws.readyState === this.WS.OPEN) ws.send('ping')
    }, 25_000)
  }

  private disconnect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.pinger) clearInterval(this.pinger)
    this.retryTimer = null
    this.pinger = null
    const ws = this.ws
    this.ws = null
    this.dropAll()
    ws?.close()
    this.setRelay('off')
    this.deps.keepAwake(false)
  }

  private reconnect(): void {
    this.disconnect()
    this.connect()
  }

  private setRelay(status: RelayStatus, error?: string): void {
    this.relay = status
    this.error = status === 'online' || status === 'off' ? undefined : error
    this.emit()
  }

  private toRelay(text: string): void {
    if (this.ws?.readyState === this.WS.OPEN) this.ws.send(text)
  }

  private async fromRelay(text: string): Promise<void> {
    if (text === 'pong') return
    let envelope: RelayToDesk
    try {
      envelope = JSON.parse(text)
    } catch {
      return
    }
    if (typeof envelope?.c !== 'string') return
    const { c } = envelope
    if ('open' in envelope) {
      this.drop(c)
      this.conns.set(c, {
        cid: c,
        session: null,
        pairing: false,
        phone: null,
        name: '',
        hello: false,
        attached: new Map(),
        flush: null,
        changed: null
      })
      return
    }
    if ('close' in envelope) {
      this.drop(c)
      this.emit()
      return
    }
    const conn = this.conns.get(c)
    if (!conn || typeof envelope.d !== 'string') return
    if (envelope.d.startsWith('{')) {
      let hello: Hello1 | undefined
      try {
        hello = JSON.parse(envelope.d) as Hello1
        await this.handshake(conn, hello)
      } catch {
        // Said in plain text: there is no channel to say it in. It tells
        // the phone only that this Mac refused it.
        const refused = hello?.pair ? 'pairing' : 'unknown'
        this.toRelay(JSON.stringify({ c: conn.cid, d: JSON.stringify({ refused }) }))
        this.kick(conn)
      }
      return
    }
    if (!conn.session) return
    try {
      await this.receive(conn, await conn.session.open<PhoneMessage>(envelope.d))
    } catch {
      this.kick(conn)
    }
  }

  private async handshake(conn: Conn, hello: Hello1): Promise<void> {
    this.release(conn)
    conn.attached.clear()
    conn.session = null
    conn.hello = false
    const s = this.saved!
    const mac = await this.macKey()
    const { answer, session } = await macHandshake(mac, hello, async (pp, pairing) => {
      if (pairing) {
        const p = this.pairing
        if (!p || Date.now() > p.expiresAt || (p.cid && p.cid !== conn.cid && this.conns.has(p.cid))) return null
        return { psk: p.secret }
      }
      const key = toB64u(pp)
      return s.phones.some((x) => x.publicKey === key) ? {} : null
    })
    conn.session = session
    conn.pairing = hello.pair === true
    if (conn.pairing && this.pairing) {
      this.pairing.cid = conn.cid
      this.pairing.code = session.code
    }
    const key = toB64u(session.peer)
    conn.phone = conn.pairing ? null : s.phones.find((x) => x.publicKey === key) ?? null
    this.toRelay(JSON.stringify({ c: conn.cid, d: JSON.stringify(answer) }))
  }

  private async receive(conn: Conn, message: PhoneMessage): Promise<void> {
    if (!conn.hello) {
      if (message.t !== 'hello') return this.kick(conn)
      conn.hello = true
      conn.name = String(message.name ?? '').slice(0, 60)
      if (conn.pairing) return this.emit()
      if (conn.phone) {
        conn.phone.lastSeen = new Date().toISOString()
        this.save()
      }
      await this.sendInfo(conn)
      this.emit()
      return
    }
    // Until the user clicks Allow, a pairing phone gets nothing.
    if (conn.pairing || !conn.phone) return
    // A phone removed while connected is cut off by removePhone; check anyway.
    if (!this.saved?.phones.some((p) => p.id === conn.phone!.id)) return this.kick(conn)

    switch (message.t) {
      case 'call':
        return this.call(conn, message.id, message.method, message.params ?? {})
      case 'attach':
        return this.attach(conn, message.term, message.cols, message.rows, message.fit)
      case 'resize':
        if (!conn.attached.has(message.term)) return
        conn.attached.get(message.term)!.fit = message.fit
        if (message.fit) await this.size(conn, message.term, message.cols, message.rows)
        return
      case 'detach':
        conn.attached.delete(message.term)
        if (this.sizedBy.get(message.term) === conn.cid) await this.unsize(message.term)
        return
      case 'in':
        if (typeof message.data === 'string' && this.deps.ptys.has(message.term)) this.deps.ptys.write(message.term, message.data)
        return
      case 'ping':
        return this.send(conn, { t: 'pong' })
    }
  }

  private async call(conn: Conn, id: number, method: string, params: Record<string, unknown>): Promise<void> {
    try {
      const result =
        method === 'globalCommands'
          ? this.deps.globalCommands().map((c) => ({ name: c.name, command: c.command }))
          : await this.deps.control(method, { ...params, context: {} })
      await this.send(conn, { t: 'res', id, result: result ?? null })
    } catch (err) {
      await this.send(conn, { t: 'res', id, error: (err as Error).message })
    }
  }

  private async attach(conn: Conn, term: string, cols: number, rows: number, fit: boolean): Promise<void> {
    // Shown on the Mac too, like anything an agent or mrt touches; this also
    // starts a terminal whose project has not been opened since launch.
    try {
      await this.deps.control('show', { terminal: term, context: {} })
    } catch (err) {
      await this.send(conn, { t: 'out', term, data: `\x1b[31m${(err as Error).message}\x1b[0m\r\n` })
      return
    }
    for (let i = 0; i < 30 && !this.deps.ptys.has(term); i++) await new Promise((r) => setTimeout(r, 100))

    const a: Attachment = { fit, pending: [], out: '' }
    conn.attached.set(term, a)
    if (fit) await this.size(conn, term, cols, rows)
    else if (this.sizedBy.get(term) === conn.cid) await this.unsize(term)
    let snap: { data: string; cols: number; rows: number }
    try {
      snap = (await this.deps.renderer('remote.snapshot', { terminalId: term })) as typeof snap
    } catch {
      snap = { data: '', cols, rows }
    }
    if (conn.attached.get(term) !== a) return
    await this.send(conn, { t: 'snap', term, ...snap })
    const pending = a.pending ?? []
    a.pending = null
    a.out += pending.join('')
    if (a.out) this.scheduleFlush(conn, true)
  }

  /** The terminal takes the phone's size, in the window too, so both show the same thing. */
  private async size(conn: Conn, term: string, cols: number, rows: number): Promise<void> {
    if (!(cols >= 10 && rows >= 3 && cols <= 500 && rows <= 300)) return
    this.sizedBy.set(term, conn.cid)
    await this.deps.renderer('remote.size', { terminalId: term, cols: Math.floor(cols), rows: Math.floor(rows) }).catch(() => undefined)
  }

  private async unsize(term: string): Promise<void> {
    this.sizedBy.delete(term)
    await this.deps.renderer('remote.size', { terminalId: term, cols: 0, rows: 0 }).catch(() => undefined)
  }

  /** Give back the window's own size for terminals this phone was sizing. */
  private release(conn: Conn): void {
    for (const [term, cid] of this.sizedBy) if (cid === conn.cid) void this.unsize(term)
  }

  // ── sending ─────────────────────────────────────────────────────────────

  private async send(conn: Conn, message: MacMessage): Promise<void> {
    if (!conn.session || this.conns.get(conn.cid) !== conn) return
    const frame = await conn.session.seal(message)
    this.toRelay(JSON.stringify({ c: conn.cid, d: frame }))
  }

  private sendInfo(conn: Conn): Promise<void> {
    return this.send(conn, { t: 'info', name: this.deps.macName, version: this.deps.version, platform: this.deps.platform })
  }

  private scheduleFlush(conn: Conn, now: boolean): void {
    if (now) return this.flushNow(conn)
    if (!conn.flush) conn.flush = setTimeout(() => this.flushNow(conn), FLUSH_MS)
  }

  private flushNow(conn: Conn): void {
    if (conn.flush) clearTimeout(conn.flush)
    conn.flush = null
    for (const [term, a] of conn.attached) {
      if (!a.out || a.pending) continue
      const data = a.out
      a.out = ''
      void this.send(conn, { t: 'out', term, data })
    }
  }

  private async bye(conn: Conn, reason: string): Promise<void> {
    await this.send(conn, { t: 'bye', reason }).catch(() => undefined)
    this.kick(conn)
  }

  private kick(conn: Conn): void {
    this.toRelay(JSON.stringify({ c: conn.cid, kick: true }))
    this.drop(conn.cid)
    this.emit()
  }

  private drop(cid: string): void {
    const conn = this.conns.get(cid)
    if (!conn) return
    if (conn.flush) clearTimeout(conn.flush)
    if (conn.changed) clearTimeout(conn.changed)
    this.release(conn)
    this.conns.delete(cid)
    if (this.pairing?.cid === cid) {
      this.pairing.cid = undefined
      this.pairing.code = undefined
    }
  }

  private dropAll(): void {
    for (const cid of [...this.conns.keys()]) this.drop(cid)
  }

  private emit(): void {
    this.deps.onState(this.state())
  }

  // ── storage ─────────────────────────────────────────────────────────────

  private async create(): Promise<Saved> {
    const pair = await generateKeyPair(true)
    const key = await exportKeyPair(pair)
    this.mac = pair
    return {
      enabled: false,
      relayUrl: '',
      room: toB64u(randomBytes(18)),
      token: this.deps.secrets.seal(toB64u(randomBytes(32))),
      key: { pub: key.pub, priv: this.deps.secrets.seal(key.priv) },
      phones: []
    }
  }

  private async ensure(): Promise<Saved> {
    if (!this.saved) {
      this.saved = await this.create()
      this.save()
    }
    return this.saved
  }

  private async macKey(): Promise<CryptoKeyPair> {
    if (!this.mac) {
      const s = this.saved!
      this.mac = await importKeyPair({ pub: s.key.pub, priv: this.deps.secrets.open(s.key.priv) })
    }
    return this.mac
  }

  private async load(): Promise<void> {
    if (!existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>
      if (typeof raw.room !== 'string' || typeof raw.token !== 'string' || typeof raw.key?.pub !== 'string') return
      this.saved = {
        enabled: raw.enabled === true,
        relayUrl: typeof raw.relayUrl === 'string' ? raw.relayUrl : '',
        room: raw.room,
        token: raw.token,
        key: raw.key,
        phones: Array.isArray(raw.phones) ? raw.phones.filter((p) => p && typeof p.publicKey === 'string' && typeof p.id === 'string') : []
      }
      await this.macKey()
    } catch (err) {
      // A key that no longer opens (copied from another computer): start over.
      console.error('mrterminal: phone access settings could not be read, starting fresh:', err)
      this.saved = null
      this.mac = null
    }
  }

  private save(): void {
    if (!this.saved) return
    mkdirSync(this.deps.dir, { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(this.saved, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
    try {
      chmodSync(this.file, 0o600)
    } catch {
      // not supported here (Windows)
    }
  }
}
