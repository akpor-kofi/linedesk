// The Linedesk desktop app for macOS and Windows: a window around the web app of the server (Linedesk Cloud by
// default), like the mobile app (apps/mobile). The web app finds this shell by `window.linedeskDesktop` (preload.ts)
// and uses it for what a browser tab cannot do: provider sign-ins in the system browser (signIn.ts), notifications
// about calls while the window is closed, the menus' words. Everything else (sessions, sync, updates of the web app)
// works as on the web.
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  Menu,
  Notification,
  nativeImage,
  session,
  shell,
  type Tray,
  type WebContents,
} from 'electron'
import { CHANNEL, type CallNotice, isCallNotice, isLabels, type Labels } from './bridge.ts'
import { APP_ID, E2E_BUILD, SERVER } from './config.ts'
import { linkInArgs, navigationTarget, newWindowTarget, PROTOCOL, pageForLink } from './links.ts'
import { appMenu, type MenuActions, makeTray, trayMenu } from './menu.ts'
import { isStartPage, type Waiting, waitForSignIn } from './signIn.ts'
import { firstStart, offerMoveToApplications, openAtLogin, setOpenAtLogin, startedAtLogin } from './install.ts'
import { startUpdates } from './updates.ts'
import { keepWindowState, readWindowState } from './windowState.ts'

const isMac = process.platform === 'darwin'
const staticFile = (name: string) => join(__dirname, '..', 'static', name)
/** The page of the web app that holds the settings (the profile and preferences). */
const SETTINGS_HASH = '#account/profile'

let main: BrowserWindow | null = null
let tray: Tray | null = null
let labels: Labels | null = null
let quitting = false
let pendingLink: string | null = linkInArgs(process.argv)
let signIn: Waiting | null = null
/** Shown notifications, kept so their click handlers live (Windows drops them otherwise), one per call. */
const notices = new Map<string, Notification>()

app.setAppUserModelId(APP_ID)

// A shipped app takes no debugging port: a local process could read its session through it (security review of
// LIN-903, L2). Only a test build of CI (LINEDESK_DESKTOP_E2E=1) and development allow it.
if (
  app.isPackaged &&
  !E2E_BUILD &&
  ['remote-debugging-port', 'remote-debugging-pipe'].some(s => app.commandLine.hasSwitch(s))
)
  app.exit(1)

// One app at a time: a second start (a clicked link on Windows) hands its link to the first one.
if (!app.requestSingleInstanceLock()) app.quit()
app.on('second-instance', (_e, args) => {
  const link = linkInArgs(args)
  if (link) openLink(link)
  else showMain()
})
// macOS gives clicked links here, also before the app is ready.
app.on('open-url', (e, link) => {
  e.preventDefault()
  openLink(link)
})
if (!app.isDefaultProtocolClient(PROTOCOL)) {
  if (process.defaultApp && process.argv[1])
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [process.argv[1]])
  else app.setAsDefaultProtocolClient(PROTOCOL)
}

/** Messages only count from the app's own server pages (a Stripe or provider page in the window gets no say). */
const fromServer = (e: IpcMainEvent | IpcMainInvokeEvent) => {
  try {
    return new URL(e.senderFrame?.url ?? '').origin === SERVER
  } catch {
    return false
  }
}

function openLink(link: string) {
  const page = pageForLink(link, SERVER)
  if (!page) return
  if (!main) {
    pendingLink = link
    return
  }
  void main.loadURL(page)
  showMain()
}

function showMain() {
  if (!main) return createMain()
  if (main.isMinimized()) main.restore()
  main.show()
  main.focus()
}

const actions: MenuActions = {
  open: () => showMain(),
  settings: () => {
    showMain()
    void main?.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(SETTINGS_HASH)}`)
  },
  back: () => main?.webContents.navigationHistory.canGoBack() && main.webContents.navigationHistory.goBack(),
  forward: () => main?.webContents.navigationHistory.canGoForward() && main.webContents.navigationHistory.goForward(),
  quit: () => {
    quitting = true
    app.quit()
  },
}

function setMenus() {
  Menu.setApplicationMenu(appMenu(labels, actions))
  tray?.setContextMenu(trayMenu(labels, actions))
}

/** Rules for every window's page: where it may go, what opens elsewhere, no other window kinds. */
function guard(contents: WebContents) {
  const onNavigate = (e: Electron.Event, url: string) => {
    const target = navigationTarget(url, SERVER)
    if (target === 'app') return
    e.preventDefault()
    if (target === 'external') void shell.openExternal(url)
  }
  contents.on('will-navigate', onNavigate)
  contents.on('will-redirect', onNavigate)
  contents.on('will-frame-navigate', e => {
    // Frames of the server's pages (a recording player, a preview) keep the same rules as the window.
    if (!e.isMainFrame && navigationTarget(e.url, SERVER) === 'block') e.preventDefault()
  })
  contents.setWindowOpenHandler(({ url }) => {
    const target = newWindowTarget(url, SERVER)
    if (target === 'app') return { action: 'allow', overrideBrowserWindowOptions: windowOptions() }
    if (target === 'external') void shell.openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-attach-webview', e => e.preventDefault())
}

function windowOptions(): Electron.BrowserWindowConstructorOptions {
  return {
    minWidth: 380,
    minHeight: 480,
    backgroundColor: '#FAFAF8',
    title: app.getName(),
    autoHideMenuBar: !isMac,
    icon: isMac ? undefined : staticFile('icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: true,
      // Calls arrive while the window is hidden: sync and notifications keep running.
      backgroundThrottling: false,
      additionalArguments: [
        `--linedesk-server=${SERVER}`,
        `--linedesk-platform=${isMac ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux'}`,
        `--linedesk-version=${app.getVersion()}`,
      ],
    },
  }
}

