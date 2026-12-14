import { expect, type Locator, test } from '@playwright/test'

// Keep the viewport fixed. Chromium mobile emulation can expand innerWidth to fit overflowing content.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

test('pages fit the phone width without scrolling sideways', async ({ page }) => {
  async function checkWidth(name: string, content: Locator) {
    await expect(content, name).toBeVisible({ timeout: 30_000 })
    // The closed menu sits beyond the right edge. Only the document's scrollable width matters.
    const { width, viewport } = await page.evaluate(async () => {
      await document.fonts.ready
      return { width: document.documentElement.scrollWidth, viewport: window.innerWidth }
    })
    expect.soft(width, `${name}: document ${width}px, viewport ${viewport}px`).toBeLessThanOrEqual(viewport)
  }

  await page.goto('/#calls')
  const row = page.locator('[role="listitem"][data-call-id]:not([data-unread])').first()
  await checkWidth('Inbox', row)
  await row.getByRole('link').first().tap()
  await checkWidth('Call', page.getByRole('region', { name: 'Summary' }))

  await page.goto('/#contacts')
  await checkWidth('Contacts', page.locator('[role="listitem"][data-contact-id]').first())
  await page.getByRole('link', { name: 'Insights' }).tap()
  await checkWidth('Insights', page.getByRole('region', { name: 'Key numbers' }))

  await page.getByRole('button', { name: 'Menu', exact: true }).tap()
  const settings = page.getByRole('link', { name: 'Settings', exact: true })
  await expect(settings).toBeInViewport({ ratio: 1 })
  await checkWidth('Menu', settings)
  await settings.tap()
  await checkWidth('Settings', page.getByRole('region', { name: 'Assistants' }))

  await page.goto('/#assistant')
  await checkWidth('Assistant', page.getByRole('region', { name: /^Calls you miss/ }))
  await page.goto('/#workspace')
  await checkWidth('Workspace', page.getByRole('region', { name: 'General', exact: true }))
  await page.goto('/#account')
  await checkWidth('Account', page.getByRole('region', { name: 'Profile', exact: true }))
})
