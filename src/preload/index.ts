import { contextBridge, ipcRenderer } from 'electron'
import type {
  Config,
  EditorInfo,
  GlobalCommand,
  MenuAction,
  Project,
  PtyCreateOptions,
  PtyExit,
  PtyStatus,
  ScriptGroup,
  UpdateState
} from '@shared/types'
import type { RemoteState } from '@shared/remote/protocol'

function on<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_e: unknown, payload: T): void => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const env = ipcRenderer.sendSync('env') as { platform: string; home: string }

const api = {
  platform: env.platform,
  home: env.home,
  config: {
    load: (): Promise<Config> => ipcRenderer.invoke('config:load'),
    save: (config: Config): void => ipcRenderer.send('config:save', config),
    saveSync: (config: Config): void => void ipcRenderer.sendSync('config:save-sync', config),
    /** What a project folder's own `.mrterminal/project.json` says, if it has one. */
    projectFile: (path: string): Promise<Partial<Project> | null> => ipcRenderer.invoke('project:file', path)
  },
  pickFolder: (): Promise<{ path: string; name: string } | null> => ipcRenderer.invoke('dialog:pick-folder'),
  detectScripts: (path: string): Promise<ScriptGroup[]> => ipcRenderer.invoke('scripts:detect', path),
  /** Match the native window (background, title bar buttons) to the theme. */
  setChrome: (background: string, dark: boolean): void => ipcRenderer.send('chrome:set', background, dark),
  reveal: (path: string): void => ipcRenderer.send('shell:reveal', path),
  editors: {
    list: (): Promise<EditorInfo[]> => ipcRenderer.invoke('editors:list'),
    open: (id: string, path: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('editors:open', id, path)
  },
  programs: {
    /** Where each command line's program is installed; null where it is not found. */
    find: (commands: string[]): Promise<(string | null)[]> => ipcRenderer.invoke('programs:find', commands),
    /** The built-in agents, pointed at where they are installed on this machine. */
    agents: (): Promise<GlobalCommand[]> => ipcRenderer.invoke('programs:agents')
  },
  pty: {
    create: (opts: PtyCreateOptions): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('pty:create', opts),
    write: (id: string, data: string): void => ipcRenderer.send('pty:write', id, data),
    resize: (id: string, cols: number, rows: number): void => ipcRenderer.send('pty:resize', id, cols, rows),
    kill: (id: string): void => ipcRenderer.send('pty:kill', id),
    onData: (cb: (e: { id: string; data: string }) => void) => on('pty:data', cb),
    onExit: (cb: (e: PtyExit) => void) => on('pty:exit', cb),
    onStatus: (cb: (e: PtyStatus) => void) => on('pty:status', cb)
  },
  update: {
    get: (): Promise<UpdateState> => ipcRenderer.invoke('update:get'),
    check: (): Promise<UpdateState> => ipcRenderer.invoke('update:check'),
    install: (): void => ipcRenderer.send('update:install'),
    onState: (cb: (state: UpdateState) => void) => on('update:state', cb)
  },
  control: {
    onRequest: (cb: (request: { id: number; method: string; params: Record<string, unknown> }) => void) =>
      on('control:request', cb),
    respond: (id: number, response: { result?: unknown; error?: string }): void =>
      ipcRenderer.send('control:response', id, response)
  },
  /** Phone access (main/remote.ts). */
  remote: {
    get: (): Promise<RemoteState> => ipcRenderer.invoke('remote:get'),
    enable: (on: boolean): Promise<RemoteState> => ipcRenderer.invoke('remote:enable', on),
    setRelay: (url: string): Promise<RemoteState> => ipcRenderer.invoke('remote:relay', url),
    pair: (): Promise<RemoteState> => ipcRenderer.invoke('remote:pair'),
    cancelPairing: (): Promise<RemoteState> => ipcRenderer.invoke('remote:pair-cancel'),
    answerPairing: (allow: boolean, name: string): Promise<RemoteState> => ipcRenderer.invoke('remote:pair-answer', allow, name),
    remove: (id: string): Promise<RemoteState> => ipcRenderer.invoke('remote:remove', id),
    rename: (id: string, name: string): Promise<RemoteState> => ipcRenderer.invoke('remote:rename', id, name),
    disconnect: (id: string): Promise<RemoteState> => ipcRenderer.invoke('remote:disconnect', id),
    reset: (): Promise<RemoteState> => ipcRenderer.invoke('remote:reset'),
    onState: (cb: (state: RemoteState) => void) => on('remote:state', cb)
  },
  onMenu: (cb: (action: MenuAction) => void) => on('menu', cb),
  /** The first Cmd+Q: a second one within `ms` quits. */
  onQuitArmed: (cb: (ms: number) => void) => on('quit:armed', cb)
}

export type Api = typeof api

contextBridge.exposeInMainWorld('api', api)
