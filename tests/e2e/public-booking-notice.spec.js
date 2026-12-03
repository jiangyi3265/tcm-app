import { expect, test } from '@playwright/test'

test('an open booking page retires the selected slot just after the clinic deadline', async ({ page }) => {
  // The server is at noon in Toronto. The device clock is deliberately a day ahead.
  const noon = Date.parse('2026-12-27T17:00:00Z')
  await page.clock.install({ time: new Date('2026-12-28T01:59:59Z') })
  await page.clock.pauseAt(new Date('2026-12-28T02:00:00Z'))
  let afterDeadline = false
  const options = {
    publicWindowStart: '2026-12-27', publicWindowEnd: '2026-12-27', publicBooking: { leadHours: 2 },
    serviceTypes: [{ key: 'followup', label: 'Follow-up', duration: 30 }],
    practitioners: [{ id: 'qa-doctor', name: 'QA', serviceKeys: ['followup'] }],
  }
  await page.route('**/api/public-booking/options', route => route.fulfill({ json: options }))
  await page.route('**/api/public-booking/schedule**', route => {
    const hours = afterDeadline ? [15] : [14, 15]
    return route.fulfill({ json: {
      ...options, serverTimeMs: noon + Number(afterDeadline),
      days: [{ date: '2026-12-27', slots: hours.map(hour => ({
        startTime: `2026-12-27T${hour}:00:00`, endTime: `2026-12-27T${hour}:30:00`, status: 'available',
        assignedPractitionerId: 'qa-doctor', bookingCutoffMs: noon + (hour - 14) * 3600000,
      })) }],
    } })
  })
  await page.goto('/booking')
  await expect(page.getByText(/at least 2 hours before your appointment/)).toBeVisible()
  await expect(page.getByRole('button', { name: '2:00 PM', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByPlaceholder('First name', { exact: true }).fill('Test')
  afterDeadline = true
  await page.clock.runFor(1)
  await expect(page.getByRole('button', { name: '2:00 PM', exact: true })).toHaveCount(0)
  await expect(page.getByText('Your selected time is no longer available. Please choose another time.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Submit Booking' })).toBeDisabled()
  await expect(page.getByPlaceholder('First name', { exact: true })).toHaveValue('Test')
  await page.getByRole('button', { name: '3:00 PM', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Submit Booking' })).toBeEnabled()
})
