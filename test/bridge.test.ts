import { test } from 'node:test'
import assert from 'node:assert/strict'
import { syncOnce, backfillWindow, nextAfterFailure, isOutage, fingerprint, MIN_INTERVAL_MS, type Dexcom, type Store, type Trigger } from '../lib/bridge-core.ts'
import { DexcomError, type RawReading, type ShareEntry } from '../lib/dexcom.ts'

const T0 = Date.parse('2026-11-10T16:00:00Z')
const MIN = 60_000
const CFG = { user: 'user', password: 'pw', server: 'EU' }
const raw = (nowMs: number, minutesAgo: number, value = 110): RawReading => ({ WT: `/Date(${nowMs - minutesAgo * MIN})/`, Value: value, Trend: 'Flat' })
const authErr = () => new DexcomError('auth', 'AccountPasswordInvalid', 'rejected', 500)

function rig() {
  let t = T0
  const clk = { now: () => t, advance: (ms: number) => { t += ms } }

  // In-memory stand-in for the two tables. claim() is one synchronous check-and-set, like the real single UPDATE.
  const s = { session_id: null as string | null, account_id: null as string | null, cred_fp: null as string | null, next_allowed_at: 0, locked_until: null as number | null, consecutive_failures: 0, last_success_at: null as string | null, last_error_code: null as string | null }
  const rows = new Map<number, ShareEntry>()
  const logs: Array<{ trigger: Trigger; outcome: string }> = []
  const counts = { failures: 0, successes: 0, guards: 0, recordCalls: 0 }
  const faults = { markSignIn: false, recordFailureTimes: 0 }
  let failInsert = false
  const store: Store = {
    async claim(_trigger, fp, nextAllowedAt, nowIso) {
      const now = Date.parse(nowIso)
      if (s.next_allowed_at > now) return null
      if (s.locked_until !== null && s.locked_until > now) return null
      s.next_allowed_at = Date.parse(nextAllowedAt)
      s.cred_fp = fp
      return { session_id: s.session_id, account_id: s.account_id, consecutive_failures: s.consecutive_failures, last_success_at: s.last_success_at }
    },
    async unlockIfCredentialsChanged(fp, nowIso) {
      const now = Date.parse(nowIso)
      if (s.locked_until !== null && s.locked_until > now && s.cred_fp !== null && s.cred_fp !== fp) {
        s.locked_until = null; s.next_allowed_at = now; s.consecutive_failures = 0
        return true
      }
      return false
    },
    async markSignIn(untilIso) {
      if (faults.markSignIn) throw new Error('database down')
      s.next_allowed_at = Math.max(s.next_allowed_at, Date.parse(untilIso)); counts.guards++
    },
    async saveSession(sid, aid, nextAllowedAt) { s.session_id = sid; s.account_id = aid; s.next_allowed_at = Date.parse(nextAllowedAt) },
    async clearSession() { s.session_id = null },
    async insertEntries(rs) {
      if (failInsert) throw new Error('database down')
      let n = 0
      for (const r of rs) if (!rows.has(r.date_ms)) { rows.set(r.date_ms, r); n++ }
      return n
    },
    async recordSuccess(nowIso, _inserted) { s.last_success_at = nowIso; s.consecutive_failures = 0; s.last_error_code = null; s.locked_until = null; counts.successes++ },
    async recordFailure(err, failures, lockedUntil, nextAllowedAt, clearSession) {
      counts.recordCalls++
      if (faults.recordFailureTimes > 0) { faults.recordFailureTimes--; throw new Error('database down') }
      s.consecutive_failures = failures; s.last_error_code = err.code
      s.locked_until = lockedUntil ? Date.parse(lockedUntil) : null
      s.next_allowed_at = Date.parse(nextAllowedAt)
      if (clearSession) s.session_id = null
      counts.failures++
    },
    async log(row) { logs.push({ trigger: row.trigger, outcome: row.outcome }) },
  }

  const dc = { authenticate: 0, login: 0, read: 0, windows: [] as Array<[number, number]>, guardAtSignIn: [] as number[] }
  const q = { authErr: null as DexcomError | null, loginErr: null as Error | null, readErrs: [] as DexcomError[] }
  const dex: Dexcom = {
    // The guard must already be in the table when a sign-in starts: record how far out next_allowed_at is at that moment.
    async authenticate() { dc.authenticate++; dc.guardAtSignIn.push(s.next_allowed_at - t); if (q.authErr) throw q.authErr; return 'account-1' },
    async login() { dc.login++; if (q.authErr) throw q.authErr; if (q.loginErr) throw q.loginErr; return `session-${dc.login}` },
    async readGlucose(_b, _s, minutes, maxCount) {
      dc.read++; dc.windows.push([minutes, maxCount])
      const e = q.readErrs.shift()
      if (e) throw e
      return [raw(t, 1), raw(t, 6)]
    },
  }

  const run = (trigger: Trigger = 'read', fp = 'fpA', cfg: typeof CFG | null = CFG) => syncOnce({ cfg, trigger, store, dex, now: clk.now, fingerprint: fp })
  return { clk, s, rows, logs, counts, dc, q, run, faults, failInserts: (v: boolean) => { failInsert = v } }
}

