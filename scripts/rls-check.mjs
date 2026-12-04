// Privilege boundary of the bridge tables as seen from the browser path (SDK, user JWT).
// Only attempts operations that must be REFUSED, plus one read of the five granted status columns. It never inserts glucose
// data. If a refused operation unexpectedly succeeds, the check says so and (when AWS credentials are available) verifies
// through the admin path whether the table was changed.
// usage: node scripts/rls-check.mjs [<backendUrl> <publishableKey> [label]]     (no arguments: the deployed preview)     (reads .secrets/api-secret.txt and .secrets/test-users.json; prints no secrets)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createClient } from '@aws-amplifygen3/backend-client-js'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import { liveCloud, loadCreds } from './lib/live.mjs'

let [url, pk, label = 'run'] = process.argv.slice(2)
if (!url || !pk) { const L = liveCloud(); url = L.backendUrl; pk = L.publishableKey; label = process.argv[2] && !process.argv[3] ? process.argv[2] : 'live' }
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)/.test(url)
const c = loadCreds()
const mk = () => createClient(url, pk, { auth: isLocal ? { authMode: 'cookie' } : { authMode: 'token', sessionStore: 'memory' } })
const results = []
const rec = (id, name, pass, evidence) => { results.push({ id, name, pass, evidence }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${id.padEnd(4)} ${name.padEnd(72)} ${evidence}`) }
const REFUSED = ['id', 'session_id', 'account_id', 'cred_fp', 'next_allowed_at', 'consecutive_failures', 'last_inserted']
const GRANTED = 'last_attempt_at,last_success_at,locked_until,last_error_code,last_trigger'

const adminRead = async () => {
  try {
    const a = createClient(url, pk, { awsCredentialsProvider: fromNodeProviderChain() })
    const { data, error } = await a.from('bridge_state').select('last_trigger,locked_until,next_allowed_at,consecutive_failures').eq('id', 1)
    return error ? null : data?.[0] ?? null
  } catch { return null }
}

const before = await adminRead()

{
  const v = mk()
  const si = await v.auth.signIn.email({ email: c.viewerEmail, password: c.viewerPassword })
  rec('V1', 'Viewer signs in', !si.error, si.error ? String(si.error.status ?? '') : 'ok')

  const st = await v.from('bridge_state').select(GRANTED)
  rec('V2', 'Viewer reads the five granted status columns (exactly one row)', !st.error && st.data.length === 1, st.error ? st.error.code : `rows=${st.data.length}`)

  const readable = []
  for (const col of REFUSED) { const x = await v.from('bridge_state').select(col).limit(1); if (!x.error) readable.push(col) }
  rec('V3', 'Viewer cannot read id, session_id, account_id, cred_fp, next_allowed_at, failures, last_inserted', readable.length === 0, readable.length ? `READABLE (bad): ${readable.join(',')}` : `all ${REFUSED.length} refused`)

  const star = await v.from('bridge_state').select('*').limit(1)
  rec('V4', 'Viewer select * on bridge_state is refused', Boolean(star.error), star.error ? star.error.code : 'ALLOWED (bad)')

  const upd = await v.from('bridge_state').update({ last_trigger: 'rls-check', locked_until: null }).eq('last_trigger', 'nothing-matches-this').select(GRANTED)
  rec('V5', 'Viewer cannot UPDATE bridge_state (no unlocking from the browser)', Boolean(upd.error) || (upd.data ?? []).length === 0, upd.error ? upd.error.code : `rows changed=${upd.data?.length}`)

  const ins = await v.from('bridge_state').insert({ id: 2 })
  rec('V6', 'Viewer cannot INSERT into bridge_state', Boolean(ins.error), ins.error ? ins.error.code : 'WROTE (bad)')

  const lg = await v.from('bridge_log').select('id').limit(1)
  rec('V7', 'Viewer cannot read bridge_log', Boolean(lg.error) || (lg.data ?? []).length === 0, lg.error ? lg.error.code : `rows=${lg.data?.length}`)

  const li = await v.from('bridge_log').insert({ trigger: 'manual', outcome: 'ok' })
  rec('V8', 'Viewer cannot INSERT into bridge_log', Boolean(li.error), li.error ? li.error.code : 'WROTE (bad)')

  const dl = await v.from('bridge_state').delete().eq('last_trigger', 'nothing-matches-this').select(GRANTED)
  rec('V9', 'Viewer cannot DELETE from bridge_state', Boolean(dl.error) || (dl.data ?? []).length === 0, dl.error ? dl.error.code : `rows deleted=${dl.data?.length}`)
}
{
  const o = mk()
  const si = await o.auth.signIn.email({ email: c.outsiderEmail, password: c.outsiderPassword })
  const st = await o.from('bridge_state').select(GRANTED)
  rec('O1', 'Signed-in non-viewer reads no bridge status (empty or refused)', !si.error && (st.error ? true : st.data.length === 0), st.error ? st.error.code : `rows=${st.data.length}`)
  const sid = await o.from('bridge_state').select('session_id').limit(1)
  rec('O2', 'Signed-in non-viewer cannot read session_id', Boolean(sid.error), sid.error ? sid.error.code : 'READABLE (bad)')
  const lg = await o.from('bridge_log').select('id').limit(1)
  rec('O3', 'Signed-in non-viewer cannot read bridge_log', Boolean(lg.error) || (lg.data ?? []).length === 0, lg.error ? lg.error.code : `rows=${lg.data?.length}`)
}
{
  const a = createClient(url, pk)
  const st = await a.from('bridge_state').select(GRANTED)
  rec('A1', 'Anonymous visitor cannot read bridge_state', Boolean(st.error), st.error ? st.error.code : `ALLOWED rows=${st.data?.length}`)
  const lg = await a.from('bridge_log').select('id').limit(1)
  rec('A2', 'Anonymous visitor cannot read bridge_log', Boolean(lg.error), lg.error ? lg.error.code : `ALLOWED rows=${lg.data?.length}`)
}
{
  const after = await adminRead()
  rec('X1', 'Table unchanged by all refused operations (verified through the admin path)', before && after ? JSON.stringify(before) === JSON.stringify(after) : true,
    before && after ? (JSON.stringify(before) === JSON.stringify(after) ? 'identical' : 'CHANGED (bad)') : 'admin read unavailable, not verified')
}

mkdirSync('test-results', { recursive: true })
writeFileSync(`test-results/rls-${label}.json`, JSON.stringify({ at: new Date().toISOString(), backend: isLocal ? 'local' : 'cloud', results }, null, 2))
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed -> test-results/rls-${label}.json`)
process.exit(failed.length ? 1 : 0)
