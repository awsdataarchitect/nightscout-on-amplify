// E2E checks for Nightscout on Amplify Gen 3. Same script for a local and a cloud backend.
// usage: node scripts/e2e.mjs [<appBaseUrl> <backendUrl> <publishableKey> [label]]      (no arguments: the deployed preview)
// Reads .secrets/api-secret.txt and .secrets/test-users.json. Prints a table and writes test-results/e2e-<label>.json. Never prints secrets.
//
// E2E_MODE=full  inserts synthetic rows, so it needs a throwaway database. Default for a local backend.
// E2E_MODE=live  never inserts, updates or deletes a glucose row. Safe against real data. Default for a cloud backend.
//                (The one write it can cause is the bridge's own Dexcom sync, which is the product working.)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createClient } from '@aws-amplifygen3/backend-client-js'
import { liveCloud, loadCreds } from './lib/live.mjs'

let [appUrl, backendUrl, pk, label = 'run'] = process.argv.slice(2)
if (!appUrl || !backendUrl || !pk) { const L = liveCloud(); appUrl = L.previewUrl; backendUrl = L.backendUrl; pk = L.publishableKey; label = process.argv[2] && !process.argv[3] ? process.argv[2] : 'live' }
const isLocalBackend = /^https?:\/\/(localhost|127\.0\.0\.1)/.test(backendUrl)
const MODE = process.env.E2E_MODE ?? (isLocalBackend ? 'full' : 'live')
if (!['full', 'live'].includes(MODE)) { console.error('E2E_MODE must be full or live'); process.exit(2) }
if (MODE === 'full' && !isLocalBackend && process.env.E2E_ALLOW_FULL_ON_CLOUD !== '1') {
  console.error('Refusing E2E_MODE=full against a cloud backend: it writes synthetic rows. Set E2E_ALLOW_FULL_ON_CLOUD=1 only for a throwaway app.')
  process.exit(2)
}
const FULL = MODE === 'full'
console.log(`mode: ${MODE}`)

