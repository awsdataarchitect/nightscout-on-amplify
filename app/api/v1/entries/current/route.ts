import { adminBackend, checkApiSecret, json, toNightscout, unauthorized } from '../../../../../lib/server'
import { syncIfDue } from '../../../../../lib/bridge'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  if (!checkApiSecret(req)) return unauthorized()
  await syncIfDue('read', { capMs: 8_000 })
  const { data, error } = await adminBackend()
    .from('entries')
    .select('id,date_ms,ts,type,sgv,direction,device')
    .eq('type', 'sgv')
    .order('date_ms', { ascending: false })
    .limit(1)
  if (error) { console.error('[entries/current] read failed:', error.code); return json({ status: 500, message: 'Database error', code: error.code }, 500) }
  return json((data ?? []).map(toNightscout))
}
