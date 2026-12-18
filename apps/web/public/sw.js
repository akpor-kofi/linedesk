// Linedesk service worker: makes the app installable and lets the app shell open without a network.
// It caches the app shell only: index.html, the built /assets/* (hashed, the same for every user) and
// the icons. It never caches API, sync shape or recording responses (/api, /v1, /mcp, /rtc): those
// carry a person's data, which lives in IndexedDB and goes on sign-out (localData.ts). One cache per
// build (`?build=` in the script URL, see src/serviceWorker.ts); older builds' caches go on activate.
const BUILD = new URL(self.location.href).searchParams.get('build') || 'dev'
const PREFIX = 'linedesk-shell-'
const CACHE = `${PREFIX}${BUILD}`
const SHELL = ['/manifest.webmanifest', '/favicon.svg', '/icon-192.png', '/icon-512.png']
// Development and older documents still use the public names.
const BOOT = ['/boot.css', '/locale.js', '/boot-line.js']
const ENTRY = /<script(?=[^>]* type="module")[^>]+src="\/assets\/[^"]+\.js"/
// Standard server and gateway failures, plus Cloudflare origin errors.
const TRANSIENT = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524])
const NAVIGATION_TIMEOUT_MS = 2_000
let navigationCount = 0
let cachedNavigation = 0
let shellWrites = Promise.resolve()

/** The hashed files index.html loads (entry script, styles), so the shell opens offline after the first visit. */
function assetsOf(html) {
  if (!ENTRY.test(html)) return [] // Vite serves unbundled modules in development.
  const urls = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(m => new URL(m[1], self.location.origin))
  const files = urls.filter(url => url.pathname.startsWith('/assets/')).map(url => url.href)
  return [...new Set(files), ...BOOT.filter(path => html.includes(`"${path}"`))]
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      const { shell, html } = await readDocument(new Request(new URL('/', self.location.origin), { redirect: 'error' }))
      if (!shell) throw new Error('Missing app shell')
      await cache.addAll([...SHELL, ...assetsOf(html)].map(file => new Request(file, { redirect: 'error' })))
      await cache.put('/', shell)
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys()
      await Promise.all(names.filter(n => n.startsWith(PREFIX) && n !== CACHE).map(n => caches.delete(n)))
      await self.clients.claim()
    })(),
  )
})

/** Give the network a head start, then serve the warm shell if the connection stalls. */
async function page(network) {
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(resolve, NAVIGATION_TIMEOUT_MS)
  })
  try {
    const response = await Promise.race([network, timeout])
    if (response && !TRANSIENT.has(response.status)) return response
    return (await cachedShell()) ?? network
  } catch (error) {
    const shell = await cachedShell()
    if (shell) return shell
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function readDocument(request) {
  const response = await fetch(request)
  if (
    response.status !== 200 ||
    response.redirected ||
    !(response.headers.get('content-type') || '').includes('text/html')
  )
    return { response }
  // The small app shell has to arrive, even if the server already sent its response headers.
  const html = await response.clone().text()
  if (!ENTRY.test(html) && !html.includes('src="/src/main.tsx"')) return { response }
  return { response, html, shell: response.clone() }
}

async function missingAssets(storage, files) {
  const cached = await Promise.all(files.map(file => storage.match(file)))
  return files.filter((_, index) => !cached[index])
}

// A cached document is only usable with its startup files.
async function cachedShell() {
  try {
    const storage = await caches.open(CACHE)
    const shell = await storage.match('/')
    if (shell?.status !== 200 || shell.redirected) return
    const html = await shell.clone().text()
    if (!ENTRY.test(html)) return
    const missing = await missingAssets(storage, assetsOf(html))
    if (!missing.length) return shell
  } catch {
    // Storage can be unavailable.
  }
}

async function refreshShell({ html, shell }, navigation) {
  if (!shell) return
  const storage = await caches.open(CACHE)
  const missing = await missingAssets(storage, assetsOf(html))
  // Keep the old shell until the new one can boot offline with its own hashed files.
  if (missing.length) await storage.addAll(missing.map(file => new Request(file, { redirect: 'error' })))
  // Cache writes can finish out of order. Check the sequence and replace the shell in one queue.
  shellWrites = shellWrites
    .then(async () => {
      if (navigation < cachedNavigation) return
      await storage.put('/', shell)
      cachedNavigation = navigation
    })
    .catch(() => {})
  await shellWrites
}

/** Hashed assets never change under the same name: the cache first, then the network (kept for next time). */
async function asset(request) {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.status === 200 && !response.redirected) await cache.put(request, response.clone())
  return response
}

self.addEventListener('fetch', event => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (request.mode === 'navigate') {
    // Inbox routes use the fragment. Sign-in and billing callbacks need the server.
    if (!['/', '/index.html', '/signup', '/signup/'].includes(url.pathname)) return
    const navigation = ++navigationCount
    const network = readDocument(request)
    // Let the same request finish after the response deadline. Cache errors leave the last shell in place.
    event.waitUntil(network.then(response => refreshShell(response, navigation)).catch(() => {}))
    return event.respondWith(page(network.then(({ response }) => response)))
  }
  if (url.pathname.startsWith('/assets/')) return event.respondWith(asset(request))
  if (BOOT.includes(url.pathname))
    event.respondWith(caches.match(request, { cacheName: CACHE }).then(cached => cached ?? fetch(request)))
})

// Push notifications about calls (apps/api/src/push.ts): who called and, if the member opted in, one
// line on what about. One notification per call: a later push (message taken, call ended) replaces
// the earlier one; only urgent calls sound again. Nothing from a push is stored here.
self.addEventListener('push', event => {
  let data = null
  try {
    data = event.data ? event.data.json() : null
  } catch {
    /* not ours */
  }
  if (!data || typeof data.callId !== 'string' || typeof data.title !== 'string') return
  event.waitUntil(
    (async () => {
      // A Linedesk window in front shows the call itself; a background tab also gets the page's own
      // notification, which has the same tag, so the two never show twice.
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      if (windows.some(w => w.focused && w.visibilityState === 'visible')) return
      await self.registration.showNotification(data.title, {
        body: data.body || undefined,
        tag: `call-${data.callId}`,
        renotify: data.urgent === true,
        requireInteraction: data.urgent === true,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        data: { callId: data.callId },
      })
    })(),
  )
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const callId = event.notification.data?.callId
  if (typeof callId !== 'string') return
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const open = windows.find(w => new URL(w.url).origin === self.location.origin)
      if (open) {
        open.postMessage({ type: 'linedesk:open-call', callId })
        // Focusing can be refused (no user gesture); the call is open either way.
        await open.focus().catch(() => {})
        return
      }
      await self.clients.openWindow(`/#call/${encodeURIComponent(callId)}`)
    })(),
  )
})
