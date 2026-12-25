import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  powerSaveBlocker,
  safeStorage,
  shell,
  type MenuItemConstructorOptions
} from 'electron'
import { homedir, hostname } from 'node:os'
import { basename, join } from 'node:path'
import type { Config, MenuAction, PtyCreateOptions } from '@shared/types'
import { keysFor, type ShortcutId } from '@shared/shortcuts'
import { getTheme } from '@shared/themes'
import type { Server } from 'node:net'
import { readProjectFile } from './projectFile'
import { ConfigStore, configDir, socketPath } from './config'
import { createControl, serveControl } from './control'
import { installCli } from './cliInstall'
import { PtyManager } from './pty'
import { detectScripts } from './scripts'
import { listEditors, openInEditor } from './editors'
import { currentEnv, detectAgents, findProgram } from './programs'
import { Updater } from './updater'
import { RemoteManager } from './remote'

const isMac = process.platform === 'darwin'

let win: BrowserWindow | null = null
const store = new ConfigStore()

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

const ptys = new PtyManager(
  {
    data: (id, data) => {
      send('pty:data', { id, data })
      remote.onPtyData(id, data)
    },
    exit: (e) => {
      send('pty:exit', e)
      remote.onPtyExit(e.id, e.signal ? 1 : e.exitCode)
    },
    status: (s) => {
      send('pty:status', s)
      remote.onChange()
    }
  },
  () => store.get().settings.shell
)

const updater = new Updater((state) => send('update:state', state))

// ── mrt: the command-line tool talks to the app through the renderer ────────

let controlServer: Server | null = null
let nextRequest = 1
const pendingRequests = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()

function callRenderer(method: string, params: Record<string, unknown>): Promise<unknown> {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) {
    return Promise.reject(new Error('MrTerminal is still starting; try again in a moment.'))
  }
  const id = nextRequest++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id)
      reject(new Error('MrTerminal did not answer in time.'))
    }, 15000)
    pendingRequests.set(id, { resolve, reject, timer })
    send('control:request', { id, method, params })
  })
}

const control = createControl({ renderer: callRenderer, ptys, detectScripts, version: app.getVersion() })

// ── phone access: paired phones reach the terminals through the user's relay ──

