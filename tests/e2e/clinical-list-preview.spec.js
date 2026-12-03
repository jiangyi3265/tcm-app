import { test, expect } from '@playwright/test'

const patient = n => ({ id: 'patient-' + n, firstName: 'Fixture', lastName: 'Family ' + n,
  name: 'Family ' + n + ' Fixture', isActive: true, emails: [], gender: '' })
const records = Array.from({ length: 45 }, (_, i) => patient(i + 1))
const user = { id: 'preview-admin', name: 'Synthetic QA', roles: ['admin'], isActive: true }

function gate() {
  let release
  const wait = new Promise(resolve => { release = resolve })
  return { wait, release }
}

async function fixture(page, listResponse) {
  await page.addInitScript(user => {
    sessionStorage.setItem('tcm_token', 'fixture-token')
    sessionStorage.setItem('tcm_auth', JSON.stringify({ currentUser: user }))
    sessionStorage.setItem('tcm_users', JSON.stringify([user]))
    localStorage.setItem('tcm_lang', 'en')
  }, user)
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    const preview = route.request().headers()['x-list-preview'] === 'first'
    let body = await listResponse(path, preview, route)
    if (body === false) return
    if (body === undefined && path === '/api/patients') body = records
    if (body === undefined && path.startsWith('/api/patients/')) body = records.find(p => p.id === path.split('/').at(-1))
    if (path === '/api/users') body = [user]
    if (path === '/api/settings') body = { currency: 'CAD', serviceTypes: {}, priceLists: [], rooms: [] }
    await route.fulfill({ json: body ?? [] })
  })
}

test('first twenty patients are usable before the rest arrive; search and last page include all rows', async ({ page }) => {
  const full = gate()
  let fullReads = 0
  await fixture(page, async (path, preview) => {
    if (path !== '/api/patients') return
    if (preview) return { rows: records.slice(0, 20), complete: false }
    fullReads++
    await full.wait
    return records
  })
  try {
    await page.goto('/patients', { waitUntil: 'domcontentloaded' })
    const names = page.locator('.patient-name-cell')
    await expect(names).toHaveCount(20)
    await expect(names.nth(19)).toContainText('Fixture Family 20')
    await expect.poll(() => fullReads).toBe(1)
    await expect(page.getByRole('status').filter({ hasText: 'Loading remaining records' })).toBeVisible()
    expect(await page.evaluate(() => sessionStorage.getItem('tcm_patients'))).toBeNull()
    full.release()
    await page.locator('.el-pager li').filter({ hasText: /^2$/ }).click()
    await expect(names.first()).toContainText('Fixture Family 21')
    await page.locator('.el-pager li').filter({ hasText: /^3$/ }).click()
    await expect(names).toHaveCount(5)
    await expect(names.last()).toContainText('Fixture Family 45')
    await page.getByPlaceholder('Search name, email or phone...').fill('Family 41')
    await expect(names).toHaveCount(1)
    await expect(names.first()).toContainText('Fixture Family 41')
  } finally {
    full.release()
  }
})

test('consultation preview has the patient name before the patient list finishes', async ({ page }) => {
  const full = gate()
  const visit = { id: 'visit-45', patientId: records[44].id, date: '2026-11-18', status: 'draft',
    consultationId: 'TEST-VISIT', createdAt: '2026-11-18T10:00:00Z' }
  await fixture(page, async (path, preview) => {
    if (path === '/api/patients') {
      if (preview) return { rows: records.slice(0, 20), complete: false }
      await full.wait
      return records
    }
    if (path === '/api/consultations') {
      if (preview) return { rows: [{ ...visit, previewPatient: records[44] }], complete: false }
      await full.wait
      return [visit]
    }
  })
  try {
    await page.goto('/consultations', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('.el-table__row').filter({ hasText: 'TEST-VISIT' })).toContainText('Fixture Family 45')
    full.release()
    await expect(page.getByText('Loading remaining records…')).toHaveCount(0)
    await expect(page.locator('.el-table__row').filter({ hasText: 'TEST-VISIT' })).toContainText('Fixture Family 45')
  } finally {
    full.release()
  }
})

test('patient files keep the first rows when background loading fails, then recover on refresh', async ({ page }) => {
  const files = Array.from({ length: 24 }, (_, i) => ({ id: i + 1, fileName: 'Fixture file ' + (i + 1),
    patientId: records[44].id, fileType: 'document', resource: '/profile/test-' + i + '.pdf' }))
  const full = gate()
  let fail = true
  await fixture(page, async (path, preview, route) => {
    if (path !== '/api/files/patient/patient-45') return
    if (preview) return { rows: files.slice(0, 20), complete: false }
    await full.wait
    if (fail) {
      fail = false
      await route.fulfill({ status: 503, json: { message: 'Temporary fixture failure' } })
      return false
    }
    return files
  })
  try {
    await page.goto('/patients/patient-45', { waitUntil: 'domcontentloaded' })
    await page.getByRole('tab', { name: /Files/ }).click()
    await expect(page.locator('.files-count')).toHaveText(/^20\b/)
    full.release()
    await expect(page.locator('.files-tab [role="alert"]')).toContainText('Could not load all records')
    await expect(page.locator('.files-count')).toHaveText(/^20\b/)
    await page.locator('.files-toolbar button').first().click()
    await expect(page.locator('.files-count')).toHaveText(/^24\b/)
    await expect(page.locator('.files-tab [role="alert"]')).toHaveCount(0)
  } finally {
    full.release()
  }
})