test('first run backfills 24 h, signs in once, stores the session, inserts, records success', async () => {
  const r = rig()
  const out = await r.run()
  assert.deepEqual([out.status, out.fetched, out.inserted], ['ok', 2, 2])
  assert.deepEqual(r.dc.windows[0], [1440, 288])
  assert.deepEqual([r.dc.authenticate, r.dc.login], [1, 1])
  assert.equal(r.s.session_id, 'session-1')
  assert.equal(r.s.account_id, 'account-1')
  assert.equal(r.s.last_success_at, new Date(T0).toISOString())
  assert.equal(r.rows.size, 2)
})

test('a run inside the interval is skipped and never reaches Dexcom', async () => {
  const r = rig()
  await r.run()
  r.clk.advance(MIN_INTERVAL_MS - 1)
  assert.equal((await r.run()).status, 'skipped')
  assert.equal(r.dc.read, 1)
})

test('after the interval the stored session is reused and only the gap is requested', async () => {
  const r = rig()
  await r.run()
  r.clk.advance(3 * MIN)
  assert.equal((await r.run()).status, 'ok')
  assert.deepEqual([r.dc.authenticate, r.dc.login], [1, 1], 'no second sign-in')
  assert.deepEqual(r.dc.windows[1], [18, 6])
})

test('five simultaneous syncs make exactly one Dexcom call', async () => {
  const r = rig()
  const outs = await Promise.all([1, 2, 3, 4, 5].map(() => r.run('read')))
  assert.deepEqual(outs.map((o) => o.status).sort(), ['ok', 'skipped', 'skipped', 'skipped', 'skipped'])
  assert.equal(r.dc.read, 1)
  assert.equal(r.dc.authenticate, 1)
})

test('a wrong password locks the bridge and nothing retries it before the lock ends', async () => {
  const r = rig()
  r.q.authErr = authErr()
  const first = await r.run()
  assert.equal(first.status, 'error')
  assert.equal(first.errorCode, 'AccountPasswordInvalid')
  assert.equal(r.s.locked_until! - T0, 30 * MIN)

  r.clk.advance(3 * MIN)                       // past the normal interval, still locked
  assert.equal((await r.run('timer')).status, 'skipped')
  assert.equal((await r.run('dashboard')).status, 'skipped')
  assert.equal(r.dc.authenticate, 1, 'no automatic retry while locked')

  r.clk.advance(28 * MIN)                      // lock over: exactly one more attempt, and a longer lock after it fails
  assert.equal((await r.run()).status, 'error')
  assert.equal(r.dc.authenticate, 2)
  assert.equal(r.s.locked_until! - r.clk.now(), 60 * MIN)
})

