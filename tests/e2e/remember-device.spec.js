import { test, expect, chromium } from '@playwright/test'
import http from 'node:http'

test('remembered login survives a browser restart and explicit logout clears it', async ({ baseURL }, testInfo) => {
  const profile = testInfo.outputPath('synthetic-browser-profile')
  const user = { id: 'fixture', name: 'Fixture', roles: ['admin'], isActive: true }
  let restores = 0
  let logouts = 0
  let context
  const userSessions = new Set()
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, baseURL).pathname
    if (!path.startsWith('/api/')) {
      const upstream = http.request(new URL(req.url, baseURL), { method: req.method, headers: req.headers }, response => {
        res.writeHead(response.statusCode, response.headers)
        response.pipe(res)
      })
      upstream.on('error', () => { res.writeHead(502); res.end() })
      req.pipe(upstream)
      return
    }
    res.setHeader('Content-Type', 'application/json')
    if (path === '/api/auth/login') {
      let body = ''
      for await (const chunk of req) body += chunk
      const remembered = JSON.parse(body).rememberDevice === true
      userSessions.add('fixture')
      if (remembered) res.setHeader('Set-Cookie', '__Secure-otcm-device=fixture; Secure; HttpOnly; SameSite=Strict; Path=/api/auth/session; Max-Age=3600')
      res.end(JSON.stringify({ user, token: 'fixture', remembered }))
    } else if (path === '/api/auth/session/restore') {
      restores++
      if (req.headers['sec-fetch-site'] === 'same-origin' && req.headers.cookie?.includes('__Secure-otcm-device=fixture') && userSessions.has('fixture')) {
        res.end(JSON.stringify({ user, token: 'fixture' }))
      } else {
        res.writeHead(401)
        res.end('{}')
      }
    } else if (path === '/api/auth/session/logout') {
      logouts++
      if (req.headers.authorization === 'Bearer fixture') userSessions.delete('fixture')
      res.end('{}')
    } else {
      res.end(JSON.stringify(path === '/api/users' ? [user] : []))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  async function open() {
    context = await chromium.launchPersistentContext(profile, { baseURL: origin, headless: true })
    await context.addInitScript(() => localStorage.setItem('tcm_lang', 'en'))
    return context.pages()[0]
  }
  try {
    let page = await open()
    await page.goto('/login')
    await page.evaluate(() => localStorage.setItem('tcm_patients', '["previous-login"]'))
    await page.getByPlaceholder('Email address').fill('fixture@example.invalid')
    await page.getByPlaceholder('Password').fill('fixture-only')
    await page.getByRole('button', { name: 'Log In', exact: true }).click()
    await expect(page).toHaveURL(/\/dashboard$/)
    expect(await page.evaluate(() => localStorage.getItem('tcm_token'))).toBe(null)
    expect(await page.evaluate(() => localStorage.getItem('tcm_patients'))).toBe(null)
    await context.close()
    page = await open()
    await page.goto('/patients')
    await expect(page.locator('main')).toBeVisible()
    await expect(page).toHaveURL(/\/patients$/)
    expect(restores).toBe(1)
    await page.locator('.header-username').click()
    await page.getByRole('menuitem', { name: /log ?out/i }).click()
    await page.locator('.el-message-box').getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(page).toHaveURL(/\/login$/)
    expect(logouts).toBe(1)
    expect(userSessions.size).toBe(0)
    await context.close()
    page = await open()
    await page.goto('/patients')
    await expect(page).toHaveURL(/\/login$/)
    expect(restores).toBe(1)
  } finally {
    if (context) await context.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
