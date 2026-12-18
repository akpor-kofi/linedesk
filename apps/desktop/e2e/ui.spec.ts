// The desktop app end to end, against a local dev stack (E2E_SERVER, demo data seeded, a GitHub app set with any id:
// GitHub itself is never reached). One app, the steps in order, a screenshot after each (E2E_SHOTS):
//  1. a new install shows the sign-in page, with the bridge, and the menus get the web app's words;
//  2. "Continue with GitHub" opens the server's page in "the system browser" (a second Chromium the test drives),
//     which signs in, confirms and hands the one-use code to the app's loopback port; the app shows the inbox;
//  3. the inbox by keyboard: J/K, Enter opens a call, Escape back, the command menu (Ctrl/⌘ K);
//  4. Settings from the menu: User settings with the desktop app's rows (no "Open links in the desktop app" there);
//  5. links: another site opens in the browser, never in the window; `linedesk://open/#call/…` opens that call;
//  6. closing the window keeps the app running; a running call that becomes urgent notifies; a click on the
//     notification brings the window back on that call;
//  7. a server that cannot be reached shows the offline page.
// E2E_DB: a command that runs SQL on the stack's database (argument: the statement).
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { _electron as electron, chromium, type ElectronApplication, expect, type Page, test } from '@playwright/test'

const server = process.env.E2E_SERVER ?? 'http://localhost:5173'
const email = process.env.E2E_EMAIL ?? 'mike@brightwater.example'
const password = process.env.E2E_PASSWORD ?? 'brightwater-demo'
const shots = process.env.E2E_SHOTS ?? join(import.meta.dirname, 'shots')
const appDir = join(import.meta.dirname, '..')
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
mkdirSync(shots, { recursive: true })

const sql = (statement: string) => {
  const db = process.env.E2E_DB
  if (!db) throw new Error('E2E_DB is not set')
  execFileSync('sh', ['-c', `${db} "$1"`, 'sh', statement], { stdio: 'inherit' })
}

type Spy = { opened: string[]; shown: { title: string; body: string }[] }
const spy = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { spy: Spy }).spy)

async function launch(serverUrl: string, ...args: string[]) {
  const app = await electron.launch({
    args: [appDir, ...args],
    env: { ...process.env, LINEDESK_DESKTOP_SERVER: serverUrl },
  })
  // "The system browser" and the system's notifications, seen by the test.
  await app.evaluate(({ shell, Notification }) => {
    const g = globalThis as unknown as { spy: Spy; notices: Electron.Notification[] }
    g.spy = { opened: [], shown: [] }
    g.notices = []
    shell.openExternal = async (url: string) => {
      g.spy.opened.push(url)
    }
    const show = Notification.prototype.show
    Notification.prototype.show = function (this: Electron.Notification) {
      g.spy.shown.push({ title: this.title, body: this.body })
      g.notices.push(this)
      return show.call(this)
    }
  })
  return app
}

test.describe.configure({ mode: 'serial' })
let app: ElectronApplication
let win: Page
const shot = (name: string) => win.screenshot({ path: join(shots, `${name}.png`) })

test.beforeAll(async () => {
  sql("update calls set status='completed', urgency='normal', ended_at=now() where id='call_demo_01'")
  app = await launch(server)
  win = await app.firstWindow()
  // A new install: no session or data of an earlier run.
  await app.evaluate(({ session }) => session.defaultSession.clearStorageData())
  await win.reload()
  await win.setViewportSize({ width: 1280, height: 800 })
})
test.afterAll(async () => {
  await app?.close()
})

test('1. sign-in page, bridge, menus in the web app’s words', async () => {
  await expect(win.getByRole('heading', { name: /Sign in to/ })).toBeVisible({ timeout: 30_000 })
  expect(await win.evaluate(() => typeof (window as { linedeskDesktop?: unknown }).linedeskDesktop)).toBe('object')
  await expect
    .poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map(i => i.label) ?? []))
    .toEqual(expect.arrayContaining(['Edit', 'View', 'Window', 'Help']))
  await shot('01-sign-in')
})

test('2. provider sign-in through the system browser, back on the loopback port', async () => {
  await win.getByRole('button', { name: /GitHub/ }).click()
  await expect.poll(async () => (await spy(app)).opened[0] ?? '', { timeout: 15_000 }).toMatch(/\/app-sign-in\?/)
  const start = (await spy(app)).opened[0]!
  expect(start).toMatch(/provider=github&challenge=[\w-]{43}&port=\d+$/)

  const browser = await chromium.launch()
  const page = await browser.newPage()
  await page.route('https://github.com/**', route => route.abort())
  const started = page.waitForResponse(r => r.url().endsWith('/api/auth/app-sign-in/start'))
  await page.goto(start).catch(() => {})
  expect((await started).ok()).toBe(true)
  // In place of GitHub: this browser signs in after the start.
  const signedIn = await page.request.post(`${server}/api/auth/sign-in/email`, {
    data: { email, password },
    headers: { origin: server },
  })
  expect(signedIn.ok()).toBe(true)
  const port = new URL(start).searchParams.get('port')
  await page.goto(`${server}/app-sign-in?done=1&port=${port}`)
  await expect(page.getByText(`on this computer. The app is then signed in as ${email}`)).toBeVisible()
  await page.screenshot({ path: join(shots, '02-browser-confirm.png') })
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.waitForURL(/\/app-sign-in\/back\?desktop=1$/)
  await expect(page.getByText('Go back to the Linedesk app. You can close this tab.')).toBeVisible()
  await page.screenshot({ path: join(shots, '03-browser-done.png') })
  expect(await (await page.request.get(`${server}/api/auth/get-session`)).json()).toBeNull()
  await browser.close()

  await expect(win.locator('[data-call-id]').first()).toBeVisible({ timeout: 30_000 })
  await shot('04-inbox')
  // The web app's "Add a passkey" offer after a sign-in (not in the macOS app): not now.
  const passkey = win.getByRole('dialog', { name: 'Add a passkey' })
  if (await passkey.isVisible().catch(() => false)) await passkey.getByRole('button', { name: 'Not now' }).click()
})

