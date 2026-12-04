// What does the FIRST call to the backend see after it has been idle? The docs say the backend sleeps after 5 minutes without
// traffic and the next request wakes it "in seconds".
//
//   node scripts/probe-sleep.mjs <idleSeconds> [<idleSeconds> ...]
//
// For each value: wait, make ONE signed read of the allowlist (a count, no data returned), print status and milliseconds, then a
// second read straight after. Nothing is written. Do not call the backend from anywhere else while it runs, or the idle clock resets.
import { liveCloud } from './lib/live.mjs'

const waits = process.argv.slice(2).map(Number)
if (!waits.length || waits.some((n) => !(n >= 0))) { console.error('usage: node scripts/probe-sleep.mjs <idleSeconds> [<idleSeconds> ...]'); process.exit(2) }
const L = liveCloud()
const { createClient } = await import('@aws-amplifygen3/backend-client-js')
const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers')
const db = createClient(L.backendUrl, L.publishableKey, { awsCredentialsProvider: fromNodeProviderChain() })

const once = async () => {
  const t = performance.now()
  const r = await db.from('viewers').select('user_id', { count: 'exact', head: true })
  return { status: r.status, ms: Math.round(performance.now() - t), error: r.error?.code ?? null }
}
for (const w of waits) {
  await new Promise((res) => setTimeout(res, w * 1000))
  const first = await once()
  const second = await once()
  console.log(JSON.stringify({ at: new Date().toISOString(), idle_s: w, first, second }))
}