test('lock times escalate and cap; Dexcom lockout waits at least two hours; transient errors never lock', () => {
  const auth = authErr()
  const mins = [0, 1, 2, 3, 4, 5, 9].map((n) => (nextAfterFailure(auth, n, T0).untilMs - T0) / MIN)
  assert.deepEqual(mins, [30, 60, 120, 240, 360, 360, 360])
  const lockout = nextAfterFailure(new DexcomError('lockout', 'SSO_AuthenticateMaxAttemptsExceeded', 'x'), 0, T0)
  assert.ok(lockout.locked && lockout.untilMs - T0 >= 120 * MIN)
  const transient = new DexcomError('transient', 'HTTP503', 'x', 503)
  const secs = [0, 1, 2, 3, 8].map((n) => { const x = nextAfterFailure(transient, n, T0); assert.equal(x.locked, false); return (x.untilMs - T0) / 1000 })
  assert.deepEqual(secs, [150, 150, 300, 600, 600])
  assert.ok(secs.every((v) => v * 1000 >= MIN_INTERVAL_MS), 'a failure never shortens the interval')
})

test('changed credentials unlock the bridge once; the same credentials stay locked', async () => {
  const r = rig()
  r.q.authErr = authErr()
  await r.run('read', 'fpA')
  r.clk.advance(MIN)
  assert.equal((await r.run('read', 'fpA')).status, 'skipped', 'same credentials: still locked')
  assert.equal(r.dc.authenticate, 1)

  r.q.authErr = null                           // the operator fixed the password and redeployed
  const out = await r.run('manual', 'fpB')
  assert.equal(out.status, 'ok')
  assert.equal(r.dc.authenticate, 2)
  assert.equal(r.s.consecutive_failures, 0)
  assert.equal(r.s.locked_until, null)
})

test('an expired Dexcom session is replaced once, in the same run, and is not counted as a failure', async () => {
  const r = rig()
  await r.run()
  r.clk.advance(3 * MIN)
  r.q.readErrs = [new DexcomError('session', 'SessionNotValid', 'x', 500)]
  const out = await r.run()
  assert.equal(out.status, 'ok')
  assert.equal(r.dc.login, 2)
  assert.equal(r.s.consecutive_failures, 0)
})

test('two session errors in a row end the run as a failure instead of looping', async () => {
  const r = rig()
  await r.run()
  r.clk.advance(3 * MIN)
  const before = r.dc.read
  r.q.readErrs = [new DexcomError('session', 'SessionNotValid', 'x', 500), new DexcomError('session', 'SessionNotValid', 'x', 500)]
  const out = await r.run()
  assert.equal(out.status, 'error')
  assert.equal(r.dc.read - before, 2)
  assert.equal(r.s.locked_until, null, 'a session problem is not a credential problem')
})

test('Dexcom or network trouble backs off without locking, then recovers on the next interval', async () => {
  const r = rig()
  r.q.readErrs = [new DexcomError('transient', 'HTTP503', 'x', 503)]
  const bad = await r.run()
  assert.equal(bad.status, 'error')
  assert.equal(r.s.locked_until, null)
  assert.equal(r.s.consecutive_failures, 1)
  r.clk.advance(60_000)
  assert.equal((await r.run()).status, 'skipped', 'not sooner than the normal interval')
  r.clk.advance(MIN_INTERVAL_MS)
  assert.equal((await r.run()).status, 'ok')
  assert.equal(r.s.consecutive_failures, 0)
})

test('a database fault is not blamed on the credentials', async () => {
  const r = rig()
  r.failInserts(true)
  const out = await r.run()
  assert.deepEqual([out.status, out.errorCode], ['error', 'InternalError'])
  assert.equal(r.counts.failures, 0)
  assert.equal(r.s.locked_until, null)
  assert.equal(r.s.consecutive_failures, 0)
  r.failInserts(false)
  r.clk.advance(MIN_INTERVAL_MS)
  assert.equal((await r.run()).status, 'ok')
  assert.equal(r.dc.login, 1, 'the session saved before the fault is reused')
})

test('without credentials nothing is touched', async () => {
  const r = rig()
  const out = await r.run('read', 'fpA', null)
  assert.equal(out.status, 'not-configured')
  assert.equal(r.s.next_allowed_at, 0)
  assert.equal(r.dc.read + r.dc.authenticate, 0)
})

