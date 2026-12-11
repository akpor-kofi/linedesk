// Serve two tiny builds so Chromium exercises the real worker, including its lifetime and cache.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { expect, type Page, test } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

type Build = 'A' | 'B'

async function serveBuilds() {
  const worker = await readFile(new URL('../public/sw.js', import.meta.url))
  const state: { build: Build; documentGate?: Promise<void>; flushHeaders?: boolean } = { build: 'A' }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    response.setHeader('Cache-Control', 'no-store')
    if (url.pathname === '/sw.js') {
      response.setHeader('Content-Type', 'text/javascript')
      return response.end(worker)
    }
    if (url.pathname === '/assets/app-A.js' || url.pathname === '/assets/app-B.js') {
      response.setHeader('Content-Type', 'text/javascript')
      const build = url.pathname === '/assets/app-A.js' ? 'A' : 'B'
      return response.end(`document.body.dataset.asset = "${build}"`)
    }
    if (url.pathname === '/') {
      const { build, documentGate, flushHeaders } = state
      response.setHeader('Content-Type', 'text/html')
      if (flushHeaders) response.write('<!doctype html>')
      if (request.headers['sec-fetch-mode'] === 'navigate') await documentGate
      return response.end(
        `${flushHeaders ? '' : '<!doctype html>'}<body><h1>Build ${build}</h1><script src="/assets/app-${build}.js"></script></body>`,
      )
    }
    if (url.pathname === '/oauth/authorize') {
      await new Promise(resolve => setTimeout(resolve, 2_500))
      response.writeHead(302, { Location: '/#connect-agent' })
      return response.end()
    }
    if (
      ['/v1/shape/calls', '/v1/recordings/demo', '/shopify/app', '/.well-known/openid-configuration'].includes(
        url.pathname,
      )
    ) {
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
  await expect(page.locator('body')).toHaveAttribute('data-asset', build)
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
    for (const path of [
      '/v1/shape/calls',
      '/v1/recordings/demo',
      '/shopify/app',
      '/.well-known/openid-configuration',
    ]) {
      const response = await page.goto(url + path)
      expect(response?.fromServiceWorker()).toBe(false)
      await expect(page.getByRole('heading', { name: 'Network response' })).toBeVisible()
    }
  } finally {
    await close()
  }
})
