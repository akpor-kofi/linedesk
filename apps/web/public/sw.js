// Linedesk service worker: makes the app installable and lets the app shell open without a network.
// It caches the app shell only: index.html, the built /assets/* (hashed, the same for every user) and
// the icons. It never caches API, sync shape or recording responses (/api, /v1, /mcp, /rtc): those
// carry a person's data, which lives in IndexedDB and goes on sign-out (localData.ts). One cache per
// build (`?build=` in the script URL, see src/serviceWorker.ts); older builds' caches go on activate.
const BUILD = new URL(self.location.href).searchParams.get('build') || 'dev'
const PREFIX = 'linedesk-shell-'
const CACHE = `${PREFIX}${BUILD}`
const SHELL = [
  '/',
  '/boot.css',
  '/locale.js',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
]
// API-owned routes and LiveKit on the shared origin (docker/Caddyfile) never use the shell.
const NEVER = ['/api', '/v1', '/mcp', '/oauth', '/.well-known', '/shopify/app', '/rtc']
const NAVIGATION_TIMEOUT_MS = 2_000
let navigationCount = 0
let cachedNavigation = 0
let shellWrites = Promise.resolve()

/** The hashed files index.html loads (entry script, styles), so the shell opens offline after the first visit. */
function assetsOf(html) {
  const urls = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(m => new URL(m[1], self.location.origin))
  return [...new Set(urls.filter(url => url.pathname.startsWith('/assets/')).map(url => url.href))]
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      await cache.addAll(SHELL)
      const index = await cache.match('/')
      if (index) await cache.addAll(assetsOf(await index.text()))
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
async function page(network, cached) {
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(resolve, NAVIGATION_TIMEOUT_MS)
  }).then(async () => (await cached) ?? network)
  try {
    return await Promise.race([network, timeout])
  } catch (error) {
    const shell = await cached
    if (shell) return shell
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function readDocument(request) {
  const response = await fetch(request)
  if (!response.ok || !(response.headers.get('content-type') || '').includes('text/html')) return { response }
  // The small app shell has to arrive, even if the server already sent its response headers.
  const html = await response.clone().text()
  return { response, html, shell: response.clone() }
}

async function refreshShell(cache, { html, shell }, navigation) {
  if (!shell) return
  const files = assetsOf(html)
  const storage = await cache
  const cached = await Promise.all(files.map(file => storage.match(file)))
  const missing = files.filter((_, index) => !cached[index])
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
  if (response.ok) await cache.put(request, response.clone())
  return response
}

self.addEventListener('fetch', event => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (NEVER.some(path => url.pathname === path || url.pathname.startsWith(`${path}/`))) return
  if (request.mode === 'navigate') {
    const navigation = ++navigationCount
    const cache = caches.open(CACHE)
    const cached = cache.then(storage => storage.match('/')).catch(() => undefined)
    const network = readDocument(request)
    // Let the same request finish after the response deadline. Cache errors leave the last shell in place.
    event.waitUntil(network.then(response => refreshShell(cache, response, navigation)).catch(() => {}))
    return event.respondWith(
      page(
        network.then(({ response }) => response),
        cached,
      ),
    )
  }
  if (url.pathname.startsWith('/assets/')) return event.respondWith(asset(request))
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
