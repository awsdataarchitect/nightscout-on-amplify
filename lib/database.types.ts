// HAND-WRITTEN to match migrations/20261110134353_core_tables_and_rls.sql and migrations/20261110165500_bridge_state_and_log.sql.
// To generate it instead, run `aws amplifygen3 backend gen-types --output-file lib/database.types.ts`. That command needs Docker or Finch
// running, or a psql 16 or later passed with `--psql` (see "Generate TypeScript types" in the Amplify user guide). It was not run here
// because neither is installed on the machine that wrote this file. The generator's output carries every table in `public`, so review
// the diff before replacing this file.

type BridgeStateRow = {
  id: number
  session_id: string | null
  account_id: string | null
  cred_fp: string | null
  next_allowed_at: string
  locked_until: string | null
  consecutive_failures: number
  last_attempt_at: string | null
  last_success_at: string | null
  last_trigger: string | null
  last_error_code: string | null
  last_inserted: number | null
}
type BridgeLogRow = { id: number; at: string; trigger: string; outcome: string; fetched: number | null; inserted: number | null; error_code: string | null; ms: number | null }

export type Database = {
  public: {
    Tables: {
      entries: {
        Row: {
          id: number
          date_ms: number
          ts: string
          type: string
          sgv: number | null
          direction: string | null
          device: string
          noise: number | null
          created_at: string
        }
        Insert: {
          date_ms: number
          ts: string
          type?: string
          sgv?: number | null
          direction?: string | null
          device?: string
          noise?: number | null
        }
        Update: {
          date_ms?: number
          ts?: string
          type?: string
          sgv?: number | null
          direction?: string | null
          device?: string
          noise?: number | null
        }
        Relationships: []
      }
      viewers: {
        Row: { user_id: string; label: string | null; created_at: string }
        Insert: { user_id: string; label?: string | null }
        Update: { user_id?: string; label?: string | null }
        Relationships: []
      }
      bridge_state: {
        Row: BridgeStateRow
        Insert: Partial<BridgeStateRow>
        Update: Partial<BridgeStateRow>
        Relationships: []
      }
      bridge_log: {
        Row: BridgeLogRow
        Insert: { trigger: string; outcome: string; at?: string; fetched?: number | null; inserted?: number | null; error_code?: string | null; ms?: number | null }
        Update: Partial<BridgeLogRow>
        Relationships: []
      }
    }
    Views: { [_ in never]: never }
    Functions: { [_ in never]: never }
  }
}
