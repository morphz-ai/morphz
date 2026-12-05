// Mounted production component, synthetic transport only. No installed app,
// business profile, Runtime, credential backend, or provider is contacted.
// Run: node dashboard/tests/browser/credentials-demand.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'

const applicationRequire = createRequire(new URL('../../../application/package.json', import.meta.url))
const { chromium } = applicationRequire('@playwright/test')
const fixture = 'virtual:credentials-demand.tsx'
process.chdir(fileURLToPath(new URL('../..', import.meta.url)))
const server = await createServer({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  configFile: false,
  plugins: [
    {
      name: 'credentials-demand',
      resolveId: id => (id === fixture ? id : undefined),
      load: id =>
        id === fixture
          ? `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import '/src/i18n';import '/src/index.css';import '/src/App.css';
      import {CredentialsPage} from '/src/pages/CredentialsPage.tsx';
      import {DashboardApiClient} from '/src/api/client.ts';
      const api=new DashboardApiClient({baseUrl:location.origin,token:'TEST-only'});
      createRoot(document.getElementById('root')).render(<main className="page-shell" data-color-mode="light"><section className="workspace"><CredentialsPage api={api} contextId="TEST-context" principalId="TEST-human"/></section></main>);
    `
          : undefined,
      configureServer(vite) {
        vite.middlewares.use('/__credentials', async (_req, res, next) => {
          try {
            const html = await vite.transformIndexHtml(
              '/__credentials',
              '<!doctype html><html><body><div id="root"></div><script type="module" src="/@id/virtual:credentials-demand.tsx"></script></body></html>',
            )
            res.setHeader('content-type', 'text/html')
            res.end(html)
          } catch (error) {
            next(error)
          }
        })
      },
    },
    react(),
  ],
  server: { host: '127.0.0.1', port: 0, strictPort: false },
  logLevel: 'error',
})
await server.listen()
let browser
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.MORPHZ_TEST_BROWSER_EXECUTABLE
      ? { executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE }
      : { channel: 'chrome' }),
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const errors = []
  page.on('pageerror', error => {
    errors.push(error.message)
    console.error('fixture page error:', error.message)
  })
  page.on('console', message => {
    if (message.type() === 'error') console.error('fixture console:', message.text())
  })
  const calls = []
  let holdMetadata = false,
    releaseMetadata
  const secret = name => ({
    name,
    secret_ref: `secret://runtime/${name}`,
    scope_kind: 'runtime',
    value_backend: 'morphz_env_file',
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  })
  const rows = Array.from({ length: 50 }, (_, i) => secret(`TEST_SECRET_${String(i).padStart(3, '0')}`))
  const backend = {
    id: 'morphz_env_file',
    storage_kind: 'host_env_file',
    supports_import: true,
    available: null,
    writable: null,
    checked: false,
    detail: 'TEST metadata only',
  }
  const empty = {
    secrets: [],
    backends: [],
    import_candidates: [],
    recent_usage: [],
    default_value_backend: 'morphz_env_file',
    has_more: false,
    next_cursor: null,
  }
  await page.route(
    url => url.pathname.startsWith('/api/'),
    async route => {
      const request = route.request(),
        url = new URL(request.url()),
        method = request.method()
      calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams) })
      if (method === 'POST') {
        const payload = request.postDataJSON()
        await route.fulfill({ json: secret(payload.name) })
        return
      }
      if (method === 'DELETE') {
        await route.fulfill({ json: { deleted: true } })
        return
      }
      assert.equal(url.pathname, '/api/admin/secrets')
      const collection = url.searchParams.get('collection') ?? 'secrets'
      if (collection === 'secrets') {
        if (holdMetadata)
          await new Promise(resolve => {
            releaseMetadata = resolve
          })
        await route.fulfill({ json: { ...empty, secrets: rows, backends: [backend] } })
        return
      }
      if (collection === 'imports') {
        assert.equal(url.searchParams.get('backend'), 'morphz_env_file')
        const continuation = url.searchParams.get('cursor')
        await route.fulfill({
          json: continuation
            ? { ...empty, import_candidates: [{ name: 'IMPORT_TEST', value_backend: 'morphz_env_file' }] }
            : { ...empty, has_more: true, next_cursor: 'import-next' },
        })
        return
      }
      if (collection === 'usage') {
        await route.fulfill({ json: empty })
        return
      }
      throw Error(`unexpected read: ${url}`)
    },
  )
  const address = server.httpServer.address()
  await page.goto(`http://127.0.0.1:${address.port}/__credentials`)
  await page.locator('.credential-catalog article').first().waitFor()
  await page.waitForTimeout(1200)
  assert.equal(
    calls.length,
    1,
    `initial page must not probe backends, enumerate imports, fetch audit, or drain metadata: ${JSON.stringify(calls)}`,
  )
  await page.locator('.credential-editor nav button').nth(1).click()
  await page.waitForFunction(() => document.querySelector('.credential-editor .history-more'))
  assert.equal(calls.filter(call => call.query.collection === 'imports').length, 1)
  assert.equal(
    await page.locator('.credential-empty-note').count(),
    0,
    'an incomplete empty page is not proof that no candidates exist',
  )
  await page.locator('.credential-editor .history-more').click()
  await page.locator('.credential-editor select option[value="IMPORT_TEST"]').waitFor({ state: 'attached' })
  assert.equal(calls.filter(call => call.query.collection === 'imports').length, 2)
  assert.equal(calls.at(-1).query.cursor, 'import-next')
  await page.locator('.credential-audit').scrollIntoViewIfNeeded()
  await page.waitForFunction(() => document.querySelector('.credential-audit p'))
  assert.equal(calls.filter(call => call.query.collection === 'usage').length, 1)
  const idleCount = calls.length
  await page.waitForTimeout(1200)
  assert.equal(calls.length, idleCount, 'healthy idle performs no I/O')

  // Native receipt wins over an older in-flight metadata page. A delete must
  // neither trigger reconciliation nor leave its old row resurrected.
  await page.locator('.credentials-view > .workspace-heading button').click()
  // The explicit refresh may refresh the currently visible audit/import mode.
  await page.waitForTimeout(150)
  holdMetadata = true
  await page.locator('.credentials-view > .workspace-heading button').click()
  await page.waitForFunction(() => document.querySelectorAll('.credential-catalog article').length === 50)
  while (!releaseMetadata) await new Promise(resolve => setTimeout(resolve, 10))
  const beforeMutation = calls.length
  await page.locator('.credential-catalog article').first().locator('nav button').nth(1).click()
  await page.waitForFunction(() => document.querySelectorAll('.credential-catalog article').length === 49)
  releaseMetadata()
  holdMetadata = false
  await page.waitForTimeout(300)
  assert.equal(
    await page.locator('.credential-catalog article').count(),
    49,
    'late metadata cannot overwrite a deletion receipt',
  )
  assert.equal(calls.length, beforeMutation + 1, 'mutation must publish its receipt without an automatic list GET')
  assert.equal(calls.at(-1).method, 'DELETE')
  assert.deepEqual(errors, [])
  await page.screenshot({ path: '/tmp/morphz-api-six-credentials.png', fullPage: true })
  console.log(
    JSON.stringify({
      result: 'passed',
      requests: calls.length,
      collections: calls.map(call => [call.method, call.query.collection ?? 'secrets']),
      screenshot: '/tmp/morphz-api-six-credentials.png',
    }),
  )
} finally {
  await browser?.close()
  await server.close()
}
