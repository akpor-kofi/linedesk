// Serve tiny builds so Chromium exercises the real worker, including its lifetime and cache.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { expect, type Page, test } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

type Build = 'A' | 'B' | 'C'

const serverPaths = [
  '/api/auth/get-session',
  '/v1/shape/calls',
  '/v1/recordings/demo',
  '/shopify/app',
  '/.well-known/openid-configuration',
  '/mcp',
  '/rtc',
  '/app-sign-in/back',
  '/billing/return',
  '/unknown',
]

async function serveBuilds() {
  const worker = await readFile(new URL('../public/sw.js', import.meta.url))
  const state: {
    build: Build
    missing?: string
    status?: number
    documentGate?: Promise<void>
    flushHeaders?: boolean
  } = { build: 'A' }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    response.setHeader('Cache-Control', 'no-store')
    if (url.pathname === '/sw.js') {
      response.setHeader('Content-Type', 'text/javascript')
      return response.end(worker)
    }
    if (state.status === 503 && ['/locale.js', '/boot-line.js', '/boot.css'].includes(url.pathname)) {
      response.writeHead(503)
      return response.end()
    }
    if (url.pathname === state.missing) {
      response.writeHead(404)
      return response.end()
    }
    const asset = /^\/assets\/([ABC])-(.+)$/.exec(url.pathname)
    const file = asset?.[2] ?? url.pathname.slice(1)
    const version = asset?.[1] ?? 'A'
    if (file === 'app.js') {
      response.setHeader('Content-Type', 'text/javascript')
      return response.end(`document.body.dataset.asset = "${version}"`)
    }
    if (file === 'boot.css') {
      response.setHeader('Content-Type', 'text/css')
      return response.end(`body { --build: ${version} }`)
    }
    if (file === 'locale.js' || file === 'boot-line.js') {
      response.setHeader('Content-Type', 'text/javascript')
      return response.end(`document.body.setAttribute("data-${file.slice(0, -3)}", "${version}")`)
    }
    if (url.pathname === '/') {
      if (state.status) {
        response.writeHead(state.status, state.status === 302 ? { Location: '/unknown' } : {})
        return response.end('Server error')
      }
      const { build, documentGate, flushHeaders } = state
      response.setHeader('Content-Type', 'text/html')
      if (flushHeaders) response.write('<!doctype html>')
      if (request.headers['sec-fetch-mode'] === 'navigate') await documentGate
      const prefix = build === 'A' ? '/' : `/assets/${build}-`
      return response.end(`${flushHeaders ? '' : '<!doctype html>'}<body>
        <link rel="stylesheet" href="${prefix}boot.css">
        <script src="${prefix}locale.js"></script>
        <script src="${prefix}boot-line.js"></script>
        <h1>Build ${build}</h1><script type="module" src="/assets/${build}-app.js"></script></body>`)
    }
    if (url.pathname === '/oauth/authorize') {
      await new Promise(resolve => setTimeout(resolve, 2_500))
      response.writeHead(302, { Location: '/#connect-agent' })
      return response.end()
    }
    if (serverPaths.includes(url.pathname)) {
      response.setHeader('Content-Type', 'text/html')
      return response.end('<h1>Network response</h1>')
    }
    // The icons and other shared shell files are sufficient as empty responses in this fixture.
    return response.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('The test server did not bind a port')
  return {
    state,
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

async function registerWorker(page: Page, build: Build) {
  await page.evaluate(build => navigator.serviceWorker.register(`/sw.js?build=${build}`), build)
  await page.waitForFunction(build => navigator.serviceWorker.controller?.scriptURL.endsWith(`?build=${build}`), build)
}

async function expectBuild(page: Page, build: Build) {
  await expect(page.getByRole('heading', { name: `Build ${build}` })).toBeVisible()
  const body = page.locator('body')
  await expect(body).toHaveAttribute('data-asset', build)
  await expect(body).toHaveAttribute('data-locale', build)
  await expect(body).toHaveAttribute('data-boot-line', build)
  expect(await body.evaluate(element => getComputedStyle(element).getPropertyValue('--build'))).toBe(build)
}

test('a fast navigation gets the new build and it installs its own cache', async ({ page }) => {
  const { state, url, close } = await serveBuilds()
  try {
    await page.goto(url)
    await registerWorker(page, 'A')

    state.build = 'B'
    await page.reload()
    await expectBuild(page, 'B')
    await registerWorker(page, 'B')
    await expect.poll(() => page.evaluate(() => caches.keys())).toEqual(['linedesk-shell-B'])
  } finally {
    await close()
  }
})

for (const flushHeaders of [false, true]) {
  test(`a stall ${flushHeaders ? 'after' : 'before'} the headers boots the cached build and refreshes it`, async ({
    page,
    context,
  }) => {
    const { state, url, close } = await serveBuilds()
    try {
      await page.goto(url)
      await registerWorker(page, 'A')

      state.build = 'B'
      state.flushHeaders = flushHeaders
      let releaseDocument!: () => void
      state.documentGate = new Promise<void>(resolve => {
        releaseDocument = resolve
      })
      try {
        // The document has to finish while the network is still waiting for us to release B.
        await page.reload({ timeout: 10_000 })
        await expectBuild(page, 'A')
      } finally {
        releaseDocument()
      }

      await expect
        .poll(() => page.evaluate(async () => (await (await caches.open('linedesk-shell-A')).match('/'))?.text()))
        .toContain('Build B')

      // A cached B document needs its hashed script even though B has not yet been displayed.
      await context.setOffline(true)
      await page.reload()
      await expectBuild(page, 'B')
    } finally {
      await close()
    }
  })
}

test('API documents bypass the shell and a slow authorization redirect is followed', async ({ page }) => {
  const { url, close } = await serveBuilds()
  try {
    await page.goto(url)
    await registerWorker(page, 'A')

    await page.goto(`${url}/oauth/authorize`)
    await expect(page).toHaveURL(`${url}/#connect-agent`)
    for (const path of serverPaths) {
      const response = await page.goto(url + path)
      expect(response?.fromServiceWorker()).toBe(false)
      await expect(page.getByRole('heading', { name: 'Network response' })).toBeVisible()
    }
  } finally {
    await close()
  }
})

test('transient server errors keep a warm app open', async ({ page }) => {
  const { state, url, close } = await serveBuilds()
  try {
    await page.goto(url)
    await registerWorker(page, 'A')
    for (const status of [503, 500, 502, 504, 520, 521, 522, 523, 524]) {
      state.status = status
      expect((await page.reload())?.status()).toBe(200)
      await expectBuild(page, 'A')
    }
  } finally {
    await close()
  }
})

test('offline reload runs both bootstrap scripts and applies the stylesheet', async ({ page, context }) => {
  const { state, url, close } = await serveBuilds()
  try {
    await page.goto(url)
    await registerWorker(page, 'A')
    await context.setOffline(true)
    await page.reload()
    await expectBuild(page, 'A')
    await context.setOffline(false)
    state.build = 'B'
    await page.reload()
    await expectBuild(page, 'B')
  } finally {
    await close()
  }
})

test('redirects, other errors and errors without a complete shell reach the browser', async ({ page }) => {
  const { state, url, close } = await serveBuilds()
  try {
    await page.goto(url)
    await registerWorker(page, 'A')
    state.status = 302
    await page.reload()
    await expect(page).toHaveURL(`${url}/unknown`)
    for (const status of [401, 403, 404, 421, 429, 501, 525, 526]) {
      state.status = status
      expect((await page.goto(url))?.status()).toBe(status)
    }
    state.status = 503
    for (const path of ['/assets/A-app.js', '/']) {
      expect(await page.evaluate(async path => (await caches.open('linedesk-shell-A')).delete(path), path)).toBe(true)
      expect((await page.reload())?.status()).toBe(503)
      await expect(page.locator('body')).toHaveText('Server error')
    }
  } finally {
    await close()
  }
})

test('a missing bootstrap file leaves the last complete shell available offline', async ({ page, context }) => {
  const { state, url, close } = await serveBuilds()
  try {
    await page.goto(url)
    await registerWorker(page, 'A')
    state.build = 'B'
    state.missing = '/assets/B-boot-line.js'
    await page.reload()
    await expect(page.locator('body')).toHaveAttribute('data-asset', 'B')
    await context.setOffline(true)
    await page.reload()
    await expectBuild(page, 'A')
  } finally {
    await close()
  }
})

test('a late background refresh cannot replace a newer complete build', async ({ page, context }) => {
  const { state, url, close } = await serveBuilds()
  let release!: () => void
  try {
    await page.goto(url)
    await registerWorker(page, 'A')
    state.build = 'B'
    state.documentGate = new Promise<void>(resolve => {
      release = resolve
    })
    await page.reload()
    await expectBuild(page, 'A')
    state.documentGate = undefined
    state.build = 'C'
    await page.goto(`${url}/?lang=en`)
    await expectBuild(page, 'C')
    await expect
      .poll(() => page.evaluate(async () => (await (await caches.open('linedesk-shell-A')).match('/'))?.text()))
      .toContain('Build C')
    release()
    await expect.poll(() => page.evaluate(async () => !!(await caches.match('/assets/B-app.js')))).toBe(true)
    await context.setOffline(true)
    await page.reload()
    await expectBuild(page, 'C')
  } finally {
    release?.()
    await close()
  }
})
