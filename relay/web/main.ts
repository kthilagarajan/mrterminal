import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import './style.css'
import { generateKeyPair, parsePairingFragment } from '../../src/shared/remote/channel'
import type { MacMessage } from '../../src/shared/remote/protocol'
import type { AppState, ProjectInfo, TermInfo } from '../../src/shared/control'
import { MacLink, macs, type LinkStatus, type MacRecord } from './link'

/**
 * The phone page: pick a project, run something with one tap, or open a
 * terminal and type. Everything goes through the sealed channel to the Mac
 * (link.ts); the page keeps nothing but the pairing in IndexedDB.
 */

// ── tiny DOM helpers ────────────────────────────────────────────────────────

type Child = Node | string | null | undefined | false
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, unknown>> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value as EventListener)
    else if (key === 'class') el.className = String(value)
    else el.setAttribute(key, value === true ? '' : String(value))
  }
  for (const child of children) if (child) el.append(child)
  return el
}

const app = document.getElementById('app')!
function show(...nodes: Node[]): void {
  app.replaceChildren(...nodes)
}

/** A button that never takes focus, so the iPhone keyboard stays up. */
function key(label: string, onPress: () => void, extra: Record<string, unknown> = {}): HTMLButtonElement {
  const b = h('button', { class: 'key', type: 'button', ...extra }, label)
  b.addEventListener('pointerdown', (e) => e.preventDefault())
  b.addEventListener('click', onPress)
  return b
}

function toast(text: string): void {
  const el = h('div', { class: 'toast' }, text)
  document.body.append(el)
  window.setTimeout(() => el.remove(), 3200)
}

// ── state ───────────────────────────────────────────────────────────────────

let link: MacLink | null = null
let current: MacRecord | null = null
let state: AppState | null = null
let macName = ''
let view: 'home' | 'term' = 'home'
let openTerm: TermView | null = null

function statusText(status: LinkStatus): string {
  switch (status.s) {
    case 'connecting':
      return 'Connecting…'
    case 'offline':
      return 'Mac is offline: asleep, MrTerminal closed, or phone access off'
    case 'ready':
      return 'Connected'
    case 'confirm':
      return 'Check the code'
    case 'failed':
      return status.message
  }
}

function onStatus(status: LinkStatus): void {
  for (const el of document.querySelectorAll<HTMLElement>('[data-status]')) {
    el.dataset.status = status.s
    el.title = statusText(status)
  }
  const line = document.querySelector<HTMLElement>('.status-line')
  if (line) line.textContent = status.s === 'ready' ? '' : statusText(status)
  if (status.s === 'ready') {
    void refresh()
    openTerm?.reattach()
  }
  if (status.s === 'failed' && view === 'home') renderHome()
}

function onMessage(message: MacMessage): void {
  switch (message.t) {
    case 'info':
      macName = message.name
      if (current && current.name !== message.name) void macs.put({ ...current, name: message.name })
      document.querySelectorAll('.mac-name').forEach((el) => (el.textContent = message.name))
      break
    case 'changed':
      scheduleRefresh()
      break
    case 'snap':
    case 'out':
    case 'size':
    case 'exit':
      openTerm?.receive(message)
      break
  }
}

let refreshTimer = 0
function scheduleRefresh(): void {
  window.clearTimeout(refreshTimer)
  refreshTimer = window.setTimeout(() => void refresh(), 250)
}

async function refresh(): Promise<void> {
  if (!link?.ready) return
  try {
    state = await link.call<AppState>('status')
    if (view === 'home') renderHome()
    else openTerm?.updateHeader()
  } catch (err) {
    toast((err as Error).message)
  }
}

function findTerm(id: string): { project: ProjectInfo; term: TermInfo } | null {
  for (const project of state?.projects ?? []) {
    const term = project.terminals.find((t) => t.id === id)
    if (term) return { project, term }
  }
  return null
}

function connectTo(mac: MacRecord): void {
  link?.close()
  current = mac
  macName = mac.name
  localStorage.setItem('mrt.mac', mac.room)
  link = new MacLink(mac, { status: onStatus, message: onMessage })
  link.connect()
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') link?.wake()
})

// ── pairing ─────────────────────────────────────────────────────────────────

