// Runs the REAL Data API store (lib/bridge-store.ts) against the LOCAL backend with a FAKE Dexcom.
// The unit tests prove the bridge's rules against an in-memory double; this proves the SQL does what the double assumes
// (one caller wins a claim, a lock holds, a changed credential unlocks, inserts are idempotent).
// No Dexcom contact: the Dexcom functions are stubs. Refuses to run against anything but a loopback backend.
// usage: node scripts/store-check.mjs        (reads amplify.local.json and .env.local; prints no secrets)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createClient } from '@aws-amplifygen3/backend-client-js'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import { dataApiStore } from '../lib/bridge-store.ts'
import { syncOnce, MIN_INTERVAL_MS } from '../lib/bridge-core.ts'
import { DexcomError } from '../lib/dexcom.ts'

const endpoint = JSON.parse(readFileSync('amplify.local.json', 'utf8')).local?.endpoint
const key = /^AMPLIFY_BACKEND_PUBLISHABLE_KEY=(.+)$/m.exec(readFileSync('.env.local', 'utf8'))?.[1]?.trim()
if (!endpoint || !key) { console.error('local endpoint or publishable key not found'); process.exit(2) }
if (!/^https?:\/\/(localhost|127\.0\.0\.1)/.test(endpoint)) { console.error('Refusing to run against a non-local backend'); process.exit(2) }