function createMain() {
  const state = readWindowState()
  main = new BrowserWindow({ ...windowOptions(), ...state, show: false })
  if (state.maximized) main.maximize()
  keepWindowState(main)
  // Started at login: the app waits for calls without a window (the Dock icon or the tray opens it).
  const hidden = startedAtLogin()
  main.once('ready-to-show', () => !hidden && main?.show())
  // Closing the window keeps the app running (Dock on macOS, tray on Windows), so calls still notify; Quit ends it.
  main.on('close', e => {
    if (quitting) return
    e.preventDefault()
    main?.hide()
  })
  main.on('closed', () => {
    main = null
  })
  // With background throttling off, document.hidden misses tray and minimized windows.
  const win = main
  const offline = pathToFileURL(staticFile('offline.html')).href
  let retryPage = SERVER
  const sendVisibility = () => {
    if (win.webContents.getURL() === offline)
      win.webContents.send(CHANNEL.offlineVisible, win.isVisible() && !win.isMinimized(), retryPage)
  }
  win.webContents.on('dom-ready', sendVisibility)
  win.on('show', sendVisibility)
  win.on('hide', sendVisibility)
  win.on('minimize', sendVisibility)
  win.on('restore', sendVisibility)

  main.webContents.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* aborted: a navigation replaced it */) return
    const failed = URL.parse(url)
    if (failed?.origin !== SERVER) return
    retryPage = pageForLink(url, SERVER) ?? SERVER
    void win.loadURL(offline)
  })
  const link = pendingLink ? pageForLink(pendingLink, SERVER) : null
  pendingLink = null
  void main.loadURL(link ?? `${SERVER}/`)
}

function notify(notice: CallNotice) {
  // Not while the person looks at the app: the call shows in the window (CI's test build shows it anyway, for its
  // screenshot).
  const inFront = main?.isVisible() && main.isFocused() && !main.isMinimized()
  if (!Notification.isSupported() || (inFront && !E2E_BUILD)) return
  notices.get(notice.id)?.close()
  const n = new Notification({
    title: notice.title,
    body: notice.body,
    silent: false,
    urgency: notice.urgent ? 'critical' : 'normal',
    // Windows: an urgent call stays on screen until the person acts on it.
    timeoutType: notice.urgent ? 'never' : 'default',
  })
  n.on('click', () => {
    showMain()
    main?.webContents.send(CHANNEL.openCall, notice.id)
  })
  n.on('close', () => notices.delete(notice.id))
  notices.set(notice.id, n)
  n.show()
  // macOS: the Dock icon bounces once for an urgent call while the app is in the background.
  if (isMac && notice.urgent) app.dock?.bounce('informational')
}

ipcMain.handle(CHANNEL.signIn, async (e, url: unknown) => {
  if (!fromServer(e) || typeof url !== 'string' || !isStartPage(url, SERVER)) throw new Error('refused')
  signIn?.cancel()
  const waiting = await waitForSignIn(url, SERVER)
  signIn = waiting
  await shell.openExternal(waiting.url)
  try {
    const back = await waiting.done
    showMain()
    return { url: back }
  } finally {
    if (signIn === waiting) signIn = null
  }
})
ipcMain.on(CHANNEL.notify, (e, notice: unknown) => {
  if (fromServer(e) && isCallNotice(notice)) notify(notice)
})
ipcMain.on(CHANNEL.labels, (e, next: unknown) => {
  if (!fromServer(e) || !isLabels(next)) return
  const first = !labels
  labels = next
  setMenus()
  if (first) void offerMoveToApplications(next)
})
ipcMain.handle(CHANNEL.getOpenAtLogin, e => {
  if (!fromServer(e)) throw new Error('refused')
  return app.isPackaged ? openAtLogin() : null
})
ipcMain.handle(CHANNEL.setOpenAtLogin, (e, on: unknown) => {
  if (!fromServer(e) || typeof on !== 'boolean') throw new Error('refused')
  setOpenAtLogin(on)
})
ipcMain.on(CHANNEL.badge, (e, count: unknown) => {
  if (!fromServer(e) || typeof count !== 'number' || !Number.isInteger(count) || count < 0) return
  app.setBadgeCount(count)
})

app.whenReady().then(() => {
  // Only what the web app needs: notifications, the microphone for a test call, clipboard, full screen; only for the
  // server's own pages.
  const allowed = new Set(['notifications', 'media', 'clipboard-sanitized-write', 'fullscreen'])
  const ownPage = (url: string) => {
    try {
      return new URL(url).origin === SERVER
    } catch {
      return false
    }
  }
  session.defaultSession.setPermissionRequestHandler((contents, permission, done, details) => {
    const media = permission !== 'media' || (details as { mediaTypes?: string[] }).mediaTypes?.every(t => t === 'audio')
    done(allowed.has(permission) && !!media && ownPage(details.requestingUrl ?? contents.getURL()))
  })
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, origin) => allowed.has(permission) && ownPage(origin),
  )
  app.on('web-contents-created', (_e, contents) => guard(contents))
  firstStart()
  createMain()
  if (!isMac) {
    tray = makeTray(staticFile('tray.png'), actions)
  } else {
    app.dock?.setIcon(nativeImage.createFromPath(staticFile('icon-mac.png')))
  }
  setMenus()
  void startUpdates()
})

app.on('activate', () => showMain())
app.on('before-quit', () => {
  quitting = true
})
// Windows: the window is only hidden on close; the app ends from the tray or the menu.
app.on('window-all-closed', () => {
  if (quitting) app.quit()
})
