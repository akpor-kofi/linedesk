import assert from 'node:assert/strict'
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

test('the bundled error page retries only the configured origin, without a native bridge', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'offline-'))
  const previous = process.env.LINEDESK_APP_URL
  t.after(() => {
    rmSync(dir, { recursive: true })
    if (previous === undefined) delete process.env.LINEDESK_APP_URL
    else process.env.LINEDESK_APP_URL = previous
  })
  const config = join(dir, 'capacitor.config.ts')
  copyFileSync(join(import.meta.dirname, 'capacitor.config.ts'), config)
  cpSync(join(import.meta.dirname, 'www'), join(dir, 'www'), { recursive: true })
  const origin = "https://a'$&b.example:8443"
  process.env.LINEDESK_APP_URL = `${origin}/ignored`
  await import(pathToFileURL(config).href)
  const html = readFileSync(join(dir, 'dist/offline.html'), 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const events = new EventTarget()
  const button = { onclick: (_event: Event) => {} }
  const document = Object.assign(events, { hidden: true, getElementById: () => button })
  const requests: string[] = []
  let now = 0
  let tick = () => {}
  runInNewContext(script, {
    navigator: { language: 'en' },
    window: events,
    document,
    performance: { now: () => now },
    location: { replace: (url: string) => requests.push(url) },
    setInterval(fn: () => void, ms: number) {
      assert.equal(ms, 30000)
      tick = fn
    },
  })
  events.dispatchEvent(new Event('online'))
  tick()
  assert.deepEqual(requests, [])
  document.hidden = false
  events.dispatchEvent(new Event('visibilitychange'))
  events.dispatchEvent(new Event('online'))
  button.onclick(new Event('click'))
  assert.deepEqual(requests, [`${origin}/`])
  now += 1000
  button.onclick(new Event('click'))
  assert.equal(requests.length, 2)
  now += 30000
  tick()
  now += 30000
  events.dispatchEvent(new Event('online'))
  assert.deepEqual(requests, Array(4).fill(`${origin}/`))
})
