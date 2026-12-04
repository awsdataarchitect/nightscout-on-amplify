import { json } from '../../../../lib/server'
import { syncIfDue } from '../../../../lib/bridge'

export const dynamic = 'force-dynamic'

// The signed-in page calls this on every poll. Exposing it is safe by construction: however often it is called,
// the bridge allows one Dexcom call per interval, and the answer carries no glucose data and no error detail.
export async function POST() {
  const o = await syncIfDue('dashboard', { capMs: 15_000 })
  return json({ status: o.status, inserted: o.inserted ?? 0 })
}
