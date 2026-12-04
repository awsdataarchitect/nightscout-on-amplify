import { adminBackend, checkApiSecret, json, toNightscout, unauthorized } from './server'
import { syncIfDue } from './bridge'
import { parseEntries } from './ns'

const COLUMNS = 'id,date_ms,ts,type,sgv,direction,device'

// POST /api/v1/entries : Nightscout uploader contract. Idempotent on (date, type, device).
export async function postEntries(req: Request): Promise<Response> {
  if (!checkApiSecret(req)) return unauthorized()
  let body: unknown
  try { body = await req.json() } catch { return json({ status: 400, message: 'Body is not valid JSON' }, 400) }

  const { rows, errors } = parseEntries(body, Date.now())
  if (rows.length === 0) return json({ status: 400, message: errors.join('; ') }, 400)

  const t0 = performance.now()
  const { data, error } = await adminBackend()
    .from('entries')
    .upsert(rows, { onConflict: 'date_ms,type,device', ignoreDuplicates: true })
    .select(COLUMNS)
  const ms = Math.round(performance.now() - t0)
  if (error) { console.error('[entries] insert failed:', error.code); return json({ status: 500, message: 'Database error', code: error.code }, 500, { 'x-db-ms': String(ms) }) }

  return json((data ?? []).map(toNightscout), 200, {
    'x-db-ms': String(ms),
    'x-received': String(rows.length),
    'x-inserted': String(data?.length ?? 0),
    ...(errors.length ? { 'x-rejected': String(errors.length) } : {}),
  })
}

// GET /api/v1/entries(.json)?count=N : newest first.
export async function getEntries(req: Request): Promise<Response> {
  if (!checkApiSecret(req)) return unauthorized()
  await syncIfDue('read', { capMs: 8_000 })   // a follower polling for glucose is also what keeps the Dexcom feed fresh
  const n = Number(new URL(req.url).searchParams.get('count') ?? '10')
  const count = Number.isInteger(n) ? Math.min(Math.max(n, 1), 1000) : 10
  const t0 = performance.now()
  const { data, error } = await adminBackend().from('entries').select(COLUMNS).order('date_ms', { ascending: false }).limit(count)
  const ms = Math.round(performance.now() - t0)
  if (error) { console.error('[entries] read failed:', error.code); return json({ status: 500, message: 'Database error', code: error.code }, 500) }
  return json((data ?? []).map(toNightscout), 200, { 'x-db-ms': String(ms) })
}
