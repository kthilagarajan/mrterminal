import { DurableObject } from 'cloudflare:workers'
import { ROOM_PATTERN } from '../../src/shared/remote/protocol'

/**
 * The relay for MrTerminal phone access.
 *
 *   /ws/desk/<room>?token=…   the app on the computer (one at a time)
 *   /ws/phone/<room>          the phone page (a few at a time)
 *   everything else           the phone page itself (static files in public/)
 *
 * One Durable Object per room. It passes frames between the computer and the
 * phones and reads nothing but the small envelope that says which phone a
 * frame is for. The frames are sealed end to end by the two sides
 * (src/shared/remote/channel.ts), so the relay cannot read or change them,
 * and the computer decides which phones may connect, not the relay.
 */

interface Env {
  ROOMS: DurableObjectNamespace<Room>
  ASSETS: Fetcher
}

/** Frames bigger than this are dropped; the app sends output in small batches. */
const MAX_FRAME = 4 * 1024 * 1024
const MAX_PHONES = 8

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const m = /^\/ws\/(desk|phone)\/([^/]+)$/.exec(url.pathname)
    if (!m) return env.ASSETS.fetch(request)
    if (!ROOM_PATTERN.test(m[2])) return new Response('Not found', { status: 404 })
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 })
    return env.ROOMS.getByName(m[2]).fetch(request)
  }
} satisfies ExportedHandler<Env>

async function hash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // Keep-alives are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const role = url.pathname.startsWith('/ws/desk/') ? 'desk' : 'phone'
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)

    if (role === 'desk') {
      // The first computer to use a room claims it with a token only it
      // knows; after that only that token gets the computer's end.
      const token = url.searchParams.get('token') ?? ''
      if (token.length < 32) return new Response('Forbidden', { status: 403 })
      const stored = await this.ctx.storage.get<string>('desk')
      const presented = await hash(token)
      if (!stored) await this.ctx.storage.put('desk', presented)
      else if (!sameText(stored, presented)) return new Response('Forbidden', { status: 403 })

      for (const old of this.ctx.getWebSockets('desk')) old.close(4000, 'replaced')
      this.ctx.acceptWebSocket(server, ['desk'])
      // Phones that were waiting reconnect their channel now.
      for (const phone of this.ctx.getWebSockets('phone')) this.send(phone, JSON.stringify({ relay: 'online' }))
      // Tell the computer about phones that are already here.
      for (const phone of this.ctx.getWebSockets('phone')) {
        const c = this.cid(phone)
        if (c) this.send(server, JSON.stringify({ c, open: true }))
      }
    } else {
      if (this.ctx.getWebSockets('phone').length >= MAX_PHONES) return new Response('Too many phones', { status: 429 })
      const c = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      this.ctx.acceptWebSocket(server, ['phone', `p:${c}`])
      server.serializeAttachment({ c })
      const desk = this.desk()
      if (desk) this.send(desk, JSON.stringify({ c, open: true }))
      else this.send(server, JSON.stringify({ relay: 'offline' }))
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string' || message.length > MAX_FRAME) return
    if (this.ctx.getTags(ws).includes('desk')) {
      let envelope: { c?: unknown; d?: unknown; kick?: unknown }
      try {
        envelope = JSON.parse(message)
      } catch {
        return
      }
      if (typeof envelope.c !== 'string') return
      const phone = this.ctx.getWebSockets(`p:${envelope.c}`)[0]
      if (!phone) return
      if (envelope.kick === true) phone.close(4001, 'disconnected by the computer')
      else if (typeof envelope.d === 'string') this.send(phone, envelope.d)
      return
    }
    const c = this.cid(ws)
    const desk = this.desk()
    if (!c) return
    if (!desk) return this.send(ws, JSON.stringify({ relay: 'offline' }))
    this.send(desk, JSON.stringify({ c, d: message }))
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.left(ws)
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code)
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.left(ws)
  }

  private left(ws: WebSocket): void {
    if (this.ctx.getTags(ws).includes('desk')) {
      if (this.desk()) return // replaced by a newer connection
      for (const phone of this.ctx.getWebSockets('phone')) this.send(phone, JSON.stringify({ relay: 'offline' }))
      return
    }
    const c = this.cid(ws)
    const desk = this.desk()
    if (c && desk) this.send(desk, JSON.stringify({ c, close: true }))
  }

  private desk(): WebSocket | undefined {
    return this.ctx.getWebSockets('desk').find((ws) => ws.readyState === WebSocket.OPEN)
  }

  private cid(ws: WebSocket): string | undefined {
    return (ws.deserializeAttachment() as { c?: string } | null)?.c
  }

  private send(ws: WebSocket, text: string): void {
    try {
      ws.send(text)
    } catch {
      // the socket closed in the meantime
    }
  }
}
