// Runs the REAL claim / unlock / guard SQL (lib/bridge-store.ts) against the CLOUD database to settle review finding F-01:
// does the Data API on the managed backend apply the conditional UPDATE atomically?
// There is no Dexcom here at all: only bookkeeping calls on bridge_state. It writes no glucose rows and no bridge_log rows.
// SAFETY: refuses to run unless bridge_state shows no sync history and entries is empty, and it resets the row at the end.
// usage: node scripts/cloud-claim-check.mjs        (finds the deployed app through the AWS CLI; prints no secrets)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createClient } from '@aws-amplifygen3/backend-client-js'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import { dataApiStore } from '../lib/bridge-store.ts'
import { liveCloud } from './lib/live.mjs'

const cloud = liveCloud()
const db = createClient(cloud.backendUrl, cloud.publishableKey, { awsCredentialsProvider: fromNodeProviderChain() })
const store = dataApiStore(db)
const MIN = 60_000
const results = []
const rec = (id, name, pass, evidence) => { results.push({ id, name, pass, evidence }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${id.padEnd(4)} ${name.padEnd(76)} ${evidence}`) }
const iso = (ms) => new Date(ms).toISOString()
const state = async () => { const { data, error } = await db.from('bridge_state').select('*').eq('id', 1); if (error) throw new Error(`read state: ${error.code}`); return data[0] }

// ---- Safety gate ----------------------------------------------------------------------------------------------------
const s0 = await state()
const ent = await db.from('entries').select('id', { count: 'exact', head: true })
const logs = await db.from('bridge_log').select('id', { count: 'exact', head: true })
const dirty = s0.last_success_at || s0.last_attempt_at || s0.session_id || s0.account_id || s0.consecutive_failures || s0.locked_until || (ent.count ?? 1) > 0 || (logs.count ?? 1) > 0
if (dirty) { console.error('Refusing to run: the cloud bridge has sync history or real data. This check is only for a pristine bridge.'); process.exit(3) }

const reset = () => db.from('bridge_state').update({
  session_id: null, account_id: null, cred_fp: null, next_allowed_at: '1970-01-01T00:00:00.000Z', locked_until: null,
  consecutive_failures: 0, last_attempt_at: null, last_success_at: null, last_trigger: null, last_error_code: null, last_inserted: null,
}).eq('id', 1)

const T = Date.now()
try {
  // C1: 25 simultaneous claims on an open interval: exactly one wins.
  {
    await reset()
    const outs = await Promise.all(Array.from({ length: 25 }, (_, i) => store.claim(['read', 'timer', 'dashboard', 'manual', 'read'][i % 5], 'fpC', iso(T + 150_000), iso(T))))
    const wins = outs.filter(Boolean).length
    rec('C1', '25 simultaneous claims on the cloud database: exactly one wins', wins === 1, `winners=${wins} of 25`)
    const s = await state()
    rec('C1b', 'The winner wrote the interval, fingerprint and trigger; the 24 losers wrote nothing', Date.parse(s.next_allowed_at) === T + 150_000 && s.cred_fp === 'fpC' && Boolean(s.last_trigger), `next=+${(Date.parse(s.next_allowed_at) - T) / 1000}s fp=${s.cred_fp}`)
  }
  // C2: inside the interval nobody wins.
  {
    const outs = await Promise.all(Array.from({ length: 10 }, () => store.claim('read', 'fpC', iso(T + 300_000), iso(T + 1000))))
    rec('C2', 'Inside the interval: 10 simultaneous claims, none wins', outs.every((o) => o === null), `winners=${outs.filter(Boolean).length}`)
  }
  // C3 (F-01/F-03): the lock alone holds. Interval open, lock in the future.
  {
    await reset()
    await db.from('bridge_state').update({ next_allowed_at: iso(T - 60_000), locked_until: iso(T + 60 * MIN), cred_fp: 'fpC' }).eq('id', 1)
    const outs = await Promise.all(Array.from({ length: 25 }, () => store.claim('read', 'fpC', iso(T + 150_000), iso(T))))
    rec('C3', 'Lock alone holds on the cloud database (interval open, lock in future): 0 of 25 win', outs.every((o) => o === null), `winners=${outs.filter(Boolean).length}`)
    // Credential change: exactly one of 25 unlocks.
    const un = await Promise.all(Array.from({ length: 25 }, () => store.unlockIfCredentialsChanged('fpNEW', iso(T))))
    rec('C3b', 'Changed fingerprint unlocks: exactly one of 25 simultaneous unlocks succeeds', un.filter(Boolean).length === 1, `unlocked=${un.filter(Boolean).length}`)
    const again = await store.unlockIfCredentialsChanged('fpNEW', iso(T))
    rec('C3c', 'A second unlock attempt finds nothing to unlock', again === false, `second=${again}`)
  }
  // C4: lock expired + interval open: exactly one wins.
  {
    await reset()
    await db.from('bridge_state').update({ next_allowed_at: iso(T - 60_000), locked_until: iso(T - 1000), cred_fp: 'fpC' }).eq('id', 1)
    const outs = await Promise.all(Array.from({ length: 25 }, () => store.claim('timer', 'fpC', iso(T + 150_000), iso(T))))
    rec('C4', 'Lock expired, interval open: exactly one of 25 wins', outs.filter(Boolean).length === 1, `winners=${outs.filter(Boolean).length}`)
  }
  // C5: the sign-in guard only pushes out; saveSession returns to the normal cadence; recordFailure locks.
  {
    await reset()
    await db.from('bridge_state').update({ next_allowed_at: iso(T + 90 * MIN) }).eq('id', 1)
    await store.markSignIn(iso(T + 30 * MIN))
    const a = await state()
    await store.markSignIn(iso(T + 120 * MIN))
    const b = await state()
    rec('C5', 'markSignIn never pulls the allowed time in, and pushes it out', Date.parse(a.next_allowed_at) === T + 90 * MIN && Date.parse(b.next_allowed_at) === T + 120 * MIN, `+${(Date.parse(a.next_allowed_at) - T) / MIN} then +${(Date.parse(b.next_allowed_at) - T) / MIN} min`)
    await store.saveSession('cloud-check-session', 'cloud-check-account', iso(T + 150_000))
    const c = await state()
    rec('C5b', 'saveSession stores session and account and restores the normal interval', c.session_id === 'cloud-check-session' && c.account_id === 'cloud-check-account' && Date.parse(c.next_allowed_at) === T + 150_000, `next=+${(Date.parse(c.next_allowed_at) - T) / 1000}s`)
    await store.recordFailure({ code: 'AccountPasswordInvalid', kind: 'auth' }, 1, iso(T + 30 * MIN), iso(T + 30 * MIN), true)
    const d = await state()
    rec('C5c', 'recordFailure stores the lock and clears the session', Date.parse(d.locked_until) === T + 30 * MIN && d.consecutive_failures === 1 && d.session_id === null && d.last_error_code === 'AccountPasswordInvalid', `locked=+${(Date.parse(d.locked_until) - T) / MIN} min failures=${d.consecutive_failures} session=${d.session_id}`)
  }
} finally {
  const r = await reset()
  const s = await state()
  rec('Z', 'Bridge row reset to its pristine state afterwards', !r.error && !s.session_id && !s.account_id && !s.locked_until && s.consecutive_failures === 0 && !s.last_attempt_at && !s.last_success_at && !s.last_trigger && !s.cred_fp, 'reset')
}

mkdirSync('test-results', { recursive: true })
writeFileSync('test-results/cloud-claim-check.json', JSON.stringify({ at: new Date().toISOString(), results }, null, 2))
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed -> test-results/cloud-claim-check.json`)
process.exit(failed.length ? 1 : 0)
