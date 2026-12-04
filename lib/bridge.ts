// Server-only wiring of the Dexcom bridge: real Dexcom client, Data API store, config from the app's own
// environment. Never import this from a client component: it reads BRIDGE_PASSWORD.
//
// The platform offers no scheduler, so a sync starts when something asks for one:
//   dashboard  the signed-in page calls POST /api/bridge/sync on every poll
//   read       a follower or uploader reads /api/v1/entries
//   timer      a best-effort in-process timer; whether it runs while the app is idle is exactly what bridge_log records
// All three go through the same atomic claim, so together they make at most one Dexcom call per interval.
import { adminBackend } from './server'
import { dataApiStore } from './bridge-store.ts'
import { syncOnce, fingerprint, type BridgeConfig, type Outcome, type Trigger } from './bridge-core.ts'

const TIMER_MS = 60_000
// One app instance asks the database at most this often, however many requests arrive (the route is public).
export const MIN_GAP_MS = 10_000

export function bridgeConfig(): BridgeConfig | null {
  const user = process.env.BRIDGE_USER_NAME
  const password = process.env.BRIDGE_PASSWORD
  if (!user || !password) return null
  return { user, password, server: process.env.BRIDGE_SERVER ?? null }
}

const g = globalThis as { __nsBridgeTimer?: ReturnType<typeof setInterval>; __nsBridgeInflight?: Promise<Outcome> | null; __nsBridgeLastStart?: number }
function ensureTimer() {
  if (g.__nsBridgeTimer) return
  g.__nsBridgeTimer = setInterval(() => { void syncIfDue('timer', { capMs: 20_000 }) }, TIMER_MS)
  ;(g.__nsBridgeTimer as unknown as { unref?: () => void }).unref?.()
}

// Starts a sync if one is due; returns quickly otherwise. `capMs` bounds how long the caller waits.
export async function syncIfDue(trigger: Trigger, opts: { capMs?: number } = {}): Promise<Outcome> {
  ensureTimer()
  const cfg = bridgeConfig()
  if (!cfg) return { status: 'not-configured', detail: 'BRIDGE_USER_NAME and BRIDGE_PASSWORD are not set' }

  if (!g.__nsBridgeInflight) {
    const t = Date.now()
    if (t - (g.__nsBridgeLastStart ?? 0) < MIN_GAP_MS) return { status: 'skipped', detail: 'checked recently' }
    g.__nsBridgeLastStart = t
    g.__nsBridgeInflight = syncOnce({ cfg, trigger, store: dataApiStore(adminBackend()), fingerprint: fingerprint(cfg) })
      // Only the error class is logged: SDK messages can carry endpoints or account details.
      .catch((e): Outcome => { console.error('[bridge] sync failed:', e instanceof Error ? e.constructor.name : 'unknown'); return { status: 'error', errorCode: 'InternalError' } })
      .finally(() => { g.__nsBridgeInflight = null })
  }
  const run = g.__nsBridgeInflight

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<Outcome>((resolve) => { timer = setTimeout(() => resolve({ status: 'skipped', detail: 'still running' }), opts.capMs ?? 10_000) })
  try { return await Promise.race([run, timeout]) } finally { clearTimeout(timer) }
}