test('backfillWindow asks for everything the first time, then only the gap plus a margin', () => {
  assert.deepEqual(backfillWindow(null, T0), { minutes: 1440, maxCount: 288 })
  assert.deepEqual(backfillWindow(new Date(T0 - 20 * MIN).toISOString(), T0), { minutes: 35, maxCount: 9 })
  assert.deepEqual(backfillWindow(new Date(T0 - 3 * 24 * 60 * MIN).toISOString(), T0), { minutes: 1440, maxCount: 288 })
  assert.equal(backfillWindow(new Date(T0).toISOString(), T0).minutes, 15)
})

test('every claimed attempt is logged with its trigger and outcome', async () => {
  const r = rig()
  await r.run('timer')
  r.q.authErr = authErr()
  r.clk.advance(MIN_INTERVAL_MS)
  r.s.session_id = null
  await r.run('dashboard')
  assert.deepEqual(r.logs, [{ trigger: 'timer', outcome: 'ok' }, { trigger: 'dashboard', outcome: 'auth' }])
})


// ---- Added after the independent review ---------------------------------------------------------------------------

test('a sign-in refused in a way we do not recognise locks the bridge like a bad password', async () => {
  for (const [status, code] of [[401, 'HTTP401'], [403, 'HTTP403'], [404, 'HTTP404'], [429, 'HTTP429'], [500, 'SSO_InternalError']] as const) {
    const r = rig()
    r.q.authErr = new DexcomError('transient', code, 'x', status)
    const out = await r.run()
    assert.equal(out.status, 'error', code)
    assert.equal(r.s.locked_until! - T0, 30 * MIN, `${code}: locked for 30 min`)
    r.clk.advance(3 * MIN)
    assert.equal((await r.run('timer')).status, 'skipped', `${code}: nothing retries while locked`)
    assert.equal(r.dc.authenticate, 1, `${code}: one sign-in only`)
  }
})

test('an obvious outage during sign-in is retried on the normal cadence, without a lock', async () => {
  const errs = [
    new DexcomError('transient', 'NetworkError', 'x'),
    new DexcomError('transient', 'HTTP502', 'x', 502),
    new DexcomError('transient', 'HTTP503', 'x', 503),
    new DexcomError('transient', 'HTTP504', 'x', 504),
    new DexcomError('transient', 'HTTP408', 'x', 408),
  ]
  for (const err of errs) {
    const r = rig()
    r.q.authErr = err
    const out = await r.run()
    assert.equal(out.status, 'error', err.code)
    assert.equal(r.s.locked_until, null, `${err.code}: no lock`)
    assert.equal(r.s.next_allowed_at - T0, 150_000, `${err.code}: back off 150 s`)
  }
})

test('an unrecognised refusal while reading with a valid session backs off but does not lock or drop the session', async () => {
  const r = rig()
  await r.run()
  r.clk.advance(3 * MIN)
  r.q.readErrs = [new DexcomError('transient', 'HTTP401', 'x', 401)]
  const out = await r.run()
  assert.equal(out.status, 'error')
  assert.equal(r.s.locked_until, null)
  assert.equal(r.s.session_id, 'session-1')
})

test('the sign-in guard is stored before Dexcom is contacted; a fault after the sign-in cannot cause a quick second sign-in', async () => {
  const r = rig()
  r.q.loginErr = new Error('process fault')          // authenticate succeeds, then something that is not Dexcom breaks
  const out = await r.run()
  assert.deepEqual([out.status, out.errorCode], ['error', 'InternalError'])
  assert.ok(r.dc.guardAtSignIn[0] >= 30 * MIN, `guard already in the table when the sign-in started (was ${r.dc.guardAtSignIn[0] / MIN} min)`)
  r.clk.advance(10 * MIN)
  assert.equal((await r.run('timer')).status, 'skipped')
  assert.equal(r.dc.authenticate, 1, 'no second sign-in inside the guard')
  r.clk.advance(21 * MIN)
  r.q.loginErr = null
  assert.equal((await r.run()).status, 'ok', 'recovers after the guard')
})

