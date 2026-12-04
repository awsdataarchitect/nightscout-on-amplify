// The bridge's decisions, with every outside effect injected so the rules can be tested without a network.
// Rules (each has a test):
//  - at most one Dexcom call per interval across all app instances (the claim is one conditional UPDATE);
//  - a failed sign-in locks the bridge for a growing time and is NEVER retried sooner;
//  - a sign-in that fails in a way we do not recognise counts as a failed sign-in: Dexcom counts rejected credentials
//    against the account, and a running Nightscout may share that account. Only an obvious outage is retried quickly;
//  - before every sign-in the next allowed call is pushed 30 minutes out, so a crash or a database fault between the
//    sign-in and the bookkeeping cannot lead to a quick second attempt;
//  - a changed credential fingerprint unlocks it once, so fixing the password just works;
//  - an expired Dexcom session is replaced once within the same run, without counting as a failure;
//  - the first run backfills 24 h, later runs only the gap.
import { createHmac } from 'node:crypto'
import {
  DexcomError, authenticate, login, readGlucose, shareBase, toShareEntries,
  type RawReading, type ShareEntry,
} from './dexcom.ts'

export const MIN_INTERVAL_MS = 150_000            // Nightscout's default Share poll is also 2.5 minutes
export const MAX_BACKFILL_MIN = 1440
const GAP_MARGIN_MIN = 15
const AUTH_LOCK_MIN = [30, 60, 120, 240, 360]      // after the 1st, 2nd, ... failed sign-in; stays at the last value
const LOCKOUT_MIN = 120                            // Dexcom said "too many attempts"; wait at least this long
const TRANSIENT_BACKOFF_S = [150, 150, 300, 600]    // network or Dexcom trouble; never sooner than the normal interval
export const SIGNIN_GUARD_MS = AUTH_LOCK_MIN[0] * 60_000
export const SESSION_RESET_AFTER = 3               // consecutive failures after which the stored Dexcom session is dropped
const OUTAGE_STATUS = new Set([408, 502, 503, 504])   // 429 is deliberately absent: a rate limit means we call too often
export const RECORD_RETRY_DELAY_MS = 250

export type Trigger = 'read' | 'timer' | 'manual' | 'dashboard'

export type BridgeConfig = { user: string; password: string; server: string | null }

// Stored with the lock so that changing the Dexcom credentials unlocks the bridge, and nothing else does (rotating the
// Nightscout API secret must not). Keyed with the password, so the stored value is not a plain hash of anything guessable.
export function fingerprint(c: BridgeConfig): string {
  return createHmac('sha256', `ns-bridge-fp-v1\n${c.password}`).update(`${c.user}\n${c.server ?? ''}`).digest('hex').slice(0, 16)
}

export type State = {
  session_id: string | null
  account_id: string | null
  consecutive_failures: number
  last_success_at: string | null
}

export type Outcome = {
  status: 'ok' | 'skipped' | 'error' | 'not-configured'
  detail?: string
  fetched?: number
  inserted?: number
  errorCode?: string
  lockedUntil?: string
}

// Minutes of history to ask Dexcom for: everything on the first run, else the gap since the last success.
export function backfillWindow(lastSuccessAt: string | null, nowMs: number): { minutes: number; maxCount: number } {
  if (!lastSuccessAt) return { minutes: MAX_BACKFILL_MIN, maxCount: 288 }
  const gapMin = Math.ceil((nowMs - Date.parse(lastSuccessAt)) / 60_000) + GAP_MARGIN_MIN
  const minutes = Math.min(MAX_BACKFILL_MIN, Math.max(GAP_MARGIN_MIN, gapMin))
  return { minutes, maxCount: Math.min(288, Math.ceil(minutes / 5) + 2) }
}

// Clearly Dexcom or network trouble, as opposed to a refusal we do not recognise.
export function isOutage(err: DexcomError): boolean {
  return err.kind === 'transient' && (err.code === 'NetworkError' || (err.status !== null && OUTAGE_STATUS.has(err.status)))
}

// How long the bridge stays shut after a failure, and whether anything may call Dexcom before then.
export function nextAfterFailure(err: DexcomError, priorFailures: number, nowMs: number): { untilMs: number; locked: boolean } {
  const n = priorFailures + 1
  if (err.kind === 'lockout') return { untilMs: nowMs + Math.max(LOCKOUT_MIN, AUTH_LOCK_MIN[Math.min(n, AUTH_LOCK_MIN.length) - 1]) * 60_000, locked: true }
  if (err.kind === 'auth') return { untilMs: nowMs + AUTH_LOCK_MIN[Math.min(n, AUTH_LOCK_MIN.length) - 1] * 60_000, locked: true }
  return { untilMs: nowMs + TRANSIENT_BACKOFF_S[Math.min(n, TRANSIENT_BACKOFF_S.length) - 1] * 1000, locked: false }
}

export interface Store {
  // Atomic: succeeds for exactly one caller when the interval has passed and the bridge is not locked.
  claim(trigger: Trigger, fingerprint: string, nextAllowedAt: string, nowIso: string): Promise<State | null>
  // True when a lock exists that was set under a different credential fingerprint; clears it.
  unlockIfCredentialsChanged(fingerprint: string, nowIso: string): Promise<boolean>
  // Called just before every Dexcom sign-in: nothing may call Dexcom before `untilIso`, whatever happens next.
  markSignIn(untilIso: string): Promise<void>
  // The sign-in worked: keep the session and return to the normal cadence.
  saveSession(sessionId: string, accountId: string, nextAllowedAt: string): Promise<void>
  clearSession(): Promise<void>
  insertEntries(rows: ShareEntry[]): Promise<number>
  recordSuccess(nowIso: string, inserted: number): Promise<void>
  recordFailure(err: DexcomError, failures: number, lockedUntil: string | null, nextAllowedAt: string, clearSession: boolean): Promise<void>
  log(row: { trigger: Trigger; outcome: string; fetched: number | null; inserted: number | null; error_code: string | null; ms: number }): Promise<void>
}