async function pair(hash: string): Promise<void> {
  const offer = parsePairingFragment(hash)
  // The secret is in the address; take it out of the history right away.
  history.replaceState(null, '', location.pathname)
  if (!offer) return void renderEmpty('That pairing link is incomplete. Make a new QR code on the Mac.')

  const keys = await generateKeyPair(false)
  const code = h('div', { class: 'code' }, '······')
  const line = h('p', { class: 'muted' }, 'Connecting to your Mac…')
  show(
    h(
      'main',
      { class: 'center' },
      h('h1', {}, 'Pair with your Mac'),
      line,
      code,
      h('p', { class: 'muted small' }, 'Check that the Mac shows the same six digits, then click Allow there.')
    )
  )
  const record: MacRecord = { room: offer.room, macPublic: offer.macPublic, keys, name: 'Mac', pairedAt: new Date().toISOString() }
  link?.close()
  link = new MacLink(
    record,
    {
      status: (status) => {
        if (status.s === 'confirm') {
          code.textContent = `${status.code.slice(0, 3)} ${status.code.slice(3)}`
          line.textContent = 'Waiting for you to click Allow on the Mac…'
        } else if (status.s === 'failed') {
          line.textContent = status.message
          code.textContent = '—'
        } else if (status.s === 'offline') {
          line.textContent = 'The Mac is not connected. Turn on Phone access in MrTerminal’s Settings.'
        }
      },
      message: (message) => {
        if (message.t === 'paired') {
          const saved = { ...record, name: message.mac }
          void macs.put(saved).then(() => {
            current = saved
            macName = saved.name
            localStorage.setItem('mrt.mac', saved.room)
            view = 'home'
            renderHome()
            link?.paired({ status: onStatus, message: onMessage })
            toast(`Paired with ${saved.name}`)
          })
        } else onMessage(message)
      }
    },
    offer.secret
  )
  link.connect()
}

function renderEmpty(note?: string): void {
  show(
    h(
      'main',
      { class: 'center' },
      h('h1', {}, 'MrTerminal'),
      note && h('p', { class: 'warn' }, note),
      h('p', {}, 'Use the terminals on your Mac from this phone.'),
      h(
        'ol',
        { class: 'steps' },
        h('li', {}, 'On the Mac, open MrTerminal Settings, then Phone.'),
        h('li', {}, 'Turn on Phone access and click Pair a phone.'),
        h('li', {}, 'Scan the QR code with this phone’s camera.')
      ),
      h('p', { class: 'muted small' }, 'Tip: after pairing, use Share, then Add to Home Screen, to keep it like an app.')
    )
  )
}

// ── home: projects and quick actions ────────────────────────────────────────

function dot(term: TermInfo): string {
  if (term.shellExitCode !== undefined) return 'dot dot-bad'
  if (term.running) return 'dot dot-run'
  if (term.lastCommand && term.lastCommand.exitCode !== null && term.lastCommand.exitCode !== 0) return 'dot dot-warn'
  return 'dot'
}

function header(title: Node, ...right: Node[]): HTMLElement {
  return h(
    'header',
    { class: 'bar' },
    h('div', { class: 'bar-title' }, title),
    h('span', { class: 'status-dot', 'data-status': link?.status.s ?? 'connecting' }),
    ...right
  )
}

function renderHome(): void {
  view = 'home'
  openTerm = null
  const status = link?.status ?? { s: 'connecting' as const }
  const list = h('div', { class: 'projects' })
  if (!state && status.s !== 'failed') list.append(h('p', { class: 'muted center-text' }, 'Loading projects…'))
  for (const project of state?.projects ?? []) list.append(projectCard(project))
  if (state && state.projects.length === 0) list.append(h('p', { class: 'muted center-text' }, 'No projects yet. Add one on the Mac.'))
  if (status.s === 'failed' && current) {
    const mac = current
    list.prepend(
      h(
        'div',
        { class: 'failed' },
        h('p', {}, status.message),
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'btn', type: 'button', onclick: () => link?.connect() }, 'Try again'),
          h(
            'button',
            {
              class: 'btn btn-danger',
              type: 'button',
              onclick: async () => {
                await macs.remove(mac.room)
                link?.close()
                link = null
                current = null
                state = null
                void start()
              }
            },
            'Forget this Mac'
          )
        )
      )
    )
  }
  if (state && !state.ready) list.prepend(h('p', { class: 'warn' }, 'The Mac is asking how to restore the last session. Answer it there first.'))

  show(
    header(h('span', { class: 'mac-name' }, macName || current?.name || 'Mac'), key('⋯', () => macMenu())),
    h('div', { class: 'status-line' }, status.s === 'ready' ? '' : statusText(status)),
    h('main', { class: 'scroll' }, list)
  )
}