let awake: number | null = null
const remote = new RemoteManager({
  dir: configDir,
  control,
  renderer: callRenderer,
  ptys,
  globalCommands: () => store.get().globalCommands,
  version: app.getVersion(),
  platform: process.platform,
  macName: hostname().replace(/\.local$/, ''),
  secrets: {
    // In the Keychain-backed store where there is one; otherwise the file's
    // own 0600 permissions are all that protects it.
    seal: (text) =>
      safeStorage.isEncryptionAvailable() ? `safe:${safeStorage.encryptString(text).toString('base64')}` : `plain:${text}`,
    open: (text) =>
      text.startsWith('safe:') ? safeStorage.decryptString(Buffer.from(text.slice(5), 'base64')) : text.replace(/^plain:/, '')
  },
  // A sleeping computer drops off the relay, so it stays awake while phones may connect.
  keepAwake: (on) => {
    if (on && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension')
    if (!on && awake !== null) {
      powerSaveBlocker.stop(awake)
      awake = null
    }
  },
  onState: (state) => send('remote:state', state)
})

function saveBounds(): void {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return
  const maximized = win.isMaximized()
  const bounds = maximized ? (store.get().window ?? win.getBounds()) : win.getBounds()
  store.setWindow({ ...bounds, maximized })
}

function createWindow(): void {
  const saved = store.get().window
  const theme = getTheme(store.get().settings.theme)
  nativeTheme.themeSource = theme.dark ? 'dark' : 'light'
  win = new BrowserWindow({
    width: saved?.width ?? 1320,
    height: saved?.height ?? 840,
    x: saved?.x,
    y: saved?.y,
    minWidth: 720,
    minHeight: 420,
    show: false,
    backgroundColor: theme.ui.bg,
    title: 'MrTerminal',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    // Centred in the 44px bar the sidebar head and the top bar share.
    trafficLightPosition: { x: 16, y: 15 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  if (saved?.maximized) win.maximize()

  win.once('ready-to-show', () => win?.show())
  win.on('resize', saveBounds)
  win.on('move', saveBounds)
  win.on('close', saveBounds)
  win.on('closed', () => {
    win = null
  })

  // Links printed in a terminal open in the real browser, never in the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// Quitting kills every terminal and whatever runs in it, and Cmd+Q sits
// next to Cmd+W and Cmd+A. The first press only shows a banner; a second
// one within the window quits.
const QUIT_CONFIRM_MS = 2000
let quitArmedAt = 0

function requestQuit(): void {
  if (!win || win.isDestroyed() || Date.now() - quitArmedAt < QUIT_CONFIRM_MS) return app.quit()
  quitArmedAt = Date.now()
  send('quit:armed', QUIT_CONFIRM_MS)
}

function buildMenu(): void {
  const key = (id: ShortcutId): string => keysFor(id, process.platform)
  const item = (label: string, action: MenuAction & ShortcutId): MenuItemConstructorOptions => ({
    label,
    accelerator: key(action),
    click: () => send('menu', action)
  })
  // Shown in the menu, caught by the renderer (see KEYS).
  const shown = (label: string, action: MenuAction & ShortcutId): MenuItemConstructorOptions => ({
    ...item(label, action),
    registerAccelerator: false
  })

  const quit: MenuItemConstructorOptions = {
    label: isMac ? `Quit ${app.name}` : 'Quit',
    accelerator: key('quit'),
    click: requestQuit
  }

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { label: 'Check for Updates…', click: () => send('menu', 'check-updates') },
              { type: 'separator' },
              item('Settings…', 'settings'),
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              quit
            ]
          } as MenuItemConstructorOptions
        ]
      : []),
    {
      label: 'Shell',
      submenu: [
        item('New Terminal', 'new-terminal'),
        item('Split Right', 'split-right'),
        item('Split Down', 'split-down'),
        { type: 'separator' },
        item('Restart Terminal', 'restart-terminal'),
        item('Clear', 'clear-terminal'),
        item('Close Terminal', 'close-terminal'),
        item('Reopen Closed Tab or Project', 'reopen-closed'),
        { type: 'separator' },
        shown('Next Tab', 'next-tab'),
        shown('Previous Tab', 'previous-tab'),
        { type: 'separator' },
        item('Add Project…', 'add-project'),
        { label: "Install 'mrt' Command…", click: () => void installCli(win) },
        ...(isMac ? [] : [{ type: 'separator' } as const, item('Settings…', 'settings'), quit])
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'copy', accelerator: key('copy') },
        { role: 'paste', accelerator: key('paste') },
        { role: 'selectAll', accelerator: key('select-all') },
        { type: 'separator' },
        item('Find…', 'find')
      ]
    },
    {
      label: 'View',
      submenu: [
        item('Toggle Sidebar', 'toggle-sidebar'),
        item('Toggle Compact Sidebar', 'toggle-compact'),
        { type: 'separator' },
        item('Bigger Text', 'zoom-in'),
        item('Smaller Text', 'zoom-out'),
        item('Default Text Size', 'zoom-reset'),
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' }
      ]
    },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function registerIpc(): void {
  ipcMain.handle('config:load', () => store.get())
  ipcMain.handle('project:file', (_e, path: string) => readProjectFile(path))
  ipcMain.on('config:save', (_e, config: Config) => store.set(config))
  ipcMain.on('config:save-sync', (event, config: Config) => {
    store.set(config)
    store.flush()
    event.returnValue = true
  })

  ipcMain.handle('dialog:pick-folder', async () => {
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      title: 'Add Project',
      buttonLabel: 'Add Project',
      properties: ['openDirectory', 'createDirectory']
    })
    const path = result.filePaths[0]
    return result.canceled || !path ? null : { path, name: basename(path) }
  })
  ipcMain.handle('scripts:detect', (_e, path: string) => detectScripts(path))
  ipcMain.on('chrome:set', (_e, background: string, dark: boolean) => {
    nativeTheme.themeSource = dark ? 'dark' : 'light'
    if (win && !win.isDestroyed() && /^#[0-9a-f]{6}$/i.test(background)) win.setBackgroundColor(background)
  })
  ipcMain.on('shell:reveal', (_e, path: string) => void shell.openPath(path))
  ipcMain.handle('editors:list', () => listEditors())
  ipcMain.handle('editors:open', (_e, id: string, path: string) => openInEditor(id, path))
  ipcMain.handle('programs:find', (_e, commands: string[]) => {
    const env = currentEnv()
    return commands.map((command) => findProgram(command, env))
  })
  ipcMain.handle('programs:agents', () => detectAgents(currentEnv()))

  ipcMain.handle('pty:create', (_e, opts: PtyCreateOptions) => ptys.create(opts))
  ipcMain.on('pty:write', (_e, id: string, data: string) => ptys.write(id, data))
  ipcMain.on('pty:resize', (_e, id: string, cols: number, rows: number) => {
    ptys.resize(id, cols, rows)
    remote.onPtyResize(id, cols, rows)
  })
  ipcMain.on('pty:kill', (_e, id: string) => ptys.kill(id))

  ipcMain.on('control:response', (_e, id: number, response: { result?: unknown; error?: string }) => {
    const pending = pendingRequests.get(id)
    if (!pending) return
    pendingRequests.delete(id)
    clearTimeout(pending.timer)
    if (response.error !== undefined) pending.reject(new Error(response.error))
    else pending.resolve(response.result)
  })

  ipcMain.handle('update:get', () => updater.get())
  ipcMain.handle('update:check', () => updater.check())
  ipcMain.on('update:install', () => void updater.install())

  ipcMain.handle('remote:get', () => remote.state())
  ipcMain.handle('remote:enable', (_e, on: boolean) => remote.setEnabled(on))
  ipcMain.handle('remote:relay', (_e, url: string) => remote.setRelayUrl(url))
  ipcMain.handle('remote:pair', () => remote.startPairing())
  ipcMain.handle('remote:pair-cancel', () => (remote.cancelPairing(), remote.state()))
  ipcMain.handle('remote:pair-answer', (_e, allow: boolean, name: string) => remote.answerPairing(allow, name))
  ipcMain.handle('remote:remove', (_e, id: string) => remote.removePhone(id))
  ipcMain.handle('remote:rename', (_e, id: string, name: string) => remote.renamePhone(id, name))
  ipcMain.handle('remote:disconnect', (_e, id: string) => remote.disconnectPhone(id))
  ipcMain.handle('remote:reset', () => remote.reset())

  ipcMain.on('env', (event) => {
    event.returnValue = { platform: process.platform, home: homedir() }
  })
}

if (!app.requestSingleInstanceLock()) {
  // Two instances would fight over the config file and re-run every command.
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  void app.whenReady().then(() => {
    registerIpc()
    buildMenu()
    createWindow()
    updater.start()
    controlServer = serveControl(socketPath, control)
    void remote.start()
  })

  // One window, and its terminals are the whole point: closing it quits.
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', () => {
    updater.stop()
    controlServer?.close()
    remote.stop()
    ptys.killAll()
    store.flush()
  })
}
