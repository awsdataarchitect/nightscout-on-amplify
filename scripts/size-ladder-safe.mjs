// Where does the front door start refusing request bodies? Safe against a LIVE feed: every entry has sgv 0, which the app
// rejects with 400 before touching the database, so nothing can be written whichever layer answers.
// Edge refusals are HTML/text from CloudFront; the app's own 400 is JSON.
// usage: node scripts/size-ladder-safe.mjs [appBaseUrl]      (default: the deployed preview URL)      (reads .secrets/api-secret.txt and .secrets/test-users.json; prints no secrets)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { liveCloud, loadCreds } from './lib/live.mjs'

const base = (process.argv[2] ?? liveCloud().previewUrl).replace(/\/$/, '')
const c = loadCreds({ needUsers: false })
const sha1 = createHash('sha1').update(c.apiSecret).digest('hex')
const date = Date.now() - 3600_000
const sizes = [1000, 4000, 7000, 8000, 8191, 8192, 8193, 8400, 12000, 16000, 16383, 16384, 16385, 20000, 65536]
const rows = []
console.log('target | actual bytes | status | answered by | server header')
for (const target of sizes) {
  const entry = { sgv: 0, date, device: 'size-ladder-invalid', direction: 'Flat' }
  const base0 = JSON.stringify([{ ...entry, pad: '' }]).length
  const body = JSON.stringify([{ ...entry, pad: 'x'.repeat(Math.max(0, target - base0)) }])
  const r = await fetch(`${base}/api/v1/entries`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'size-ladder-safe/1.0', 'api-secret': sha1 }, body })
  const text = await r.text()
  let json = false; try { JSON.parse(text); json = true } catch { /* html */ }
  const row = { target, bytes: Buffer.byteLength(body), status: r.status, answered_by: json ? 'app' : 'edge', server: r.headers.get('server') ?? null }
  rows.push(row)
  console.log(String(row.target).padStart(6), '|', String(row.bytes).padStart(12), '|', row.status, '|', row.answered_by.padEnd(4), '|', row.server ?? '')
}
const firstEdge = rows.find((r) => r.answered_by === 'edge')
const lastApp = [...rows].reverse().find((r) => r.answered_by === 'app')
const out = { at: new Date().toISOString(), base, first_refused_at_edge_bytes: firstEdge?.bytes ?? null, last_reached_app_bytes: lastApp?.bytes ?? null, rows }
mkdirSync('test-results', { recursive: true })
writeFileSync('test-results/size-ladder.json', JSON.stringify(out, null, 2))
console.log(`\nlargest body that reached the app: ${out.last_reached_app_bytes} bytes; smallest refused at the edge: ${out.first_refused_at_edge_bytes} bytes -> test-results/size-ladder.json`)
