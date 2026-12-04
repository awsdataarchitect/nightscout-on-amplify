// ONE live sign-in against Dexcom Share with the credentials in .secrets/dexcom.env.
// Prints facts about the response (shapes, counts, ages), never the credentials, ids or glucose values.
// It makes exactly one attempt and never retries: repeated failed sign-ins can lock a Dexcom account.
// usage: node scripts/dexcom-login-test.mjs
import { readFileSync } from 'node:fs'
import { shareBase, authenticate, login, readGlucose, parseShareDate, DexcomError } from '../lib/dexcom.ts'

const env = Object.fromEntries(
  readFileSync('.secrets/dexcom.env', 'utf8').split('\n').filter(Boolean).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)] }),
)
const base = shareBase(env.BRIDGE_SERVER)
console.log('server host:', new URL(base).host)

try {
  const t0 = Date.now()
  const accountId = await authenticate(base, env.BRIDGE_USER_NAME, env.BRIDGE_PASSWORD)
  console.log(`authenticate: ok (${Date.now() - t0} ms)`)
  const t1 = Date.now()
  const sessionId = await login(base, accountId, env.BRIDGE_PASSWORD)
  console.log(`login: ok (${Date.now() - t1} ms)`)
  const t2 = Date.now()
  const raw = await readGlucose(base, sessionId, 1440, 288)
  console.log(`read 24 h: ${raw.length} readings (${Date.now() - t2} ms)`)
  if (raw.length === 0) { console.log('no readings in the last 24 h: is the sensor active and Share on?'); process.exit(0) }

  const now = Date.now()
  const ages = (f) => raw.map((r) => parseShareDate(r[f])).filter((x) => x !== null).map((ms) => (now - ms) / 60000)
  const r0 = raw[0]
  console.log('fields on a reading:', Object.keys(r0).sort().join(', '))
  console.log('Trend is a', typeof r0.Trend, '->', JSON.stringify(r0.Trend), '| Value is a', typeof r0.Value)
  for (const f of ['WT', 'ST', 'DT']) {
    const a = ages(f)
    if (!a.length) { console.log(f, ': no parsable dates'); continue }
    console.log(`${f}: newest ${Math.min(...a).toFixed(1)} min old, oldest ${(Math.max(...a) / 60).toFixed(1)} h old, parsed ${a.length}/${raw.length}`)
  }
  console.log('raw date strings of the newest reading (WT / ST / DT):', r0.WT, '/', r0.ST, '/', r0.DT)
  const wt = ages('WT').sort((a, b) => a - b)
  const gaps = wt.slice(1).map((v, i) => v - wt[i])
  console.log(`spacing between readings: median ${(gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)] ?? 0).toFixed(1)} min`)
  console.log('verdict: the field whose newest age is smallest and non-negative is the true UTC instant.')
} catch (e) {
  if (e instanceof DexcomError) console.log(`FAILED kind=${e.kind} code=${e.code} status=${e.status}  (no retry made)`)
  else console.log('FAILED with a non-Dexcom error:', e instanceof Error ? e.name : typeof e)
  process.exit(1)
}
