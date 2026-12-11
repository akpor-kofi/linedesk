// Serve two tiny builds so Chromium exercises the real worker, including its lifetime and cache.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { expect, type Page, test } from '@playwright/test'

type Build = 'A' | 'B'

async function serveBuilds() {
  const worker = await readFile(new URL('../public/sw.js', import.meta.url))
  const state: { build: Build; documentGate?: Promise<void> } = { build: 'A' }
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
      const { build, documentGate } = state
      if (request.headers['sec-fetch-mode'] === 'navigate') await documentGate
      response.setHeader('Content-Type', 'text/html')
      return response.end(
        `<!doctype html><body><h1>Build ${build}</h1><script src="/assets/app-${build}.js"></script></body>`,
      )
    }
    if (url.pathname === '/v1/shape/calls' || url.pathname === '/v1/recordings/demo') {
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

test('a stalled navigation boots the cached build and saves the new build for the next reload', async ({
  page,
  context,
}) => {
  const { state, url, close } = await serveBuilds()
  try {
    await page.goto(url)
    await registerWorker(page, 'A')

    state.build = 'B'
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

    await context.setOffline(false)
    for (const path of ['/v1/shape/calls', '/v1/recordings/demo']) {
      const response = await page.goto(url + path)
      expect(response?.fromServiceWorker()).toBe(false)
      await expect(page.getByRole('heading', { name: 'Network response' })).toBeVisible()
    }
  } finally {
    await close()
  }
})
