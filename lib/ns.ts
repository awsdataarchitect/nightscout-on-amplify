// Pure helpers for the Nightscout POC. No framework or SDK imports, so tests run with plain node.

export const MGDL_PER_MMOL = 18.0182

// Nightscout defaults (BG_HIGH / BG_TARGET_TOP / BG_TARGET_BOTTOM / BG_LOW), in mg/dL.
export const THRESHOLDS = { urgentHigh: 260, high: 180, low: 80, urgentLow: 55 } as const

export const toMmol = (mgdl: number): number => Math.round((mgdl / MGDL_PER_MMOL) * 10) / 10

export type Level = 'urgent-low' | 'low' | 'in-range' | 'high' | 'urgent-high'

export function level(mgdl: number): Level {
  if (mgdl <= THRESHOLDS.urgentLow) return 'urgent-low'
  if (mgdl < THRESHOLDS.low) return 'low'
  if (mgdl >= THRESHOLDS.urgentHigh) return 'urgent-high'
  if (mgdl > THRESHOLDS.high) return 'high'
  return 'in-range'
}

const ARROWS: Record<string, string> = {
  DoubleUp: '⇈',
  SingleUp: '↑',
  FortyFiveUp: '↗',
  Flat: '→',
  FortyFiveDown: '↘',
  SingleDown: '↓',
  DoubleDown: '⇊',
}
export const arrow = (direction?: string | null): string => (direction && ARROWS[direction]) || '–'

export function directionFromDelta(deltaMgdlPer5Min: number): string {
  if (deltaMgdlPer5Min >= 15) return 'DoubleUp'
  if (deltaMgdlPer5Min >= 10) return 'SingleUp'
  if (deltaMgdlPer5Min >= 5) return 'FortyFiveUp'
  if (deltaMgdlPer5Min <= -15) return 'DoubleDown'
  if (deltaMgdlPer5Min <= -10) return 'SingleDown'
  if (deltaMgdlPer5Min <= -5) return 'FortyFiveDown'
  return 'Flat'
}

export const STALE_AFTER_MS = 15 * 60 * 1000

export function ageLabel(nowMs: number, readingMs: number): string {
  const min = Math.max(0, Math.round((nowMs - readingMs) / 60000))
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  return `${Math.floor(min / 60)} h ${min % 60} min ago`
}

// ---- Upload payload parsing (xDrip+ / Loop style) -------------------------------------------

export type EntryRow = {
  date_ms: number
  ts: string
  type: string
  sgv: number | null
  direction: string | null
  device: string
  noise: number | null
}

export const MAX_BATCH = 1000
const TYPE_RE = /^[A-Za-z0-9_-]{1,32}$/
const MAX_FUTURE_MS = 5 * 60 * 1000
const MAX_AGE_MS = 366 * 24 * 3600 * 1000

export type ParseResult = { rows: EntryRow[]; errors: string[] }

export function parseEntries(body: unknown, nowMs: number): ParseResult {
  const items = Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : []
  const errors: string[] = []
  const rows: EntryRow[] = []
  if (items.length === 0) return { rows, errors: ['body must be an entry object or a non-empty array'] }
  if (items.length > MAX_BATCH) return { rows, errors: [`at most ${MAX_BATCH} entries per request`] }

  items.forEach((raw, i) => {
    const e = (raw ?? {}) as Record<string, unknown>
    const type = typeof e.type === 'string' && e.type ? e.type : 'sgv'
    if (!TYPE_RE.test(type)) return void errors.push(`entry ${i}: type must be 1-32 letters, digits, _ or -`)
    const dateMs =
      typeof e.date === 'number' ? e.date
      : typeof e.date === 'string' && /^\d+$/.test(e.date) ? Number(e.date)
      : typeof e.dateString === 'string' ? Date.parse(e.dateString)
      : NaN
    if (!Number.isFinite(dateMs)) return void errors.push(`entry ${i}: missing or invalid date`)
    if (dateMs > nowMs + MAX_FUTURE_MS) return void errors.push(`entry ${i}: date is in the future`)
    if (dateMs < nowMs - MAX_AGE_MS) return void errors.push(`entry ${i}: date is older than one year`)

    let sgv: number | null = null
    if (type === 'sgv') {
      const v = typeof e.sgv === 'string' ? Number(e.sgv) : e.sgv
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1000)
        return void errors.push(`entry ${i}: sgv must be an integer 1-1000`)
      sgv = v
    }
    const noise = typeof e.noise === 'number' && Number.isInteger(e.noise) ? e.noise : null
    rows.push({
      date_ms: Math.trunc(dateMs),
      ts: new Date(dateMs).toISOString(),
      type,
      sgv,
      direction: typeof e.direction === 'string' ? e.direction.slice(0, 32) : null,
      device: typeof e.device === 'string' && e.device ? e.device.slice(0, 64) : 'unknown',
      noise,
    })
  })
  return { rows, errors }
}

// Nightscout clients send the SHA-1 hex digest of API_SECRET in the api-secret header.
export function hexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