test('3. the inbox by keyboard', async () => {
  const rows = win.locator('[data-call-id]')
  await win.locator('body').click({ position: { x: 640, y: 780 } })
  await win.keyboard.press('j')
  await expect(win.locator('[data-call-id].is-cursor')).toHaveCount(1)
  const second = await win.locator('[data-call-id].is-cursor').getAttribute('data-call-id')
  await win.keyboard.press('k')
  await expect(win.locator('[data-call-id].is-cursor')).not.toHaveAttribute('data-call-id', second ?? '')
  await win.keyboard.press('Enter')
  await expect(win).toHaveURL(/#call\//)
  await shot('05-call')
  await win.keyboard.press('Escape')
  await expect(rows.first()).toBeVisible()
  await win.keyboard.press(`${mod}+k`)
  await expect(win.getByRole('dialog')).toBeVisible()
  await shot('06-command-menu')
  await win.keyboard.press('Escape')
  await expect(win.getByRole('dialog')).toHaveCount(0)
})

test('4. Settings from the menu', async () => {
  await app.evaluate(({ Menu }) => {
    const find = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
      for (const item of items) {
        if (/^Settings/.test(item.label)) return item
        const inner = item.submenu && find(item.submenu.items)
        if (inner) return inner
      }
    }
    find(Menu.getApplicationMenu()?.items ?? [])?.click()
  })
  await expect(win).toHaveURL(/#account\/profile/)
  await expect(win.getByText('Notifications on this device')).toBeVisible({ timeout: 15_000 })
  await expect(win.getByText(/New calls while the Linedesk app runs/)).toBeVisible()
  // In the app itself the browser's switch has no place.
  await expect(win.getByRole('switch', { name: 'Open links in the desktop app' })).toHaveCount(0)
  await shot('07-settings')
})

test('5. links: other sites in the browser, linedesk:// in the app', async () => {
  const before = win.url()
  await win.evaluate(() => {
    window.location.href = 'https://example.com/looks-like-linedesk'
  })
  await expect.poll(async () => (await spy(app)).opened).toContain('https://example.com/looks-like-linedesk')
  expect(win.url()).toBe(before)
  await win.evaluate(() => window.open('https://linedesk.ai/docs', '_blank'))
  await expect.poll(async () => (await spy(app)).opened).toContain('https://linedesk.ai/docs')
  expect(app.windows()).toHaveLength(1)
  await app.evaluate(({ app: a }) => a.emit('second-instance', {}, ['Linedesk', 'linedesk://open/#call/call_demo_02']))
  await expect(win).toHaveURL(/#call\/call_demo_02$/, { timeout: 15_000 })
  await expect(win.getByText('Quote for bathroom remodel').first()).toBeVisible({ timeout: 15_000 })
  await shot('08-deep-link-call')
})

test('6. window closed: an urgent call notifies, its click opens the call', async () => {
  // Back to the inbox, as a person would leave the call.
  await win.keyboard.press('Escape')
  await expect(win).not.toHaveURL(/#call\//)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false)
  sql("update calls set status='live', urgency='urgent', started_at=now(), ended_at=null where id='call_demo_01'")
  await expect
    .poll(async () => (await spy(app)).shown.map(s => s.title), { timeout: 30_000 })
    .toContainEqual(expect.stringMatching(/^Urgent: /))
  const notice = (await spy(app)).shown.find(s => s.title.startsWith('Urgent: '))!
  console.log(`notification: ${notice.title} / ${notice.body}`)
  await app.evaluate(() => {
    const g = globalThis as unknown as { notices: Electron.Notification[] }
    g.notices.find(n => n.title.startsWith('Urgent: '))?.emit('click')
  })
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(true)
  await expect(win).toHaveURL(/#call\/call_demo_01$/)
  await expect(win.getByText('That page does not exist.')).toHaveCount(0)
  await shot('09-notification-opened-call')
  sql("update calls set status='completed', urgency='normal', ended_at=now() where id='call_demo_01'")
})

test('7. no server: the offline page', async () => {
  // One app at a time: the first one ends before another starts.
  await app.close()
  const origin = 'https://127.0.0.1:9'
  const offline = await launch(origin, 'linedesk://open/#call/call_demo_01')
  const page = await offline.firstWindow()
  await expect(page.getByRole('heading', { name: 'No connection' })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
  await page.screenshot({ path: join(shots, '10-offline.png') })
  await page.route(`${origin}/**`, route => route.fulfill({ contentType: 'text/html', body: 'ok' }))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page).toHaveURL(`${origin}/#call/call_demo_01`)
  await offline.close()
})