function projectCard(project: ProjectInfo): HTMLElement {
  const terms = project.terminals.map((t) =>
    h(
      'button',
      { class: 'term-row', type: 'button', onclick: () => openTerminal(t.id) },
      h('span', { class: dot(t) }),
      h('span', { class: 'term-title' }, t.title),
      h('span', { class: 'term-sub' }, t.running ? t.process || 'running' : t.command ?? t.last ?? '')
    )
  )
  return h(
    'section',
    { class: project.active ? 'project project-active' : 'project' },
    h(
      'div',
      { class: 'project-head' },
      h('div', {}, h('div', { class: 'project-name' }, project.name), h('div', { class: 'project-path' }, project.path)),
      h('button', { class: 'btn', type: 'button', onclick: () => void runSheet(project) }, 'Run ▾')
    ),
    ...terms,
    project.terminals.length === 0 ? h('p', { class: 'muted small pad' }, 'No terminals open.') : null
  )
}

interface ScriptGroup {
  source: string
  scripts: { name: string; command: string; cwd?: string }[]
}

async function runSheet(project: ProjectInfo): Promise<void> {
  if (!link?.ready) return
  const body = h('div', { class: 'sheet-body' }, h('p', { class: 'muted' }, 'Loading…'))
  const sheet = openSheet(`Run in ${project.name}`, body)
  try {
    const [scripts, agents] = await Promise.all([
      link.call<{ groups: ScriptGroup[]; commands: { name: string; command: string }[] }>('scripts', { project: project.id }),
      link.call<{ name: string; command: string }[]>('globalCommands')
    ])
    const item = (label: string, sub: string, action: () => Promise<unknown>) =>
      h(
        'button',
        {
          class: 'sheet-item',
          type: 'button',
          onclick: async () => {
            sheet.remove()
            try {
              const result = (await action()) as { terminal?: TermInfo; id?: string }
              const id = result?.terminal?.id ?? result?.id
              await refresh()
              if (id) openTerminal(id)
            } catch (err) {
              toast((err as Error).message)
            }
          }
        },
        h('span', {}, label),
        h('small', {}, sub)
      )
    const sections: Node[] = []
    const run = (target: string) => () => link!.call('run', { project: project.id, target })
    if (scripts.commands.length) {
      sections.push(h('h3', {}, 'Commands'), ...scripts.commands.map((c) => item(c.name, c.command, run(c.command))))
    }
    for (const group of scripts.groups) {
      if (!group.scripts.length) continue
      sections.push(
        h('h3', {}, group.source),
        ...group.scripts.map((s) =>
          item(s.name, s.command, () => link!.call('run', { project: project.id, target: s.name, cwd: s.cwd }))
        )
      )
    }
    if (agents.length) {
      sections.push(
        h('h3', {}, 'Agents and global commands'),
        ...agents.map((a) => item(a.name, a.command, () => link!.call('open', { project: project.id, command: a.command, title: a.name, new: true })))
      )
    }
    sections.push(
      h('h3', {}, 'Terminal'),
      item('New terminal', 'A plain shell in the project folder', () => link!.call('open', { project: project.id, new: true }))
    )
    body.replaceChildren(...sections)
  } catch (err) {
    body.replaceChildren(h('p', { class: 'warn' }, (err as Error).message))
  }
}

function openSheet(title: string, body: HTMLElement): HTMLElement {
  const sheet = h(
    'div',
    { class: 'sheet-backdrop', onclick: (e: Event) => e.target === sheet && sheet.remove() },
    h('div', { class: 'sheet' }, h('div', { class: 'sheet-head' }, h('strong', {}, title), key('Close', () => sheet.remove())), body)
  )
  document.body.append(sheet)
  return sheet
}