test('no guard, no sign-in: if the guard cannot be stored, Dexcom is not contacted', async () => {
  const r = rig()
  r.faults.markSignIn = true
  const out = await r.run()
  assert.deepEqual([out.status, out.errorCode], ['error', 'InternalError'])
  assert.equal(r.dc.authenticate + r.dc.login + r.dc.read, 0)
})

test('the failure record is retried once; if it still fails the run does not throw and the guard keeps the bridge shut', async () => {
  const a = rig()
  a.q.authErr = authErr()
  a.faults.recordFailureTimes = 1
  const first = await a.run()
  assert.equal(first.status, 'error')
  assert.equal(a.counts.recordCalls, 2, 'a second attempt was made')
  assert.equal(a.s.locked_until! - T0, 30 * MIN, 'the retry recorded the lock')

  const b = rig()
  b.q.authErr = authErr()
  b.faults.recordFailureTimes = 2
  const out = await b.run()                          // must resolve, never reject
  assert.deepEqual([out.status, out.errorCode], ['error', 'InternalError'])
  b.clk.advance(3 * MIN)
  assert.equal((await b.run('timer')).status, 'skipped')
  assert.equal(b.dc.authenticate, 1, 'the sign-in guard held although the lock could not be written')
})

test('the stored Dexcom session is dropped once, at the third consecutive failure', async () => {
  const r = rig()
  await r.run()                                      // session-1 stored
  for (let i = 1; i <= 3; i++) {
    r.clk.advance(11 * MIN)                          // past any transient backoff
    r.q.readErrs = [new DexcomError('transient', 'HTTP503', 'x', 503)]
    await r.run()
    assert.equal(r.s.consecutive_failures, i)
    assert.equal(r.s.session_id, i < 3 ? 'session-1' : null, i < 3 ? `kept after failure ${i}` : 'dropped at failure 3')
  }
  r.clk.advance(11 * MIN)
  r.q.readErrs = [new DexcomError('transient', 'HTTP503', 'x', 503)]
  await r.run()                                      // failure 4: signs in again, new session is kept
  assert.equal(r.s.consecutive_failures, 4)
  assert.equal(r.s.session_id, 'session-2')
})

test('the credential fingerprint changes with user, password or server, and with nothing else', () => {
  const base = fingerprint(CFG)
  assert.match(base, /^[0-9a-f]{16}$/)
  assert.equal(fingerprint({ ...CFG }), base)
  for (const alt of [{ ...CFG, user: 'other' }, { ...CFG, password: 'pw2' }, { ...CFG, server: 'US' }, { ...CFG, server: null }]) assert.notEqual(fingerprint(alt), base)
  const prior = process.env.NS_API_SECRET
  process.env.NS_API_SECRET = 'a-completely-different-api-secret'
  assert.equal(fingerprint(CFG), base, 'rotating the Nightscout API secret must not unlock the bridge')
  if (prior === undefined) delete process.env.NS_API_SECRET; else process.env.NS_API_SECRET = prior
})

test('a bad BRIDGE_SERVER is reported before any database or network use', async () => {
  const r = rig()
  const out = await r.run('read', 'fpA', { ...CFG, server: 'evil.example.com' })
  assert.deepEqual([out.status, out.errorCode], ['error', 'BadServerSetting'])
  assert.equal(r.s.next_allowed_at, 0)
  assert.equal(r.dc.authenticate + r.dc.login + r.dc.read, 0)
})

test('isOutage recognises network trouble and gateway errors, and nothing else', () => {
  const t = (code: string, status: number | null) => isOutage(new DexcomError('transient', code, 'x', status))
  assert.ok(t('NetworkError', null) && t('HTTP502', 502) && t('HTTP503', 503) && t('HTTP504', 504) && t('HTTP408', 408))
  for (const [c, s] of [['HTTP401', 401], ['HTTP403', 403], ['HTTP404', 404], ['HTTP429', 429], ['SSO_InternalError', 500], ['HTTP500', 500]] as const) assert.ok(!t(c, s), c)
  assert.ok(!isOutage(new DexcomError('auth', 'NetworkError', 'x')))
})
