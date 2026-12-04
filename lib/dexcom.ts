// Dexcom Share client (read-only). Self-contained on purpose: no local imports, so Node can run it
// directly in tests and scripts, and nothing in here can reach a browser bundle by accident.
//
// Written from the documented behaviour of the Share web service (endpoints, JSON shapes, error codes)
// as implemented by the MIT-licensed pydexcom. No code is copied from Nightscout's share2nightscout-bridge
// (GPL-3.0). Share is an unofficial API and Dexcom can change it without notice.

export const APPLICATION_ID = 'd89443d2-327c-4a6f-89e5-496bbb0317db'
const NULL_UUID = '00000000-0000-0000-0000-000000000000'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const MAX_MINUTES = 1440
export const MAX_COUNT = 288
const REQUEST_TIMEOUT_MS = 10_000
const MAX_FUTURE_MS = 5 * 60_000
const MAX_AGE_MS = 48 * 3_600_000

// auth     = wrong account name or password, or Share is off. Needs a human; never retried quickly.
// lockout  = Dexcom locked the account after too many failed sign-ins. Needs a long wait.
// session  = the session id expired. Sign in again once.
// transient = network trouble or a Dexcom outage. Retry later with backoff.
export type DexcomErrorKind = 'auth' | 'lockout' | 'session' | 'transient'

export class DexcomError extends Error {
  readonly kind: DexcomErrorKind
  readonly code: string
  readonly status: number | null
  constructor(kind: DexcomErrorKind, code: string, message: string, status: number | null = null) {
    super(message)
    this.name = 'DexcomError'
    this.kind = kind
    this.code = code
    this.status = status
  }
}

// BRIDGE_SERVER as Nightscout spells it: US (default), EU, or a host name. JP is added for completeness.
// A host name must be a dexcom.com or dexcom.jp host, so a typo cannot send credentials elsewhere.
export function shareBase(server?: string | null): string {
  const s = (server ?? '').trim()
  const upper = s.toUpperCase()
  if (s === '' || upper === 'US') return 'https://share2.dexcom.com/ShareWebServices/Services/'
  if (upper === 'EU') return 'https://shareous1.dexcom.com/ShareWebServices/Services/'
  if (upper === 'JP') return 'https://share.dexcom.jp/ShareWebServices/Services/'
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.dexcom\.(com|jp)$/i.test(s)) return `https://${s.toLowerCase()}/ShareWebServices/Services/`
  throw new DexcomError('auth', 'BadServerSetting', 'BRIDGE_SERVER must be US, EU, JP or a dexcom.com or dexcom.jp host name')
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// Dexcom answers errors with HTTP 4xx/5xx and a body like {"Code":"AccountPasswordInvalid","Message":"..."}.
export function classifyError(status: number, body: unknown): DexcomError {
  const code = isObj(body) && typeof body.Code === 'string' ? body.Code : ''
  const message = isObj(body) && typeof body.Message === 'string' ? body.Message.slice(0, 160) : ''
  if (code === 'SessionIdNotFound' || code === 'SessionNotValid') return new DexcomError('session', code, 'Dexcom session expired', status)
  if (code === 'SSO_AuthenticateMaxAttemptsExceeded') return new DexcomError('lockout', code, 'Dexcom locked the account after too many failed sign-ins', status)
  if (code === 'AccountPasswordInvalid') return new DexcomError('auth', code, 'Dexcom rejected the account name or password', status)
  if (code === 'SSO_InternalError' && /Cannot Authenticate by Account(Name|Id)/i.test(message)) {
    return new DexcomError('auth', 'AccountPasswordInvalid', 'Dexcom rejected the account name or password', status)
  }
  if (code === 'InvalidArgument') return new DexcomError('auth', code, 'Dexcom rejected the account name or password format', status)
  if (status >= 500 || status === 429 || status === 408) return new DexcomError('transient', code || `HTTP${status}`, 'Dexcom is unavailable', status)
  return new DexcomError('transient', code || `HTTP${status}`, 'Unexpected Dexcom response', status)
}

async function post(url: string, body: unknown): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'nightscout-amplify-poc/0.1' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (e) {
    // Only the error class name is kept: messages can carry URLs, and URLs can carry session ids.
    throw new DexcomError('transient', 'NetworkError', e instanceof Error ? e.name : 'network error')
  }
  const text = await res.text().catch(() => '')
  let parsed: unknown = null
  try { parsed = text ? JSON.parse(text) : null } catch { parsed = null }
  if (!res.ok) throw classifyError(res.status, parsed)
  if (text && parsed === null) throw new DexcomError('transient', 'InvalidJson', 'Dexcom sent a response that is not JSON', res.status)
  return parsed
}