function macMenu(): void {
  const body = h('div', { class: 'sheet-body' })
  const sheet = openSheet('Macs', body)
  void macs.list().then((list) => {
    body.replaceChildren(
      ...list.map((mac) =>
        h(
          'div',
          { class: 'sheet-row' },
          h(
            'button',
            {
              class: 'sheet-item',
              type: 'button',
              onclick: () => {
                sheet.remove()
                state = null
                connectTo(mac)
                renderHome()
              }
            },
            h('span', {}, mac.name + (mac.room === current?.room ? ' (this one)' : '')),
            h('small', {}, `Paired ${new Date(mac.pairedAt).toLocaleDateString()}`)
          ),
          key('Forget', async () => {
            if (!confirm(`Forget ${mac.name}? You will need to scan a new QR code to use it again.`)) return
            await macs.remove(mac.room)
            sheet.remove()
            if (mac.room === current?.room) {
              link?.close()
              link = null
              current = null
              state = null
              void start()
            }
          }, { class: 'key key-danger' })
        )
      ),
      h('p', { class: 'muted small' }, 'To add another Mac, scan the QR code in its MrTerminal Settings.')
    )
  })
}

// ── a terminal ──────────────────────────────────────────────────────────────

const FIT_KEY = 'mrt.fit'
const FONT_KEY = 'mrt.font'

function openTerminal(id: string): void {
  view = 'term'
  openTerm = new TermView(id)
}

/** Ctrl and Alt on the key bar stay pressed for the next key typed. */
const mods = { ctrl: false, alt: false }

function withMods(data: string): string {
  let out = data
  if (mods.ctrl && out.length === 1) {
    const c = out.toUpperCase().charCodeAt(0)
    if (c >= 64 && c <= 95) out = String.fromCharCode(c - 64)
    else if (out === ' ') out = '\x00'
    else if (out === '?') out = '\x7f'
  }
  if (mods.alt) out = `\x1b${out}`
  return out
}

class TermView {
  private term: Terminal
  private fitter = new FitAddon()
  private host: HTMLElement
  private wrap: HTMLElement
  private title: HTMLElement
  private fit = localStorage.getItem(FIT_KEY) !== 'off'
  private fontSize = Number(localStorage.getItem(FONT_KEY)) || 12
  private attached = false
  private resizeFrame = 0
  private ctrlKey: HTMLButtonElement
  private altKey: HTMLButtonElement
  private fitKey: HTMLButtonElement
  private observer: ResizeObserver

  constructor(private id: string) {
    this.term = new Terminal({
      fontSize: this.fontSize,
      fontFamily: 'ui-monospace, Menlo, "SF Mono", monospace',
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: { background: '#0f1115', foreground: '#e6e6e6', cursor: '#e6e6e6', selectionBackground: '#3a4a6b' }
    })
    this.term.loadAddon(this.fitter)

    this.host = h('div', { class: 'xterm-host' })
    this.wrap = h('div', { class: 'term-wrap' }, this.host)
    this.title = h('div', { class: 'bar-title' })
    this.ctrlKey = key('Ctrl', () => this.toggle('ctrl'))
    this.altKey = key('Alt', () => this.toggle('alt'))
    this.fitKey = key('Fit', () => this.setFit(!this.fit), { title: 'Fit the terminal to this screen' })
    this.fitKey.classList.toggle('on', this.fit)

    const send = (data: string) => () => this.input(data)
    const bar = h(
      'div',
      { class: 'keybar' },
      key('Esc', send('\x1b')),
      key('Tab', send('\t')),
      this.ctrlKey,
      this.altKey,
      key('↑', send('\x1b[A')),
      key('↓', send('\x1b[B')),
      key('←', send('\x1b[D')),
      key('→', send('\x1b[C')),
      key('^C', send('\x03'), { class: 'key key-accent' }),
      key('^D', send('\x04')),
      key('^Z', send('\x1a')),
      key('^L', send('\x0c')),
      key('^R', send('\x12')),
      key('|', send('|')),
      key('~', send('~')),
      key('/', send('/')),
      key('-', send('-')),
      key('Home', send('\x1b[H')),
      key('End', send('\x1b[F')),
      key('PgUp', send('\x1b[5~')),
      key('PgDn', send('\x1b[6~')),
      key('Paste', () => void this.paste()),
      key('⌨︎', () => this.toggleKeyboard(), { title: 'Show or hide the keyboard' })
    )

    show(
      header(
        this.title,
        this.fitKey,
        key('A−', () => this.zoom(-1)),
        key('A+', () => this.zoom(1)),
        key('⋯', () => this.menu())
      ),
      h('div', { class: 'status-line' }),
      this.wrap,
      bar
    )
    // Back sits before the title.
    document.querySelector('.bar')!.prepend(key('‹', () => this.close(), { class: 'key key-back', title: 'Projects' }))
    this.updateHeader()

    this.term.open(this.host)
    this.term.onData((data) => {
      this.input(withMods(data))
      this.clearMods()
    })
    this.touchScroll()
    this.observer = new ResizeObserver(() => {
      cancelAnimationFrame(this.resizeFrame)
      this.resizeFrame = requestAnimationFrame(() => this.layout())
    })
    this.observer.observe(this.wrap)
    this.layout()
    this.reattach()
    this.term.focus()
  }

