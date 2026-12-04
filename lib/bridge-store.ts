// The Data API half of the bridge: the only code that knows the bridge_state / bridge_log / entries layout.
// The client is passed in, so the same code runs in the app (SigV4, service_role) and in
// scripts/store-check.mjs against a local Postgres. Imports are type-only, so Node can run this file directly.
import type { createClient } from '@aws-amplifygen3/backend-client-js'
import type { Database } from './database.types.ts'
import type { State, Store } from './bridge-core.ts'

export type Db = ReturnType<typeof createClient<Database>>

const LOG_KEEP_MS = 3 * 24 * 3600 * 1000
const STATE_COLUMNS = 'session_id,account_id,consecutive_failures,last_success_at'

export function dataApiStore(db: Db): Store {
  const must = (error: { code?: string | null } | null, what: string) => { if (error) throw new Error(`${what}: ${error.code ?? 'error'}`) }
  return {
    // One UPDATE with the conditions in its WHERE clause: it changes a row for exactly one caller.
    async claim(trigger, fp, nextAllowedAt, nowIso) {
      const { data, error } = await db.from('bridge_state')
        .update({ next_allowed_at: nextAllowedAt, last_attempt_at: nowIso, last_trigger: trigger, cred_fp: fp })
        .eq('id', 1)
        .lte('next_allowed_at', nowIso)
        .or(`locked_until.is.null,locked_until.lte.${nowIso}`)
        .select(STATE_COLUMNS)
      must(error, 'claim')
      return (data?.[0] as State | undefined) ?? null
    },
    async unlockIfCredentialsChanged(fp, nowIso) {
      const { data, error } = await db.from('bridge_state')
        .update({ locked_until: null, next_allowed_at: nowIso, consecutive_failures: 0, last_error_code: null })
        .eq('id', 1)
        .gt('locked_until', nowIso)
        .neq('cred_fp', fp)
        .select('id')
      must(error, 'unlock')
      return (data?.length ?? 0) > 0
    },
    // Pushes the next allowed call out, never in. Runs before every Dexcom sign-in.
    async markSignIn(untilIso) {
      must((await db.from('bridge_state').update({ next_allowed_at: untilIso }).eq('id', 1).lt('next_allowed_at', untilIso)).error, 'sign-in guard')
    },
    async saveSession(sessionId, accountId, nextAllowedAt) {
      must((await db.from('bridge_state').update({ session_id: sessionId, account_id: accountId, next_allowed_at: nextAllowedAt }).eq('id', 1)).error, 'save session')
    },
    async clearSession() {
      must((await db.from('bridge_state').update({ session_id: null }).eq('id', 1)).error, 'clear session')
    },
    async insertEntries(rows) {
      let inserted = 0
      for (let i = 0; i < rows.length; i += 100) {
        const { data, error } = await db.from('entries')
          .upsert(rows.slice(i, i + 100), { onConflict: 'date_ms,type,device', ignoreDuplicates: true })
          .select('id')
        must(error, 'insert entries')
        inserted += data?.length ?? 0
      }
      return inserted
    },
    async recordSuccess(nowIso, inserted) {
      must((await db.from('bridge_state')
        .update({ last_success_at: nowIso, consecutive_failures: 0, last_error_code: null, locked_until: null, last_inserted: inserted })
        .eq('id', 1)).error, 'record success')
    },
    async recordFailure(err, failures, lockedUntil, nextAllowedAt, clearSession) {
      must((await db.from('bridge_state')
        .update({
          consecutive_failures: failures, last_error_code: err.code, locked_until: lockedUntil, next_allowed_at: nextAllowedAt,
          ...(clearSession ? { session_id: null } : {}),
        })
        .eq('id', 1)).error, 'record failure')
    },
    async log(row) {
      await db.from('bridge_log').insert(row)
      if (Math.random() < 0.02) await db.from('bridge_log').delete().lt('at', new Date(Date.now() - LOG_KEEP_MS).toISOString())
    },
  }
}