function asUuid(v: unknown, code: string): string {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new DexcomError('transient', code, 'Dexcom sent an unexpected identifier')
  if (v === NULL_UUID) {
    throw new DexcomError('auth', 'NullIdentifier', 'Dexcom returned an empty identifier: check the account name, the password and that Share is turned on')
  }
  return v
}

// Step 1: account name + password -> account id.
export async function authenticate(base: string, accountName: string, password: string): Promise<string> {
  return asUuid(await post(`${base}General/AuthenticatePublisherAccount`, { accountName, password, applicationId: APPLICATION_ID }), 'AccountIdInvalid')
}

// Step 2: account id + password -> session id.
export async function login(base: string, accountId: string, password: string): Promise<string> {
  return asUuid(await post(`${base}General/LoginPublisherAccountById`, { accountId, password, applicationId: APPLICATION_ID }), 'SessionIdInvalid')
}

export type RawReading = { WT?: unknown; ST?: unknown; DT?: unknown; Value?: unknown; Trend?: unknown }

// Newest first. Dexcom caps a request at 1,440 minutes and 288 readings.
export async function readGlucose(base: string, sessionId: string, minutes: number, maxCount: number): Promise<RawReading[]> {
  const m = Math.min(MAX_MINUTES, Math.max(1, Math.trunc(minutes)))
  const c = Math.min(MAX_COUNT, Math.max(1, Math.trunc(maxCount)))
  const url = `${base}Publisher/ReadPublisherLatestGlucoseValues?sessionId=${encodeURIComponent(sessionId)}&minutes=${m}&maxCount=${c}`
  const out = await post(url, {})
  if (!Array.isArray(out)) throw new DexcomError('transient', 'UnexpectedShape', 'Dexcom sent a glucose response that is not a list')
  return out as RawReading[]
}

// ---- Mapping to Nightscout entries -----------------------------------------------------------------

export type ShareEntry = { date_ms: number; ts: string; type: 'sgv'; sgv: number; direction: string; device: 'share2'; noise: null }
export type TimeField = 'WT' | 'ST' | 'DT'

// Which timestamp is the true UTC instant of the reading. Nightscout's bridge uses WT.
// scripts/dexcom-login-test.mjs compares all three against the clock on live data.
export const TIME_FIELD: TimeField = 'WT'

// "/Date(1426292016000)/" or "/Date(1426292016000-0700)/" (the suffix is a display offset, not part of the instant).
const DATE_RE = /^\/?Date\((-?\d+)(?:[+-]\d{4})?\)\/?$/
export function parseShareDate(v: unknown): number | null {
  if (typeof v !== 'string') return null
  const m = DATE_RE.exec(v.trim())
  return m ? Number(m[1]) : null
}

// Nightscout's direction names, in Dexcom's trend order (0-9).
export const DIRECTIONS = ['NONE', 'DoubleUp', 'SingleUp', 'FortyFiveUp', 'Flat', 'FortyFiveDown', 'SingleDown', 'DoubleDown', 'NOT COMPUTABLE', 'RATE OUT OF RANGE'] as const
const squash = (s: string) => s.toLowerCase().replace(/[\s_]/g, '')
const BY_NAME: Record<string, number> = Object.fromEntries(DIRECTIONS.map((d, i) => [squash(d), i]))

// Share has sent Trend as a number (0-9) and, now, as a name ("Flat", "NotComputable"). Accept both.
export function directionFromTrend(trend: unknown): string {
  if (typeof trend === 'number' && Number.isInteger(trend) && trend >= 0 && trend < DIRECTIONS.length) return DIRECTIONS[trend]
  if (typeof trend === 'string') {
    const t = trend.trim()
    if (/^\d+$/.test(t)) return Number(t) < DIRECTIONS.length ? DIRECTIONS[Number(t)] : 'NONE'
    const i = BY_NAME[squash(t)]
    if (i !== undefined) return DIRECTIONS[i]
  }
  return 'NONE'
}

export function toShareEntries(raw: RawReading[], nowMs: number, field: TimeField = TIME_FIELD): { entries: ShareEntry[]; skipped: number } {
  const byDate = new Map<number, ShareEntry>()
  let skipped = 0
  for (const r of raw) {
    const date = parseShareDate(r[field])
    const v = typeof r.Value === 'number' ? r.Value : typeof r.Value === 'string' && r.Value.trim() !== '' ? Number(r.Value) : NaN
    if (date === null || !Number.isInteger(v) || v < 1 || v > 1000 || date > nowMs + MAX_FUTURE_MS || date < nowMs - MAX_AGE_MS) { skipped++; continue }
    if (byDate.has(date)) { skipped++; continue }
    byDate.set(date, { date_ms: date, ts: new Date(date).toISOString(), type: 'sgv', sgv: v, direction: directionFromTrend(r.Trend), device: 'share2', noise: null })
  }
  return { entries: [...byDate.values()].sort((a, b) => a.date_ms - b.date_ms), skipped }
}