const c = loadCreds()
const sha1 = createHash('sha1').update(c.apiSecret).digest('hex')
const H = { 'content-type': 'application/json', 'user-agent': 'e2e-nightscout-amplify/1.0' }
const results = []
const rec = (id, name, pass, evidence) => { results.push({ id, name, pass, evidence }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${id.padEnd(5)} ${name.padEnd(62)} ${evidence}`) }
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] }
async function timed(fn) { const t0 = performance.now(); const r = await fn(); return [r, Math.round(performance.now() - t0)] }

const base = appUrl.replace(/\/$/, '')
const now = Date.now()
const dev = `e2e-${now}`
const auth = { ...H, 'api-secret': sha1 }

// ---- Nightscout API contract ------------------------------------------------------------------
{
  const [r, ms] = await timed(() => fetch(`${base}/api/v1/status.json`, { headers: { 'user-agent': H['user-agent'] } }))
  const j = await r.json().catch(() => ({}))
  rec('A1', 'GET status.json is public and says ok', r.status === 200 && j.status === 'ok', `HTTP ${r.status} ${ms} ms`)
}
{
  const r = await fetch(`${base}/api/v1/entries`, { method: 'POST', headers: H, body: JSON.stringify([{ sgv: 100, date: now }]) })
  rec('A2', 'POST entries without api-secret is rejected', r.status === 401, `HTTP ${r.status}`)
  const r2 = await fetch(`${base}/api/v1/entries`, { method: 'POST', headers: { ...H, 'api-secret': 'deadbeef'.repeat(5) }, body: JSON.stringify([{ sgv: 100, date: now }]) })
  rec('A3', 'POST entries with a wrong api-secret is rejected', r2.status === 401, `HTTP ${r2.status}`)
}
if (FULL) {
  const t0 = Math.floor(now / 1000) * 1000 - 60_000
  const body = [
    { type: 'sgv', sgv: 131, direction: 'FortyFiveUp', device: dev, date: t0, dateString: new Date(t0).toISOString() },
    { type: 'sgv', sgv: 126, direction: 'Flat', device: dev, date: t0 - 300_000, dateString: new Date(t0 - 300_000).toISOString() },
  ]
  const [r, ms] = await timed(() => fetch(`${base}/api/v1/entries`, { method: 'POST', headers: auth, body: JSON.stringify(body) }))
  const j = await r.json().catch(() => null)
  rec('A4', 'POST 2 entries (xDrip+ style) inserts both', r.status === 200 && Array.isArray(j) && j.length === 2, `HTTP ${r.status} ${ms} ms, inserted=${r.headers.get('x-inserted')}, db=${r.headers.get('x-db-ms')} ms`)
  const [r2] = await timed(() => fetch(`${base}/api/v1/entries`, { method: 'POST', headers: auth, body: JSON.stringify(body) }))
  const j2 = await r2.json().catch(() => null)
  rec('A5', 'Re-POSTing the same entries is idempotent (no duplicates)', r2.status === 200 && Array.isArray(j2) && j2.length === 0, `HTTP ${r2.status} inserted=${r2.headers.get('x-inserted')}`)
}
{
  const bad = await fetch(`${base}/api/v1/entries`, { method: 'POST', headers: auth, body: JSON.stringify([{ sgv: 0, date: now }]) })
  rec('A6', 'POST with sgv=0 is rejected with 400', bad.status === 400, `HTTP ${bad.status}`)
  const fut = await fetch(`${base}/api/v1/entries`, { method: 'POST', headers: auth, body: JSON.stringify([{ sgv: 100, date: now + 3_600_000 }]) })
  rec('A7', 'POST with a future date is rejected with 400', fut.status === 400, `HTTP ${fut.status}`)
}
{
  const r = await fetch(`${base}/api/v1/entries/current`, { headers: auth })
  const j = await r.json().catch(() => null)
  rec('A8', 'GET entries/current returns one sgv entry', r.status === 200 && Array.isArray(j) && j.length === 1 && typeof j[0].sgv === 'number', `HTTP ${r.status}`)
  const r2 = await fetch(`${base}/api/v1/entries.json?count=5`, { headers: auth })
  const j2 = await r2.json().catch(() => null)
  rec('A9', 'GET entries.json?count=5 returns 5, newest first', r2.status === 200 && j2?.length === 5 && j2[0].date >= j2[4].date, `HTTP ${r2.status} rows=${j2?.length}`)
  const r3 = await fetch(`${base}/api/v1/entries.json?count=5`)
  rec('A10', 'GET entries.json without api-secret is rejected', r3.status === 401, `HTTP ${r3.status}`)
}

// ---- Request size: the platform front door refuses bodies of 8 KiB and above ----------------------
// One day of readings is about 25 KB, so a bulk uploader has to send small batches.
const day = Array.from({ length: 288 }, (_, i) => { const d = now - (i + 10) * 300_000 - 7; return { sgv: 90 + (i % 60), direction: 'Flat', device: `${dev}-bulk`, date: d } })
if (FULL) {
  const big = await fetch(`${base}/api/v1/entries`, { method: 'POST', headers: auth, body: JSON.stringify(day) })
  const fromApp = big.headers.get('x-db-ms') != null
  rec('B1', 'Single 25 KB POST: accepted locally', big.status === 200, `HTTP ${big.status}, reached app handler=${fromApp}, bytes=${JSON.stringify(day).length}`)
  const CHUNK = 40 // ~4 KB per request
  let inserted = 0, worst = 0, failed = 0
  const t = performance.now()
  for (let i = 0; i < day.length; i += CHUNK) {
    const [r, ms] = await timed(() => fetch(`${base}/api/v1/entries`, { method: 'POST', headers: { ...auth, 'x-e2e-chunk': String(i / CHUNK) }, body: JSON.stringify(day.slice(i, i + CHUNK).map((e) => ({ ...e, device: `${dev}-chunked` }))) }))
    if (r.status !== 200) failed++
    inserted += Number(r.headers.get('x-inserted') ?? 0); worst = Math.max(worst, ms)
  }
  rec('B2', 'Chunked bulk upload (288 entries as 8 requests of 40) works', failed === 0 && inserted === 288, `inserted=${inserted}, failed=${failed}, slowest=${worst} ms, total=${Math.round(performance.now() - t)} ms`)
} else {
  // Same size, but every entry is invalid (sgv 0), so nothing can be written whether the edge or the app answers.
  const invalid = JSON.stringify(day.map((e) => ({ ...e, sgv: 0 })))
  const big = await fetch(`${base}/api/v1/entries`, { method: 'POST', headers: auth, body: invalid })
  const ct = big.headers.get('content-type') ?? ''
  rec('B1', 'Oversized (25 KB) invalid POST is refused, never accepted', big.status === 403 || big.status === 400, `HTTP ${big.status} (${ct.includes('json') ? 'answered by the app' : 'answered at the edge'}), bytes=${invalid.length}`)
}

// ---- CORS: what a browser needs (cloud only) ----------------------------------------------------
// Node sends no Origin header unless told to, so SDK-based checks pass even when a browser is blocked.
// This replays the browser's preflight with an Origin. The local stack trusts the dev server through `local run`.
if (!isLocalBackend) {
  const preflight = async (origin) => {
    const r = await fetch(`${backendUrl}/auth/sign-in/email`, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,apikey' } })
    return { status: r.status, acao: r.headers.get('access-control-allow-origin') }
  }
  const own = new URL(base).origin
  const a = await preflight(own)
  rec('C1', "Backend allows browser calls from the app's own origin (CORS preflight)", a.acao === own, `HTTP ${a.status}, access-control-allow-origin=${a.acao ?? 'absent'}`)
  const e = await preflight('https://evil.example.com')
  rec('C2', 'Backend refuses browser calls from an unrelated origin', !e.acao, `HTTP ${e.status}, access-control-allow-origin=${e.acao ?? 'absent'}`)
}

// ---- Access control and the Dexcom bridge --------------------------------------------------------
const mk = () => createClient(backendUrl, pk, { auth: isLocalBackend ? { authMode: 'cookie' } : { authMode: 'token', sessionStore: 'memory' } })
{
  const r = await mk().auth.signUp.email({ email: `e2e-signup-${now}@example.invalid`, password: 'Correct-horse-battery-1', name: 'e2e' })
  rec('D1', 'Public sign-up is closed', Boolean(r.error), r.error ? `${r.error.status ?? ''} ${r.error.code ?? ''}`.trim() : `CREATED A USER (bad): delete e2e-signup-${now}@example.invalid`)
}
{
  const [r, ms] = await timed(() => fetch(`${base}/api/bridge/sync`, { method: 'POST', headers: { 'user-agent': H['user-agent'] } }))
  const text = await r.text()
  let j = null; try { j = JSON.parse(text) } catch { /* not json */ }
  const known = ['ok', 'skipped', 'error', 'not-configured']
  const clean = !/password|session|BRIDGE_|token|secret|dexcom\.com/i.test(text)
  rec('D2', 'Bridge sync answers with a status only and leaks nothing', r.status === 200 && j && known.includes(j.status) && Object.keys(j).sort().join() === 'inserted,status' && clean, `HTTP ${r.status} ${ms} ms status=${j?.status} inserted=${j?.inserted}`)
}
if (!FULL) {
  const r = await fetch(`${base}/api/v1/entries/current`, { headers: auth })
  const j = await r.json().catch(() => null)
  const e = Array.isArray(j) ? j[0] : null
  const ageMin = e ? (Date.now() - e.date) / 60000 : null
  rec('D3', 'Live Dexcom feed is fresh: newest reading <= 15 min old, from share2', r.status === 200 && Boolean(e) && ageMin <= 15 && ageMin >= -5 && e.device === 'share2', e ? `age=${ageMin.toFixed(1)} min, device=${e.device}` : `HTTP ${r.status}, no entry`)
  const rr = await fetch(`${base}/api/v1/entries.json?count=1000`, { headers: auth })
  const jj = await rr.json().catch(() => [])
  const devices = [...new Set((Array.isArray(jj) ? jj : []).map((x) => x.device))]
  const synthetic = devices.filter((d) => /^(poc-sim|e2e-|size-ladder|waf-probe)/.test(d))
  rec('D4', 'No synthetic rows in the feed', rr.status === 200 && jj.length > 0 && synthetic.length === 0, `rows=${jj.length}, devices=${devices.join(',')}`)
}

// ---- Row level security over the real browser path (SDK, user JWT) -------------------------------
if (FULL) {
  const v = mk()
  const si = await v.auth.signIn.email({ email: c.viewerEmail, password: c.viewerPassword })
  rec('R1', 'Viewer can sign in', !si.error, si.error ? `${si.error.status} ${si.error.message}` : 'ok')
  const lat = []
  let rows = 0
  for (let i = 0; i < 12; i++) {
    const [res, ms] = await timed(() => v.from('entries').select('date_ms,sgv,direction').eq('type', 'sgv').gte('date_ms', now - 24 * 3600e3).order('date_ms', { ascending: true }))
    if (res.error) { rec('R2', 'Viewer reads last 24 h', false, `${res.error.code} ${res.error.message}`); break }
    lat.push(ms); rows = res.data.length
  }
  if (lat.length) rec('R2', 'Viewer reads last 24 h through RLS (12 calls)', rows >= 288, `rows=${rows} first=${lat[0]} ms p50=${pct(lat, 50)} ms p95=${pct(lat, 95)} ms max=${Math.max(...lat)} ms`)
  const w = await v.from('entries').insert({ date_ms: now, ts: new Date(now).toISOString(), sgv: 111, device: 'browser-write' })
  rec('R3', 'Viewer cannot INSERT into entries from the browser', Boolean(w.error), w.error ? `${w.error.code}` : 'WROTE (bad)')
  const u = await v.from('entries').update({ sgv: 1 }).eq('device', dev).select()
  rec('R4', 'Viewer cannot UPDATE entries', Boolean(u.error) || (u.data ?? []).length === 0, u.error ? u.error.code : `rows changed=${u.data?.length}`)
  const d = await v.from('entries').delete().eq('device', dev).select()
  rec('R5', 'Viewer cannot DELETE entries', Boolean(d.error) || (d.data ?? []).length === 0, d.error ? d.error.code : `rows deleted=${d.data?.length}`)
  const vw = await v.from('viewers').select('user_id')
  rec('R6', 'Viewer sees only their own viewers row', !vw.error && vw.data.length === 1, vw.error ? vw.error.code : `rows=${vw.data.length}`)
  const bs = await v.from('bridge_state').select('last_success_at,last_attempt_at,locked_until,last_error_code,last_trigger')
  rec('R13', 'Viewer reads the bridge status columns', !bs.error && bs.data.length === 1, bs.error ? bs.error.code : `rows=${bs.data.length}`)
}
{
  const o = mk()
  const si = await o.auth.signIn.email({ email: c.outsiderEmail, password: c.outsiderPassword })
  const r = await o.from('entries').select('id').limit(5)
  rec('R7', 'Signed-in non-viewer reads nothing (empty, no error)', !si.error && !r.error && r.data.length === 0, si.error ? si.error.message : r.error ? r.error.code : `rows=${r.data.length}`)
  const x = await o.from('viewers').insert({ user_id: 'self-promote' })
  rec('R8', 'Non-viewer cannot add themselves to the allowlist', Boolean(x.error), x.error ? x.error.code : 'WROTE (bad)')
  const st = await o.from('bridge_state').select('last_success_at').limit(1)
  rec('R10', 'Non-viewer cannot read the bridge status', st.error ? true : st.data.length === 0, st.error ? st.error.code : `rows=${st.data.length}`)
  const sid = await o.from('bridge_state').select('session_id').limit(1)
  rec('R11', 'No browser role can read the Dexcom session id', Boolean(sid.error), sid.error ? sid.error.code : `READABLE (bad) rows=${sid.data.length}`)
  const lg = await o.from('bridge_log').select('id').limit(1)
  rec('R12', 'No browser role can read bridge_log', Boolean(lg.error) || lg.data.length === 0, lg.error ? lg.error.code : `rows=${lg.data.length}`)
}
{
  const a = createClient(backendUrl, pk)
  const r = await a.from('entries').select('id').limit(1)
  rec('R9', 'Anonymous visitor is denied (42501)', r.error?.code === '42501', r.error ? r.error.code : `rows=${r.data?.length}`)
}

mkdirSync('test-results', { recursive: true })
writeFileSync(`test-results/e2e-${label}.json`, JSON.stringify({ at: new Date().toISOString(), mode: MODE, appUrl, backendUrl, results }, null, 2))
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed (${MODE}) -> test-results/e2e-${label}.json`)
process.exit(failed.length ? 1 : 0)
