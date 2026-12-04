'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@aws-amplifygen3/backend-client-js'
import { THRESHOLDS, STALE_AFTER_MS, ageLabel, arrow, level, toMmol } from '../lib/ns'
import type { Database } from '../lib/database.types'

type Row = { date_ms: number; sgv: number | null; direction: string | null }
// The columns of bridge_state that a viewer may read. The Dexcom session id is never granted to a browser role.
type BridgeStatus = { last_success_at: string | null; last_attempt_at: string | null; locked_until: string | null; last_error_code: string | null; last_trigger: string | null }
const RANGES = [3, 6, 12, 24] as const
const POLL_MS = 30_000

// One plain sentence about the Dexcom feed. `warn` marks states that need a person.
function bridgeLine(b: BridgeStatus | null, now: number): { text: string; warn: boolean } {
  if (!b) return { text: 'Dexcom feed: status unavailable', warn: false }
  if (b.locked_until && Date.parse(b.locked_until) > now) {
    const at = new Date(b.locked_until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    return { text: `Dexcom sign-in is paused until ${at} (${b.last_error_code ?? 'error'}). Nothing will retry before then.`, warn: true }
  }
  if (b.last_error_code) return { text: `Dexcom is not answering (${b.last_error_code}). Retrying automatically.`, warn: true }
  if (b.last_success_at) return { text: `Dexcom feed OK · synced ${ageLabel(now, Date.parse(b.last_success_at))}`, warn: false }
  return { text: 'Waiting for the first Dexcom sync…', warn: false }
}

// Created lazily so `next build` works without backend variables (cloud builds set them).
let client: ReturnType<typeof createClient<Database>> | null = null
function backend() {
  if (!client) {
    const url = process.env.NEXT_PUBLIC_BACKEND_URL
    const key = process.env.NEXT_PUBLIC_BACKEND_KEY
    if (!url || !key) throw new Error('Backend URL or publishable key is not set')
    // Cookie mode only for the local backend image, which does not support token mode yet.
    client = createClient<Database>(url, key, /^https?:\/\/(localhost|127\.0\.0\.1)/.test(url) ? { auth: { authMode: 'cookie' } } : undefined)
  }
  return client
}

// Map backend errors to plain messages. Raw codes and text stay in the console only.
function friendly(err: { code?: string | null; status?: number | null; message?: string | null }): string {
  const text = `${err.code ?? ''} ${err.message ?? ''}`.toLowerCase()
  if (err.status === 429 || text.includes('too many')) return 'Too many attempts. Wait a few seconds and try again.'
  if (text.includes('invalid_email_or_password') || text.includes('invalid email or password')) return 'Email or password is incorrect.'
  if (text.includes('user_already_exists') || text.includes('already exists')) return 'An account with this email already exists. Try signing in.'
  if (text.includes('password') && (text.includes('short') || text.includes('weak') || text.includes('length'))) return 'Choose a longer password (8 or more characters).'
  if (text.includes('invalid_origin') || text.includes('invalid origin')) return 'This address is not allowed to sign in to the backend.'
  if (err.code === '42501' || text.includes('permission denied')) return 'You do not have access to this data.'
  return 'Something went wrong. Please try again.'
}

export default function Dashboard() {
  const [phase, setPhase] = useState<'loading' | 'signed-out' | 'signed-in'>('loading')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [hours, setHours] = useState<(typeof RANGES)[number]>(6)
  const [rows, setRows] = useState<Row[]>([])
  const [bridge, setBridge] = useState<BridgeStatus | null>(null)
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [apiMs, setApiMs] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const hoursRef = useRef(hours)
  hoursRef.current = hours

  const readAll = useCallback(async () => {
    const since = Date.now() - 24 * 3600 * 1000
    const t0 = performance.now()
    const { data, error } = await backend().from('entries').select('date_ms,sgv,direction').eq('type', 'sgv').gte('date_ms', since).order('date_ms', { ascending: true })
    setApiMs(Math.round(performance.now() - t0))
    if (error) { console.error('read failed', error.code, error.message); setMsg(friendly(error)); return }
    setMsg('')
    setRows((data ?? []) as Row[])
    setLoadedOnce(true)
    // Name the columns: a viewer is granted only these, and `select *` or a filter on `id` would be refused.
    const st = await backend().from('bridge_state').select('last_success_at,last_attempt_at,locked_until,last_error_code,last_trigger').limit(1)
    setBridge(st.error ? null : ((st.data?.[0] as BridgeStatus | undefined) ?? null))
    setNow(Date.now())
  }, [])

  const load = useCallback(async () => {
    // Ask the server to sync with Dexcom if one is due. However many pages ask, the server makes at most one
    // Dexcom call per interval. The read below does not wait for it; if it stored new readings, read again.
    const sync = fetch('/api/bridge/sync', { method: 'POST', cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    await readAll()
    const s = (await sync) as { status?: string; inserted?: number } | null
    if (s && (s.inserted ?? 0) > 0) await readAll()
  }, [readAll])

  // Restore the session on first paint.
  useEffect(() => {
    let alive = true
    backend().auth.getSession().then(({ data }) => {
      if (!alive) return
      setPhase(data?.session ? 'signed-in' : 'signed-out')
    }).catch(() => { if (alive) { setMsg('Could not reach the backend. Check your connection and try again.'); setPhase('signed-out') } })
    return () => { alive = false }
  }, [])

  // Poll while signed in. Nightscout pushes over Socket.IO; Amplify Gen 3 documents no WebSocket, so poll.
  useEffect(() => {
    if (phase !== 'signed-in') return
    load().catch((e) => setMsg(String(e)))
    const id = setInterval(() => load().catch(() => {}), POLL_MS)
    const tick = setInterval(() => setNow(Date.now()), 15_000)
    return () => { clearInterval(id); clearInterval(tick) }
  }, [phase, load])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true); setMsg('')
    try {
      const b = backend()
      const res = await b.auth.signIn.email({ email, password })
      if (res.error) {
        // Trust the session, not the error text: older SDK builds report a missing session header
        // even though the cookie session works. Only fail if there is really no session.
        const { data } = await b.auth.getSession()
        if (data?.session) { setPassword(''); setPhase('signed-in') } else setMsg(friendly(res.error))
      } else { setPassword(''); setPhase('signed-in') }
    } catch (err) {
      setMsg('Could not reach the backend. Check your connection and try again.')
      console.error(err)
    } finally { setBusy(false) }
  }

  async function signOut() {
    await backend().auth.signOut().catch(() => {})
    setRows([]); setBridge(null); setLoadedOnce(false); setPhase('signed-out')
  }

  const visible = useMemo(() => rows.filter((r) => r.date_ms >= now - hours * 3600 * 1000 && r.sgv != null), [rows, hours, now])
  const last = rows.length ? rows[rows.length - 1] : null
  const prev = rows.length > 1 ? rows[rows.length - 2] : null
  const stale = last ? now - last.date_ms > STALE_AFTER_MS : false
  const lv = last?.sgv != null ? level(last.sgv) : null
  const feed = bridgeLine(bridge, now)

  if (phase === 'loading') return <main><p className="muted">Loading…</p></main>

  return (
    <main>
      <div className="top">
        <h1>Nightscout on Amplify Gen 3</h1>
        {phase === 'signed-in' && <button className="ghost" onClick={signOut}>Sign out</button>}
      </div>

      {phase === 'signed-out' && (
        <div className="card">
          <form onSubmit={submit}>
            <label>Email<input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>Password<input type="password" autoComplete="current-password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <div className="row">
              <button type="submit" disabled={busy}>Sign in</button>
            </div>
          </form>
          <p className="muted">Private site. Accounts are created by the owner; there is no sign-up.</p>
        </div>
      )}

      {phase === 'signed-in' && (
        <>
          {!stale && lv === 'urgent-low' && <div className="banner urgent" role="alert">Urgent low</div>}
          {!stale && lv === 'urgent-high' && <div className="banner urgent" role="alert">Urgent high</div>}
          {stale && <div className="banner warn" role="status">Stale data: no reading for {ageLabel(now, last!.date_ms).replace(' ago', '')}</div>}
          {feed.warn && <div className="banner warn" role="status">{feed.text}</div>}

          <div className="card" aria-live="polite">
            {last?.sgv != null ? (
              <>
                <div className="now">
                  <span className={`bg ${stale ? 'stale' : lv}`} aria-label={stale ? `Old reading, ${toMmol(last.sgv).toFixed(1)} millimoles per litre, ${ageLabel(now, last.date_ms)}` : undefined}>{toMmol(last.sgv).toFixed(1)}</span>
                  {!stale && <span className={`arrow ${lv}`} aria-label={last.direction ?? 'no trend'}>{arrow(last.direction)}</span>}
                  <span className="muted">mmol/L</span>
                </div>
                <div className="meta muted">
                  <span>{ageLabel(now, last.date_ms)}</span>
                  {prev?.sgv != null && last.sgv != null && <span>Δ {(toMmol(last.sgv) - toMmol(prev.sgv) >= 0 ? '+' : '') + (toMmol(last.sgv) - toMmol(prev.sgv)).toFixed(1)}</span>}
                  <span className="mono">Data API {apiMs ?? '–'} ms</span>
                </div>
              </>
            ) : loadedOnce ? (
              <p className="muted">No readings yet. {feed.text}. If this account was just created, the owner must add it to the viewer allowlist.</p>
            ) : <p className="muted">Loading readings…</p>}
          </div>

          <div className="card">
            <div className="row ranges" role="group" aria-label="Chart range">
              {RANGES.map((h) => <button key={h} className="ghost" aria-pressed={hours === h} onClick={() => setHours(h)}>{h} h</button>)}
            </div>
            <Chart rows={visible} now={now} hours={hours} />
          </div>
        </>
      )}

      {msg && <p role="alert" className="muted">{msg}</p>}
      <p className="muted footer">
        {phase === 'signed-in' && !feed.warn ? `${feed.text}. ` : ''}Not for medical decisions. Polls every {POLL_MS / 1000} s.
      </p>
    </main>
  )
}

function Chart({ rows, now, hours }: { rows: Row[]; now: number; hours: number }) {
  const W = 800, H = 280, L = 40, R = 12, T = 12, B = 26
  const lo = 2, hi = 16 // mmol/L axis
  const x = (ms: number) => L + ((ms - (now - hours * 3600 * 1000)) / (hours * 3600 * 1000)) * (W - L - R)
  const y = (mmol: number) => T + (1 - (Math.min(hi, Math.max(lo, mmol)) - lo) / (hi - lo)) * (H - T - B)
  const lowY = y(toMmol(THRESHOLDS.low)), highY = y(toMmol(THRESHOLDS.high))
  const ticks = [3, 6, 9, 12, 15]
  const stepH = hours <= 6 ? 1 : hours <= 12 ? 2 : 4
  const hourMarks: number[] = []
  for (let t = Math.ceil((now - hours * 3600e3) / (stepH * 3600e3)) * stepH * 3600e3; t <= now; t += stepH * 3600e3) hourMarks.push(t)
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Glucose over the last ${hours} hours`}>
      <rect x={L} y={highY} width={W - L - R} height={lowY - highY} fill="#4ade8014" />
      {ticks.map((t) => <g key={t}><line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="#2a2f3a" /><text x={L - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="#98a0b3">{t}</text></g>)}
      {hourMarks.map((t) => <text key={t} x={x(t)} y={H - 8} textAnchor="middle" fontSize="11" fill="#98a0b3">{new Date(t).toLocaleTimeString([], { hour: 'numeric' })}</text>)}
      {rows.map((r) => {
        const m = toMmol(r.sgv as number)
        const c = level(r.sgv as number)
        const fill = c === 'in-range' ? '#4ade80' : c.startsWith('urgent') ? '#ff4d6d' : '#facc15'
        return <circle key={r.date_ms} cx={x(r.date_ms)} cy={y(m)} r={hours <= 6 ? 3 : 2} fill={fill} />
      })}
    </svg>
  )
}
