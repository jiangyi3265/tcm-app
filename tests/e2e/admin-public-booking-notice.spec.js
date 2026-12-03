import { test, expect } from '@playwright/test'

test('an admin can save and reload just the notice hours after a delayed settings read', async ({ page }) => {
  const user = { id: 'notice-admin', name: 'Notice Admin', roles: ['admin'], isActive: true }
  const settings = { currency: 'CAD', clinicName: 'Existing clinic', publicBookingLeadHours: 4 }
  const writes = []
  const errors = []
  let releaseInitialRead
  const initialRead = new Promise(resolve => { releaseInitialRead = resolve })
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(user => {
    sessionStorage.setItem('tcm_token', 'fixture-token')
    sessionStorage.setItem('tcm_auth', JSON.stringify({ currentUser: user }))
    localStorage.setItem('tcm_lang', 'en')
  }, user)
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/settings') {
      await initialRead
      return route.fulfill({ json: settings })
    }
    if (path === '/api/settings/base') {
      const updates = route.request().postDataJSON()
      writes.push(updates)
      if (writes.length === 1) return route.fulfill({ json: { code: 500, msg: 'Temporary save failure' } })
      Object.assign(settings, updates)
      return route.fulfill({ json: settings })
    }
    return route.fulfill({ json: path === '/api/users' ? [user] : [] })
  })

  await page.goto('/admin')
  const tab = page.getByRole('tab', { name: 'Settings', exact: true })
  const input = page.getByRole('spinbutton', { name: 'Minimum notice (hours)' })
  const save = page.getByRole('button', { name: 'Save Settings', exact: true })
  await tab.click()
  await expect(input).toHaveValue('2')
  releaseInitialRead()
  await expect(input).toHaveValue('4')
  await input.fill('0')
  await input.press('Tab')
  await save.click()
  await expect(page.getByText('Temporary save failure', { exact: true })).toBeVisible()
  await save.click()
  await expect(page.getByText('Settings saved', { exact: true })).toBeVisible()
  expect(writes).toEqual([{ publicBookingLeadHours: 0 }, { publicBookingLeadHours: 0 }])
  await page.reload()
  await tab.click()
  await expect(input).toHaveValue('0')
  expect(errors).toEqual([])
})