  updateHeader(): void {
    const found = findTerm(this.id)
    this.title.replaceChildren(
      h('span', { class: found ? dot(found.term) : 'dot' }),
      h('span', {}, found ? `${found.term.title}` : 'Terminal'),
      h('small', {}, found ? ` · ${found.project.name}` : '')
    )
  }

  reattach(): void {
    if (!link?.ready) return
    this.attached = true
    void link.send({ t: 'attach', term: this.id, cols: this.term.cols, rows: this.term.rows, fit: this.fit })
  }

  receive(message: MacMessage): void {
    if (!('term' in message) || message.term !== this.id) return
    switch (message.t) {
      case 'snap':
        this.term.reset()
        if (!this.fit || message.cols !== this.term.cols || message.rows !== this.term.rows) {
          if (!this.fit) this.term.resize(message.cols, message.rows)
        }
        this.term.write(message.data)
        this.sizeHost()
        break
      case 'out':
        this.term.write(message.data)
        break
      case 'size':
        if (!this.fit) {
          this.term.resize(message.cols, message.rows)
          this.sizeHost()
        }
        break
      case 'exit':
        this.term.write(`\r\n\x1b[2m[shell exited with code ${message.code}]\x1b[0m\r\n`)
        break
    }
  }

  private input(data: string): void {
    void link?.send({ t: 'in', term: this.id, data })
  }

  private toggle(which: 'ctrl' | 'alt'): void {
    mods[which] = !mods[which]
    this.ctrlKey.classList.toggle('on', mods.ctrl)
    this.altKey.classList.toggle('on', mods.alt)
    this.term.focus()
  }

  private clearMods(): void {
    if (!mods.ctrl && !mods.alt) return
    mods.ctrl = mods.alt = false
    this.ctrlKey.classList.remove('on')
    this.altKey.classList.remove('on')
  }

  private toggleKeyboard(): void {
    const textarea = this.host.querySelector('textarea')
    if (document.activeElement === textarea) textarea?.blur()
    else this.term.focus()
  }

