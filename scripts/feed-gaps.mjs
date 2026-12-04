// Read-only. How complete is the stored Dexcom feed? Counts the readings of the last N hours and the gaps between them.
//
//   node scripts/feed-gaps.mjs [hours] [--app NAME] [--env preview] [--region R]        hours: 1 to 72, default 24
//
// Needs the AWS CLI v2 (2.43.0 or later, which has `aws amplifygen3`) and AWS credentials for the account that owns the app, and `pnpm install` to have run.
// Prints counts and times only. It never prints a glucose value, a secret or the CLI's raw output.
import { existsSync, readFileSync } from 'node:fs'
import { backendInfo, cliReady, resolveRegion } from './lib/amplify.mjs'

const args = process.argv.slice(2)
const val = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined }
const hours = Number(args.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 24)
const die = (m) => { console.error(`error: ${m}`); process.exit(1) }
if (!(hours >= 1 && hours <= 72)) die('hours must be between 1 and 72 (the Data API returns at most 1000 rows)')

const currentName = existsSync('amplify.jsonc') ? /"name"\s*:\s*"([^"]+)"/.exec(readFileSync('amplify.jsonc', 'utf8'))?.[1] : undefined
const app = val('app') ?? currentName
const env = val('env') ?? 'preview'
if (!app) die('no app name: run this in the project folder or pass --app NAME')
if (!cliReady()) die('the AWS CLI is too old or missing: scripts need AWS CLI v2 2.43.0 or later (`aws --version`; `aws amplifygen3 help` and `aws amplifygen3-api help` must both work)')

let region
try { region = resolveRegion(val('region')) } catch (e) { die(e.message) }
// A backend address has no Region in it, so the SDK signs for AWS_REGION. Use the app's Region, not the shell's default.
process.env.AWS_REGION = region
const be = backendInfo(region, app, env)
if (be.error) die(be.error)
const backendUrl = be.url
const pk = be.publishableKey

const { createClient } = await import('@aws-amplifygen3/backend-client-js')
const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers')
const db = createClient(backendUrl, pk, { awsCredentialsProvider: fromNodeProviderChain() })

const now = Date.now()
const since = now - hours * 3600e3
const { data, error } = await db.from('entries').select('date_ms').eq('type', 'sgv').gte('date_ms', since).order('date_ms', { ascending: true })
if (error) die(`read failed: ${error.code ?? 'unknown'}`)
const t = (data ?? []).map((r) => Number(r.date_ms))
const iso = (ms) => new Date(ms).toISOString()
console.log(`app ${app}, env ${env}, window: last ${hours} h (since ${iso(since)}, all times UTC)`)
console.log(`readings: ${t.length}${t.length >= 1000 ? '  (hit the 1000-row cap: use fewer hours)' : ''}`)
if (t.length < 2) process.exit(0)
console.log(`first: ${iso(t[0])}   last: ${iso(t[t.length - 1])}   newest is ${((now - t[t.length - 1]) / 60000).toFixed(1)} min old`)

const gaps = []
for (let i = 1; i < t.length; i++) gaps.push({ s: (t[i] - t[i - 1]) / 1000, at: t[i - 1] })
// Dexcom's reading times drift by a few seconds, so "every 5 minutes" means 4.5 to 5.5 minutes. A hole is a gap over 7.5 minutes (a missed reading or more).
const normal = gaps.filter((g) => g.s >= 270 && g.s <= 330).length
const odd = gaps.filter((g) => g.s < 270 || (g.s > 330 && g.s <= 450)).length
const holes = gaps.filter((g) => g.s > 450).sort((a, b) => b.s - a.s)
console.log(`gaps between consecutive readings: ${gaps.length}`)
console.log(`  normal (4.5 to 5.5 min): ${normal}   odd (under 4.5, or 5.5 to 7.5): ${odd}   holes (over 7.5 min): ${holes.length}`)
for (const g of holes.slice(0, 8)) console.log(`  hole: ${(g.s / 60).toFixed(1)} min after ${iso(g.at)}`)
