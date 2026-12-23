/**
 * The program on a member's PC: an icon near the clock and one small window.
 * It holds no agent and reads no file of the member; link.ts speaks with the space.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserWindow, Menu, Tray, app, ipcMain, nativeImage, powerMonitor, safeStorage, session } from 'electron'
import type { IpcMainInvokeEvent, NativeImage } from 'electron'
import { ActivityLog } from './activity.ts'
import type { Bridge, WindowState } from './bridge.ts'
import { PcLink } from './link.ts'
import type { LinkView } from './link.ts'
import { LinkVault } from './vault.ts'

const HIDDEN = '--hidden'
const PAGE = join(import.meta.dirname, '..', 'renderer', 'index.html')
const PAGE_URL = pathToFileURL(PAGE).href

/** The tray's words and colour (red, green, blue), by state. */
const SHOWN: Record<LinkView['state'], readonly [string, readonly [number, number, number]]> = {
  unlinked: ['Ce PC n’est pas relié', [140, 140, 140]],
  connecting: ['Connexion en cours', [140, 140, 140]],
  online: ['Relié', [34, 150, 83]],
  paused: ['En pause', [214, 137, 16]],
  offline: ['Hors ligne', [140, 140, 140]],
  outdated: ['Mise à jour nécessaire', [192, 57, 43]],
  suspended: ['Accès suspendu', [192, 57, 43]],
  unknown: ['Ce PC n’est plus reconnu', [192, 57, 43]],
}

/** @param color - red, green, blue. @returns a round icon of that colour. */
function dot([red, green, blue]: readonly [number, number, number]): NativeImage {
  const size = 32
  const pixels = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const inside = Math.min(1, Math.max(0, 14.5 - Math.hypot(x - 15.5, y - 15.5)))
      // Blue, green, red, opacity, each already multiplied by the opacity.
      pixels.set([blue * inside, green * inside, red * inside, 255 * inside].map(Math.round), (y * size + x) * 4)
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 2 })
}

let window: BrowserWindow | undefined
let tray: Tray | undefined
let link: PcLink
/** Whether `link` is there yet: the system can ask before the program is ready. */
let ready = false
let activity: ActivityLog
/** The person last shown for acceptance: the window opens by itself once for each. */
let asked: string | undefined

const startsWithSystem = (): boolean => app.getLoginItemSettings({ args: [HIDDEN] }).openAtLogin
const state = (): WindowState => ({ link: link.view(), startsWithSystem: startsWithSystem(), version: app.getVersion() })

function show(): void {
  if (window !== undefined) {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    return
  }
  const opened = new BrowserWindow({
    width: 460, height: 620, minWidth: 380, minHeight: 480, title: 'mndt', autoHideMenuBar: true, show: false, icon: dot(SHOWN.online[1]),
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      devTools: !app.isPackaged, spellcheck: false,
    },
  })
  window = opened
  opened.once('ready-to-show', () => { opened.show() })
  opened.on('closed', () => { window = undefined })
  void opened.loadFile(PAGE)
}

function changed(view: LinkView): void {
  const [words, color] = SHOWN[view.state]
  tray?.setImage(dot(color))
  tray?.setToolTip(`mndt : ${words}`)
  const linked = view.member !== undefined
  tray?.setContextMenu(Menu.buildFromTemplate([
    { label: words, enabled: false },
    { type: 'separator' },
    { label: 'Ouvrir', click: show },
    ...(linked
      ? [
        { label: 'Pause', type: 'checkbox' as const, checked: view.state === 'paused', click: () => { void link.pause(link.view().state !== 'paused') } },
        // Asked again in the window: one click in a menu cuts nothing.
        { label: 'Couper ce PC…', click: () => { show() } },
      ]
      : []),
    { type: 'separator' },
    { label: 'Quitter', click: () => { app.quit() } },
  ]))
  window?.webContents.send('mndt:changed', state())
  const person = view.pairing?.member
  if (person !== undefined && person !== asked) show()
  asked = person
}

/** @param event - who asks. @returns whether it is this program's own page. */
function ours(event: IpcMainInvokeEvent): boolean {
  return window !== undefined && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
    && event.senderFrame.url === PAGE_URL
}

/** The gestures: each checks what it is given, the window being the less trusted side. */
const gestures: Record<Exclude<keyof Bridge, 'onState'>, (argument: unknown) => unknown> = {
  state,
  pair: address => typeof address === 'string' && address.length <= 300 && link.pair(address),
  cancelPairing: () => { link.cancelPairing() },
  accept: member => (typeof member === 'string' ? link.accept(member) : undefined),
  pause: paused => link.pause(paused === true),
  unlink: () => link.unlink(),
  activity: () => activity.recent(),
  clearActivity: () => activity.clear(),
  startWithSystem: (on) => { app.setLoginItemSettings({ openAtLogin: on === true, args: [HIDDEN] }) },
}

async function start(): Promise<void> {
  await app.whenReady()
  app.setAppUserModelId('com.mndt.link')
  Menu.setApplicationMenu(null)
  // The page is local and asks for nothing: no permission, no address but its own files.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => { answer(false) })
  session.defaultSession.setPermissionCheckHandler(() => false)
  const own = PAGE_URL.slice(0, PAGE_URL.lastIndexOf('/') + 1)
  session.defaultSession.webRequest.onBeforeRequest((details, answer) => {
    answer({ cancel: !details.url.startsWith(own) && !details.url.startsWith('devtools:') })
  })
  for (const [name, gesture] of Object.entries(gestures)) {
    ipcMain.handle(`mndt:${name}`, (event, argument: unknown) => {
      if (!ours(event)) throw new Error('refused')
      return gesture(argument)
    })
  }
  const folder = app.getPath('userData')
  activity = new ActivityLog(join(folder, 'activite.jsonl'))
  link = new PcLink({
    vault: new LinkVault(folder, {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      seal: text => safeStorage.encryptString(text),
      open: sealed => safeStorage.decryptString(sealed),
    }),
    activity, version: app.getVersion(), onChange: changed,
  })
  ready = true
  tray = new Tray(dot(SHOWN.offline[1]))
  tray.on('click', show)
  powerMonitor.on('lock-screen', () => { link.lock(true) })
  powerMonitor.on('unlock-screen', () => { link.lock(false) })
  powerMonitor.on('resume', () => { link.reconnect() })
  await link.start()
  if (!process.argv.includes(HIDDEN)) show()
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event) => { event.preventDefault() })
  contents.on('will-attach-webview', (event) => { event.preventDefault() })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
})
// Closed, the window leaves the icon: « Quitter » ends the program.
app.on('window-all-closed', () => undefined)
app.on('before-quit', () => { if (ready) link.stop() })

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => { if (ready) show() })
  void start()
} else app.quit()