const db = createClient(endpoint, key, { awsCredentialsProvider: fromNodeProviderChain() })
const store = dataApiStore(db)
const MIN = 60_000
const T0 = Math.floor(Date.now() / MIN) * MIN
const CFG = { user: 'fake-user', password: 'fake-password', server: 'EU' }
const results = []
const rec = (id, name, pass, evidence) => { results.push({ id, name, pass, evidence }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${id.padEnd(4)} ${name.padEnd(74)} ${evidence}`) }

const raw = (nowMs, minutesAgo) => ({ WT: `/Date(${nowMs - minutesAgo * MIN})/`, Value: 110, Trend: 'Flat' })
const authErr = () => new DexcomError('auth', 'AccountPasswordInvalid', 'rejected', 500)

function rig() {
  const clk = { t: T0, now() { return this.t } }
  const calls = { authenticate: 0, login: 0, read: 0 }
  const q = { authErr: null, readErrs: [], readings: null, loginFault: false }
  const dex = {
    async authenticate() { calls.authenticate++; if (q.authErr) throw q.authErr; return 'fake-account' },
    async login() { calls.login++; if (q.authErr) throw q.authErr; if (q.loginFault) throw new Error('process fault'); return `fake-session-${calls.login}` },
    async readGlucose() {
      calls.read++
      const e = q.readErrs.shift(); if (e) throw e
      return q.readings ? q.readings(clk.t) : [raw(clk.t, 1), raw(clk.t, 6)]
    },
  }
  const run = (trigger = 'read', fingerprint = 'fpA') => syncOnce({ cfg: CFG, trigger, store, dex, now: () => clk.t, fingerprint })
  return { clk, calls, q, run }
}

async function resetState() {
  const { error } = await db.from('bridge_state').update({
    session_id: null, account_id: null, cred_fp: null, next_allowed_at: '1970-01-01T00:00:00.000Z', locked_until: null,
    consecutive_failures: 0, last_attempt_at: null, last_success_at: null, last_trigger: null, last_error_code: null, last_inserted: null,
  }).eq('id', 1)
  if (error) throw new Error(`reset state: ${error.code}`)
}
async function state() {
  const { data, error } = await db.from('bridge_state').select('*').eq('id', 1)
  if (error) throw new Error(`read state: ${error.code}`)
  return data[0]
}
async function count(table, filter) {
  let q = db.from(table).select('id', { count: 'exact', head: true })
  if (filter) q = filter(q)
  const { count: n, error } = await q
  if (error) throw new Error(`count ${table}: ${error.code}`)
  return n ?? 0
}
const wipe = async () => {
  await db.from('entries').delete().eq('device', 'share2')
  await db.from('bridge_log').delete().gte('id', 0)
  await resetState()
}

try {
  await wipe()

  // S1: 25 simultaneous syncs against the real table. Exactly one may win the claim.
  {
    const r = rig()
    const outs = await Promise.all(Array.from({ length: 25 }, () => r.run('read')))
    const ok = outs.filter((o) => o.status === 'ok').length
    const skipped = outs.filter((o) => o.status === 'skipped').length
    const s = await state()
    rec('S1', '25 simultaneous syncs: exactly one wins the claim (real UPDATE ... WHERE)', ok === 1 && skipped === 24 && r.calls.read === 1 && r.calls.authenticate === 1,
      `ok=${ok} skipped=${skipped} dexcom: auth=${r.calls.authenticate} login=${r.calls.login} read=${r.calls.read}`)
    rec('S1b', 'Winner stored session, account, fingerprint, success time; failures 0', s.session_id === 'fake-session-1' && s.account_id === 'fake-account' && s.cred_fp === 'fpA' && s.consecutive_failures === 0 && Date.parse(s.last_success_at) === T0,
      `session=${s.session_id ? 'set' : 'null'} account=${s.account_id ? 'set' : 'null'} fp=${s.cred_fp} last_success=${s.last_success_at}`)
    rec('S1c', 'Two readings stored once; one bridge_log row for the one claimed attempt', (await count('entries', (q) => q.eq('device', 'share2'))) === 2 && (await count('bridge_log')) === 1,
      `entries(share2)=${await count('entries', (q) => q.eq('device', 'share2'))} bridge_log=${await count('bridge_log')}`)

    // S2: inside the interval nothing reaches Dexcom.
    r.clk.t += MIN_INTERVAL_MS - 1
    const o = await r.run('dashboard')
    rec('S2', 'A sync inside the interval is skipped; Dexcom is not contacted', o.status === 'skipped' && r.calls.read === 1, `status=${o.status} read=${r.calls.read}`)

    // S3: next interval reuses the session, asks only for the gap, and re-sent readings are not duplicated.
    // Stored by run 1: T0-1min and T0-6min. This response repeats both (t-4 and t-9, with t = T0+3min) plus one new reading.
    r.clk.t = T0 + 3 * MIN
    r.q.readings = (t) => [raw(t, 0), raw(t, 4), raw(t, 9)]
    const before = await count('entries', (q) => q.eq('device', 'share2'))
    const o3 = await r.run('timer')
    const after = await count('entries', (q) => q.eq('device', 'share2'))
    rec('S3', 'Next interval: session reused; 2 re-sent readings add no rows, 1 new reading adds one', o3.status === 'ok' && r.calls.authenticate === 1 && r.calls.login === 1 && o3.fetched === 3 && o3.inserted === 1 && after - before === 1,
      `fetched=${o3.fetched} inserted=${o3.inserted} entries ${before}->${after} sign-ins=${r.calls.authenticate}`)
  }

  // S4: a wrong password locks the bridge for real, and nothing calls Dexcom while it is locked.
  {
    await wipe()
    const r = rig(); r.q.authErr = authErr()
    const first = await r.run('read')
    let s = await state()
    rec('S4', 'Wrong password: error recorded, locked for 30 min, session cleared', first.status === 'error' && s.consecutive_failures === 1 && Date.parse(s.locked_until) === T0 + 30 * MIN && s.last_error_code === 'AccountPasswordInvalid' && s.session_id === null,
      `status=${first.status} failures=${s.consecutive_failures} locked_for=${(Date.parse(s.locked_until) - T0) / MIN} min code=${s.last_error_code}`)
    r.clk.t = T0 + 3 * MIN
    const outs = await Promise.all(Array.from({ length: 25 }, (_, i) => r.run(['read', 'timer', 'dashboard', 'manual', 'read'][i % 5])))
    rec('S5', '25 simultaneous syncs while locked: all skipped, zero Dexcom calls', outs.every((o) => o.status === 'skipped') && r.calls.authenticate === 1,
      `statuses=${[...new Set(outs.map((o) => o.status))].join(',')} authenticate calls=${r.calls.authenticate}`)
    r.clk.t = T0 + 31 * MIN
    const second = await r.run('read')
    s = await state()
    rec('S6', 'After the lock: exactly one more attempt, and the next lock is longer (60 min)', second.status === 'error' && r.calls.authenticate === 2 && Date.parse(s.locked_until) === T0 + 31 * MIN + 60 * MIN && s.consecutive_failures === 2,
      `status=${second.status} authenticate calls=${r.calls.authenticate} failures=${s.consecutive_failures}`)

    // S7: the operator fixes the password: a new fingerprint unlocks it once.
    r.q.authErr = null
    r.clk.t = T0 + 33 * MIN
    const same = await r.run('read', 'fpA')
    const fixed = await r.run('manual', 'fpB')
    s = await state()
    rec('S7', 'Same credentials stay locked; a changed credential fingerprint unlocks and syncs', same.status === 'skipped' && fixed.status === 'ok' && s.consecutive_failures === 0 && s.locked_until === null && s.cred_fp === 'fpB',
      `same=${same.status} changed=${fixed.status} failures=${s.consecutive_failures} fp=${s.cred_fp}`)
  }

  // S8: an expired Dexcom session is replaced inside the same run and is not counted as a failure.
  {
    await wipe()
    const r = rig()
    await r.run('read')
    r.clk.t = T0 + 3 * MIN
    r.q.readErrs = [new DexcomError('session', 'SessionNotValid', 'x', 500)]
    const o = await r.run('read')
    const s = await state()
    rec('S8', 'Expired session: one re-login in the same run, failures stay 0', o.status === 'ok' && r.calls.login === 2 && s.consecutive_failures === 0, `status=${o.status} logins=${r.calls.login}`)
  }

  // S9: a Dexcom outage backs off without a lock.
  {
    await wipe()
    const r = rig(); r.q.readErrs = [new DexcomError('transient', 'HTTP503', 'x', 503)]
    const o = await r.run('read')
    const s = await state()
    rec('S9', 'Dexcom outage: backoff of 150 s, no lock, failure counted', o.status === 'error' && s.locked_until === null && s.consecutive_failures === 1 && Date.parse(s.next_allowed_at) === T0 + 150_000,
      `status=${o.status} next_in=${(Date.parse(s.next_allowed_at) - T0) / 1000}s locked=${s.locked_until}`)
  }

  // S10: overlapping inserts from two writers never error and never duplicate.
  {
    await wipe()
    const rows = Array.from({ length: 30 }, (_, i) => ({ date_ms: T0 - i * 300_000, ts: new Date(T0 - i * 300_000).toISOString(), type: 'sgv', sgv: 100 + i, direction: 'Flat', device: 'share2', noise: null }))
    const [a, b] = await Promise.all([store.insertEntries(rows.slice(0, 20)), store.insertEntries(rows.slice(10, 30))])
    const n = await count('entries', (q) => q.eq('device', 'share2'))
    rec('S10', 'Two writers inserting overlapping readings: 30 distinct rows, no error', n === 30 && a + b === 30, `inserted a=${a} b=${b} rows=${n}`)
  }

  // S11 (review F-01/F-03): the lock must hold on its own. Open the interval (next_allowed_at in the past) but keep
  // locked_until in the future; only the .or(...) part of the real claim() stands between this and a Dexcom call.
  {
    await wipe()
    const r = rig()
    const set = await db.from('bridge_state').update({ next_allowed_at: new Date(T0 - 60_000).toISOString(), locked_until: new Date(T0 + 60 * MIN).toISOString(), cred_fp: 'fpA' }).eq('id', 1).select('id')
    const outs = await Promise.all(Array.from({ length: 25 }, () => r.run('read', 'fpA')))
    rec('S11', 'Lock alone holds (interval open, lock in the future): 25 callers skipped, zero Dexcom calls',
      !set.error && outs.every((o) => o.status === 'skipped') && r.calls.authenticate + r.calls.login + r.calls.read === 0,
      `statuses=${[...new Set(outs.map((o) => o.status))].join(',')} dexcom calls=${r.calls.authenticate + r.calls.login + r.calls.read}`)
    // And the reverse: lock expired, interval open -> exactly one caller proceeds.
    await db.from('bridge_state').update({ locked_until: new Date(T0 - 1000).toISOString() }).eq('id', 1)
    const outs2 = await Promise.all(Array.from({ length: 25 }, () => r.run('read', 'fpA')))
    rec('S11b', 'Lock expired, interval open: exactly one of 25 callers proceeds', outs2.filter((o) => o.status === 'ok').length === 1 && r.calls.read === 1,
      `ok=${outs2.filter((o) => o.status === 'ok').length} skipped=${outs2.filter((o) => o.status === 'skipped').length} read=${r.calls.read}`)
  }

  // S12: the sign-in guard only ever pushes the allowed time out.
  {
    await wipe()
    const far = new Date(T0 + 90 * MIN).toISOString()
    const near = new Date(T0 + 30 * MIN).toISOString()
    await db.from('bridge_state').update({ next_allowed_at: far }).eq('id', 1)
    await store.markSignIn(near)
    const a = await state()
    await store.markSignIn(new Date(T0 + 120 * MIN).toISOString())
    const b = await state()
    rec('S12', 'markSignIn never pulls the allowed time in, and does push it out', Date.parse(a.next_allowed_at) === T0 + 90 * MIN && Date.parse(b.next_allowed_at) === T0 + 120 * MIN,
      `after near=+${(Date.parse(a.next_allowed_at) - T0) / MIN} min, after far=+${(Date.parse(b.next_allowed_at) - T0) / MIN} min`)
  }

  // S13: a fault between a real sign-in and the bookkeeping leaves a 30 minute guard in the real table.
  {
    await wipe()
    const r = rig(); r.q.loginFault = true
    const out = await r.run('read')
    const s13 = await state()
    const again = await Promise.all(Array.from({ length: 10 }, () => (r.clk.t += 1000, r.run('timer'))))
    rec('S13', 'Fault after sign-in: guard of 30 min is in the table; 10 later callers skipped, no second sign-in',
      out.errorCode === 'InternalError' && Date.parse(s13.next_allowed_at) - T0 >= 30 * MIN - 1000 && again.every((o) => o.status === 'skipped') && r.calls.authenticate === 1,
      `guard=+${((Date.parse(s13.next_allowed_at) - T0) / MIN).toFixed(1)} min, later=${[...new Set(again.map((o) => o.status))].join(',')}, sign-ins=${r.calls.authenticate}`)
  }
} finally {
  await wipe().catch(() => {})
}

mkdirSync('test-results', { recursive: true })
writeFileSync('test-results/store-check.json', JSON.stringify({ at: new Date().toISOString(), endpoint: 'local', results }, null, 2))
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed -> test-results/store-check.json`)
process.exit(failed.length ? 1 : 0)