export interface Dexcom {
  authenticate: typeof authenticate
  login: typeof login
  readGlucose: (base: string, sessionId: string, minutes: number, maxCount: number) => Promise<RawReading[]>
}

export const realDexcom: Dexcom = { authenticate, login, readGlucose }

// The write that records a failure is the one that makes a lock stick, so it gets a second try.
async function twice<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn() } catch { await new Promise((r) => setTimeout(r, RECORD_RETRY_DELAY_MS)); return fn() }
}

export async function syncOnce(args: {
  cfg: BridgeConfig | null
  trigger: Trigger
  store: Store
  dex?: Dexcom
  now?: () => number
  fingerprint: string
}): Promise<Outcome> {
  const { cfg, trigger, store, fingerprint } = args
  const dex = args.dex ?? realDexcom
  const now = args.now ?? Date.now
  if (!cfg) return { status: 'not-configured', detail: 'BRIDGE_USER_NAME and BRIDGE_PASSWORD are not set' }

  // A bad BRIDGE_SERVER is a settings error: report it before touching the database or the network.
  let base: string
  try { base = shareBase(cfg.server) } catch (e) { return { status: 'error', errorCode: e instanceof DexcomError ? e.code : 'BadServerSetting' } }

  const t0 = now()
  const nowIso = new Date(t0).toISOString()
  const next = new Date(t0 + MIN_INTERVAL_MS).toISOString()

  let state = await store.claim(trigger, fingerprint, next, nowIso)
  if (!state) {
    // Throttled, locked, or another instance holds this interval. A changed credential is the one reason to look again.
    if (await store.unlockIfCredentialsChanged(fingerprint, nowIso)) state = await store.claim(trigger, fingerprint, next, nowIso)
    if (!state) return { status: 'skipped', detail: 'throttled or locked' }
  }

  let phase: 'signin' | 'read' = 'read'
  const fail = async (err: DexcomError, priorFailures: number): Promise<Outcome> => {
    // A sign-in refused in a way we do not recognise may be a rejected credential: treat it as one.
    const eff = phase === 'signin' && err.kind === 'transient' && !isOutage(err) ? new DexcomError('auth', err.code, err.message, err.status) : err
    const failures = priorFailures + 1
    const { untilMs, locked } = nextAfterFailure(eff, priorFailures, now())
    const until = new Date(untilMs).toISOString()
    const dropSession = eff.kind === 'auth' || eff.kind === 'lockout' || failures === SESSION_RESET_AFTER
    await twice(() => store.recordFailure(eff, failures, locked ? until : null, until, dropSession))
    await store.log({ trigger, outcome: eff.kind, fetched: null, inserted: null, error_code: err.code, ms: now() - t0 }).catch(() => {})
    return { status: 'error', errorCode: err.code, ...(locked ? { lockedUntil: until } : {}) }
  }

  try {
    const { minutes, maxCount } = backfillWindow(state.last_success_at, t0)
    let session = state.session_id
    let raw: RawReading[] | null = null

    // A stored session is tried first. If Dexcom says it expired, sign in once and read again.
    for (let attempt = 0; attempt < 2 && raw === null; attempt++) {
      if (!session) {
        phase = 'signin'
        await store.markSignIn(new Date(now() + SIGNIN_GUARD_MS).toISOString())   // no guard, no sign-in
        const accountId: string = state.account_id ?? (await dex.authenticate(base, cfg.user, cfg.password))
        session = await dex.login(base, accountId, cfg.password)
        await store.saveSession(session, accountId, next)
        state = { ...state, account_id: accountId }
        phase = 'read'
      }
      try {
        raw = await dex.readGlucose(base, session, minutes, maxCount)
      } catch (e) {
        if (e instanceof DexcomError && e.kind === 'session' && attempt === 0) { session = null; await store.clearSession(); continue }
        throw e
      }
    }
    if (raw === null) throw new DexcomError('transient', 'NoReading', 'No glucose response')

    const { entries } = toShareEntries(raw, now())
    const inserted = entries.length ? await store.insertEntries(entries) : 0
    await store.recordSuccess(new Date(now()).toISOString(), inserted)
    await store.log({ trigger, outcome: 'ok', fetched: raw.length, inserted, error_code: null, ms: now() - t0 })
    return { status: 'ok', fetched: raw.length, inserted }
  } catch (e) {
    if (e instanceof DexcomError) {
      // If even the failure record cannot be written, the sign-in guard set earlier still holds the bridge shut.
      try { return await fail(e, state.consecutive_failures) } catch { return { status: 'error', errorCode: 'InternalError' } }
    }
    // Anything that is not a Dexcom error (a database fault, say) is reported without touching the lock:
    // it says nothing about the credentials. If it struck during a sign-in, the guard above still holds.
    await store.log({ trigger, outcome: 'internal', fetched: null, inserted: null, error_code: 'InternalError', ms: now() - t0 }).catch(() => {})
    return { status: 'error', errorCode: 'InternalError' }
  }
}
