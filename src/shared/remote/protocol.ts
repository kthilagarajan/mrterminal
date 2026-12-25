/**
 * What travels inside the sealed channel (`channel.ts`) between the app and a
 * paired phone, and the plain envelope the relay adds around it.
 */

// ── relay envelope (the only part the relay reads) ─────────────────────────

/** Relay → Mac: a phone connected, sent a frame, or left. `c` names the phone's connection. */
export type RelayToDesk = { c: string; open: true } | { c: string; close: true } | { c: string; d: string }

/** Mac → relay: a frame for one phone, or drop that phone. */
export type DeskToRelay = { c: string; d: string } | { c: string; kick: true }

/** Relay → phone, sent in plain text: whether the Mac is connected. */
export interface RelayNotice {
  relay: 'online' | 'offline'
}

/** Room ids are random and long, so they cannot be guessed. */
export const ROOM_PATTERN = /^[A-Za-z0-9_-]{22,64}$/

// ── inside the channel ─────────────────────────────────────────────────────

/** Phone → Mac. */
export type PhoneMessage =
  /** Always the first sealed message. */
  | { t: 'hello'; name: string }
  /** Any `mrt` control method (status, scripts, run, open, keys, restart, read…), or `globalCommands`. */
  | { t: 'call'; id: number; method: string; params?: Record<string, unknown> }
  /**
   * Start showing a terminal: the Mac answers with `snap` and then streams
   * `out`. With `fit`, the terminal takes the phone's size while it is shown.
   */
  | { t: 'attach'; term: string; cols: number; rows: number; fit: boolean }
  | { t: 'resize'; term: string; cols: number; rows: number; fit: boolean }
  | { t: 'detach'; term: string }
  /** Keystrokes and pastes, exactly as a terminal would send them. */
  | { t: 'in'; term: string; data: string }
  | { t: 'ping' }

/** Mac → phone. */
export type MacMessage =
  | { t: 'info'; name: string; version: string; platform: string }
  | { t: 'res'; id: number; result?: unknown; error?: string }
  /** The terminal as it is on screen now, scrollback and colours included. */
  | { t: 'snap'; term: string; data: string; cols: number; rows: number }
  | { t: 'out'; term: string; data: string }
  /** The terminal's size changed on the Mac (only sent when the phone is not fitting it). */
  | { t: 'size'; term: string; cols: number; rows: number }
  | { t: 'exit'; term: string; code: number }
  /** Something in the project list changed (a command started or stopped, a tab opened). */
  | { t: 'changed' }
  /** Pairing: the user clicked Allow on the Mac. */
  | { t: 'paired'; id: string; mac: string }
  /** Pairing refused, phone removed, or disconnected from the Mac. */
  | { t: 'bye'; reason: string }
  | { t: 'pong' }

// ── the app's view (Settings, title bar) ───────────────────────────────────

export interface PairedPhone {
  id: string
  name: string
  /** The phone's long-term public key (base64url, 65 bytes). */
  publicKey: string
  pairedAt: string
  lastSeen?: string
}

export type RelayStatus = 'off' | 'connecting' | 'online' | 'error'

export interface RemoteState {
  enabled: boolean
  relayUrl: string
  relay: RelayStatus
  error?: string
  phones: (Omit<PairedPhone, 'publicKey'> & { connected: boolean })[]
  /** While a QR code is on screen. */
  pairing?: {
    url: string
    expiresAt: number
    /** A phone scanned it: show its code and ask Allow / Deny. */
    pending?: { code: string; name: string }
  }
  /** The Mac is kept awake while phone access is on. */
  keepAwake: boolean
}

/** `https://x.workers.dev/` → `https://x.workers.dev`; anything not http(s) → null. */
export function normalizeRelayUrl(input: string): string | null {
  const text = input.trim()
  if (!text) return null
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return `${url.protocol}//${url.host}`
  } catch {
    return null
  }
}

/** The WebSocket address of a relay page address. */
export function relaySocketUrl(relayUrl: string, role: 'desk' | 'phone', room: string): string {
  return `${relayUrl.replace(/^http/, 'ws')}/ws/${role}/${room}`
}
