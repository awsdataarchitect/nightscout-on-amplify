// CORS: replay what a browser would send. Node's fetch sends no Origin, so earlier runs never saw CORS headers.
// Records the SDK's real requests (sign-in + one Data API read) with a fetch wrapper, then sends the preflight
// (OPTIONS + Origin + Access-Control-Request-*) for each, and the real request with Origin, for two origins:
// the app's own URL (should be allowed) and an unrelated one (should be refused).
// usage: node scripts/probe-cors.mjs      (finds the deployed app through the AWS CLI; reads .secrets/api-secret.txt and .secrets/test-users.json; prints no secrets)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createClient } from '@aws-amplifygen3/backend-client-js'
import { liveCloud, loadCreds } from './lib/live.mjs'

const cloud = liveCloud()
const c = loadCreds()
const appOrigin = new URL(cloud.previewUrl).origin
const ORIGINS = { own_app: appOrigin, unrelated: 'https://evil.example.com' }

// 1) record the SDK's own requests (URL, method, header NAMES only)
const seen = []
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const method = (init.method ?? (typeof input === 'object' && input.method) ?? 'GET').toUpperCase()
  const h = new Headers(init.headers ?? (typeof input === 'object' ? input.headers : undefined))
  seen.push({ url, method, headerNames: [...h.keys()].map((k) => k.toLowerCase()).sort() })
  return realFetch(input, init)
}
const b = createClient(cloud.backendUrl, cloud.publishableKey, { auth: { authMode: 'token', sessionStore: 'memory' } })
await b.auth.signIn.email({ email: c.viewerEmail, password: c.viewerPassword })
await b.from('entries').select('date_ms').limit(1)
globalThis.fetch = realFetch

const uniq = []
for (const s of seen) if (!uniq.some((u) => u.url.split('?')[0] === s.url.split('?')[0] && u.method === s.method)) uniq.push(s)

// 2) preflight + real request with an Origin header, per origin
const pick = (r) => Object.fromEntries([...r.headers].filter(([k]) => k.startsWith('access-control-') || k === 'vary'))
const rows = []
for (const [oname, origin] of Object.entries(ORIGINS)) {
  for (const s of uniq) {
    const path = new URL(s.url).pathname
    const pre = await realFetch(s.url, {
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': s.method, 'access-control-request-headers': s.headerNames.filter((h) => !['origin', 'host', 'user-agent', 'accept', 'accept-encoding', 'content-length'].includes(h)).join(',') },
    })
    const allowOrigin = pre.headers.get('access-control-allow-origin')
    const allowHeaders = (pre.headers.get('access-control-allow-headers') ?? '').toLowerCase()
    const allowMethods = (pre.headers.get('access-control-allow-methods') ?? '').toUpperCase()
    const need = s.headerNames.filter((h) => !['origin', 'host', 'user-agent', 'accept', 'accept-encoding', 'content-length', 'content-type'].includes(h))
    const headersOk = allowHeaders === '*' || need.every((h) => allowHeaders.split(',').map((x) => x.trim()).includes(h))
    const methodOk = allowMethods.includes(s.method) || allowMethods === '*'
    const originOk = allowOrigin === origin || allowOrigin === '*'
    rows.push({ origin_case: oname, origin, path, method: s.method, preflight_status: pre.status, allow_origin: allowOrigin, headers_ok: headersOk, method_ok: methodOk, browser_would_allow: pre.status < 300 && originOk && headersOk && methodOk, response_headers: pick(pre) })
  }
  // actual (non-preflight) GET to /health-like public path with Origin, to see response headers
  const h = await realFetch(`${cloud.backendUrl}/health`, { headers: { origin } })
  rows.push({ origin_case: oname, origin, path: '/health', method: 'GET', status: h.status, allow_origin: h.headers.get('access-control-allow-origin'), response_headers: pick(h) })
}
mkdirSync('test-results', { recursive: true })
writeFileSync('test-results/cors.json', JSON.stringify({ at: new Date().toISOString(), sdk_requests: uniq, rows }, null, 2))
for (const r of rows) console.log(JSON.stringify({ case: r.origin_case, path: r.path, method: r.method, status: r.preflight_status ?? r.status, allow_origin: r.allow_origin, browser_would_allow: r.browser_would_allow ?? null }))
