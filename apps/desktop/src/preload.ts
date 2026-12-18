// The bridge the web app sees as `window.linedeskDesktop` (apps/web/src/native/desktop/bridge.ts), only on the app's own
// server: a provider sign-in or Stripe page in this window gets nothing. The main process checks the sender's origin
// again for every message.
import { contextBridge, ipcRenderer } from 'electron'
import { CHANNEL, type CallNotice, type Labels } from './bridge.ts'

const arg = (name: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? ''
const server = arg('linedesk-server')
const platform = arg('linedesk-platform')
const version = arg('linedesk-version')

if (server && window.location.origin === server) {
  contextBridge.exposeInMainWorld('linedeskDesktop', {
    platform,
    version,
    /** Opens the server's sign-in page in the system browser; resolves with the loopback address it came back on. */
    signIn: (url: string): Promise<{ url: string }> => ipcRenderer.invoke(CHANNEL.signIn, url),
    notify: (notice: CallNotice) => ipcRenderer.send(CHANNEL.notify, notice),
    setLabels: (labels: Labels) => ipcRenderer.send(CHANNEL.labels, labels),
    setBadge: (count: number) => ipcRenderer.send(CHANNEL.badge, count),
    /** Whether the app opens when the person signs in to the computer (null where it cannot: development). */
    getOpenAtLogin: (): Promise<boolean | null> => ipcRenderer.invoke(CHANNEL.getOpenAtLogin),
    setOpenAtLogin: (on: boolean): Promise<void> => ipcRenderer.invoke(CHANNEL.setOpenAtLogin, on),
    onOpenCall: (fn: (id: string) => void) => {
      const listener = (_: unknown, id: unknown) => typeof id === 'string' && fn(id)
      ipcRenderer.on(CHANNEL.openCall, listener)
      return () => ipcRenderer.off(CHANNEL.openCall, listener)
    },
  })
}

if (server && location.protocol === 'file:') {
  let page = server
  let visible: boolean | undefined
  let lastAttempt = -Infinity
  function retry(event?: Event) {
    if (!visible || document.hidden || performance.now() - lastAttempt < (event?.type === 'click' ? 1000 : 15000))
      return
    lastAttempt = performance.now()
    location.replace(page)
  }
  ipcRenderer.on(CHANNEL.offlineVisible, (_, next: boolean, url: string) => {
    page = url
    const resumed = next && visible === false
    visible = next
    if (resumed) retry()
  })
  document.addEventListener('DOMContentLoaded', () =>
    document.getElementById('retry')?.addEventListener('click', retry),
  )
  window.addEventListener('online', retry)
  setInterval(retry, 30000)
}