  private async paste(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText()
      if (text) this.term.paste(text)
    } catch {
      const text = prompt('Paste here')
      if (text) this.term.paste(text)
    }
  }

  private setFit(on: boolean): void {
    this.fit = on
    localStorage.setItem(FIT_KEY, on ? 'on' : 'off')
    this.fitKey.classList.toggle('on', on)
    this.layout()
    // Not fitting: the Mac's own size comes back with a fresh snapshot.
    this.reattach()
  }

  private zoom(step: number): void {
    this.fontSize = Math.min(22, Math.max(6, this.fontSize + step))
    localStorage.setItem(FONT_KEY, String(this.fontSize))
    this.term.options.fontSize = this.fontSize
    this.layout()
  }

  /** Fitting: the terminal takes this screen's size, and the Mac's follows. */
  private layout(): void {
    if (this.fit) {
      this.host.style.width = ''
      this.host.style.height = ''
      const before = `${this.term.cols}x${this.term.rows}`
      try {
        this.fitter.fit()
      } catch {
        return
      }
      if (this.attached && `${this.term.cols}x${this.term.rows}` !== before) {
        void link?.send({ t: 'resize', term: this.id, cols: this.term.cols, rows: this.term.rows, fit: true })
      }
    } else this.sizeHost()
  }

  /** Not fitting: the terminal keeps the Mac's width and the page scrolls sideways. */
  private sizeHost(): void {
    if (this.fit) return
    const dims = this.fitter.proposeDimensions()
    const box = this.wrap.getBoundingClientRect()
    if (!dims || !dims.cols) return
    const cellW = box.width / dims.cols
    const cellH = box.height / dims.rows
    this.host.style.width = `${Math.ceil(this.term.cols * cellW) + 4}px`
    this.host.style.height = `${Math.ceil(this.term.rows * cellH) + 4}px`
  }

  /** A finger drag scrolls back through output, or scrolls a full-screen app that asks for the mouse. */
  private touchScroll(): void {
    let lastY = 0
    let moved = 0
    this.wrap.addEventListener(
      'touchstart',
      (e) => {
        lastY = e.touches[0].clientY
        moved = 0
      },
      { passive: true }
    )
    this.wrap.addEventListener(
      'touchmove',
      (e) => {
        const y = e.touches[0].clientY
        moved += lastY - y
        lastY = y
        const cell = this.host.querySelector('.xterm-rows > div')?.getBoundingClientRect().height || this.fontSize * 1.2
        const lines = Math.trunc(moved / cell)
        if (!lines) return
        moved -= lines * cell
        const buffer = this.term.buffer.active
        if (buffer.type === 'normal') {
          this.term.scrollLines(lines)
        } else if (this.term.modes.mouseTrackingMode !== 'none') {
          // SGR wheel events, which full-screen apps such as vim, less and htop read.
          const code = lines < 0 ? 64 : 65
          this.input(`\x1b[<${code};1;1M`.repeat(Math.abs(lines)))
        } else {
          this.input((lines < 0 ? '\x1b[A' : '\x1b[B').repeat(Math.abs(lines)))
        }
        if (e.cancelable) e.preventDefault()
      },
      { passive: false }
    )
  }

  private menu(): void {
    const found = findTerm(this.id)
    const item = (label: string, sub: string, action: () => unknown) =>
      h(
        'button',
        {
          class: 'sheet-item',
          type: 'button',
          onclick: () => {
            sheet.remove()
            void Promise.resolve(action()).catch((err: Error) => toast(err.message))
          }
        },
        h('span', {}, label),
        h('small', {}, sub)
      )
    const sheet = openSheet(
      found?.term.title ?? 'Terminal',
      h(
        'div',
        { class: 'sheet-body' },
        item('Select text', 'Show the output as text you can select and copy', () => this.selectText()),
        item('Restart', found?.term.command ?? found?.term.last ? `Run ${found?.term.command ?? found?.term.last} again` : 'Start the shell again', () =>
          link?.call('restart', { terminal: this.id }).then(() => window.setTimeout(() => this.reattach(), 600))
        ),
        item('Show on the Mac', 'Bring this terminal to the front on the Mac', () => link?.call('show', { terminal: this.id })),
        item('Close terminal', 'Close the tab on the Mac', async () => {
          if (!confirm('Close this terminal on the Mac? Whatever runs in it stops.')) return
          await link?.call('close', { terminal: this.id })
          this.close()
        })
      )
    )
  }

  private selectText(): void {
    const buffer = this.term.buffer.active
    const lines: string[] = []
    for (let i = Math.max(0, buffer.length - 2000); i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
    while (lines.length && !lines[lines.length - 1]) lines.pop()
    const pre = h('pre', { class: 'select-text' }, lines.join('\n'))
    const overlay = h(
      'div',
      { class: 'select-overlay' },
      h(
        'div',
        { class: 'bar' },
        h('div', { class: 'bar-title' }, 'Select text'),
        key('Copy all', () => void navigator.clipboard.writeText(pre.textContent ?? '').then(() => toast('Copied'))),
        key('Done', () => overlay.remove())
      ),
      pre
    )
    document.body.append(overlay)
    pre.scrollTop = pre.scrollHeight
  }

  close(): void {
    void link?.send({ t: 'detach', term: this.id })
    this.observer.disconnect()
    this.term.dispose()
    openTerm = null
    renderHome()
    void refresh()
  }
}

// ── keyboard-aware height (iOS keeps the layout viewport when the keyboard opens) ──

function fitViewport(): void {
  const vv = window.visualViewport
  document.documentElement.style.setProperty('--vh', `${vv ? vv.height : window.innerHeight}px`)
  if (vv) window.scrollTo(0, 0)
}
window.visualViewport?.addEventListener('resize', fitViewport)
window.visualViewport?.addEventListener('scroll', fitViewport)
fitViewport()

// ── start ───────────────────────────────────────────────────────────────────

async function start(): Promise<void> {
  if (location.hash.startsWith('#pair=')) return pair(location.hash)
  const list = await macs.list()
  if (!list.length) return renderEmpty()
  const last = localStorage.getItem('mrt.mac')
  connectTo(list.find((m) => m.room === last) ?? list[0])
  renderHome()
}

window.addEventListener('hashchange', () => {
  if (location.hash.startsWith('#pair=')) void pair(location.hash)
})

void start()
