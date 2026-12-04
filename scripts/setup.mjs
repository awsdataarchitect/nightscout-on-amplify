// One command to get a private Nightscout-compatible follower running on AWS Amplify (Gen 3), with or without a live Dexcom Share feed.
// No Docker, no EC2, no MongoDB. Needs: Node 22.12+, pnpm, AWS CLI v2 2.43.0 or later (it provides `aws amplifygen3`), AWS credentials.
//
//   node scripts/setup.mjs --owner you@example.com --dexcom-user NAME --dexcom-server US|EU|JP [--app NAME] [--region R]   dry run: prints the plan
//   node scripts/setup.mjs ... --go                                                                                       does it
//   node scripts/setup.mjs --owner you@example.com --no-dexcom --go                                                       uploader-only (xDrip+, Loop): no Dexcom login at all
//
// Secrets are never taken as arguments and never printed. The Dexcom password and the owner's dashboard password come from a hidden
// prompt, or from DEXCOM_PASSWORD and OWNER_PASSWORD for CI. The Dexcom password is stored as a secret variable (its value can't be read back).
// Steps run in order and stop at the first failure. Running it again is safe.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, chmodSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { amp, appExists, backendInfo, clean, cliReady, resolveRegion } from './lib/amplify.mjs'

const args = process.argv.slice(2)
const flag = (n) => args.includes(`--${n}`)
const val = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined }
const owner = val('owner')
const noDexcom = flag('no-dexcom')
const dexUser = val('dexcom-user')
const dexServer = (val('dexcom-server') ?? '').toUpperCase()
const go = flag('go')
const die = (m) => { console.error(`error: ${m}`); process.exit(1) }

const currentName = existsSync('amplify.jsonc') ? /"name"\s*:\s*"([^"]+)"/.exec(readFileSync('amplify.jsonc', 'utf8'))?.[1] : undefined
const appName = val('app') ?? currentName ?? 'nightscout'

if (!owner || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(owner)) die('--owner must be an email address')
if (!/^[a-z][a-z0-9-]{1,38}$/.test(appName)) die('--app must be lowercase letters, digits and hyphens, starting with a letter')
if (!noDexcom) {
  if (!dexUser) die('--dexcom-user is required (your Dexcom account name), or pass --no-dexcom')
  if (!['US', 'EU', 'JP'].includes(dexServer)) die('--dexcom-server must be US, EU or JP')
}
// These checks run before anything is created in the cloud. Step 5 needs the installed packages, and without them the app
// would already be deployed when the script stopped.
if (!existsSync('amplify.jsonc')) die('amplify.jsonc not found: run this from the project folder (the one that contains amplify.jsonc)')
if (!existsSync('node_modules/@aws-amplifygen3/backend-client-js')) die('dependencies are not installed: run `pnpm install` in this folder first')
let region
try { region = resolveRegion(val('region')) } catch (e) { die(e.message) }

const ask = (q) => new Promise((res) => {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
  rl._writeToOutput = (s) => { if (s.startsWith(q)) process.stderr.write(s); else if (/[\r\n]/.test(s)) process.stderr.write('\n') }
  rl.question(q, (a) => { rl.close(); res(a) })
})

const vars = noDexcom ? 'NS_API_SECRET (random, 48 chars)' : 'NS_API_SECRET (random, 48 chars), BRIDGE_USER_NAME, BRIDGE_SERVER, and BRIDGE_PASSWORD as a secret'
const plan = [
  currentName && currentName !== appName ? `rename the app in amplify.jsonc from "${currentName}" to "${appName}"` : `keep the app name "${appName}" in amplify.jsonc`,
  `create the cloud app "${appName}" in ${region} (skipped if it already exists)`,
  `upload variables to the preview environment: ${vars}`,
  'deploy (the first deploy creates the managed backend and applies the migrations)',
  `create the sign-in user ${owner} and put it on the viewer allowlist (no Docker: the Data API with your AWS credentials)`,
  noDexcom ? 'check that the Nightscout API answers (no Dexcom feed was configured)' : 'trigger one sync and check that a reading under 15 minutes old arrived',
]
console.log(go ? 'Running:' : 'DRY RUN. Nothing will be changed. Add --go to run these steps:')
plan.forEach((p, i) => console.log(`  ${i + 1}. ${p}`))
if (!go) process.exit(0)

if (!cliReady()) die('the AWS CLI is too old or missing: scripts need AWS CLI v2 2.43.0 or later (`aws --version`; `aws amplifygen3 help` and `aws amplifygen3-api help` must both work)')

const dexPass = noDexcom ? '' : (process.env.DEXCOM_PASSWORD ?? (await ask('Dexcom password (hidden): ')))
const ownerPass = process.env.OWNER_PASSWORD ?? (await ask('Dashboard password for the owner account (hidden, 8+ chars): '))
if (!noDexcom && !dexPass) die('empty Dexcom password')
if (!ownerPass || ownerPass.length < 8) die('the dashboard password needs at least 8 characters')
const apiSecret = randomBytes(24).toString('hex')

// A backend address has no Region in it, so the SDK signs for AWS_REGION (documented). Set it to the app's Region for the whole run.
process.env.AWS_REGION = region

// 1. Rename the app in amplify.jsonc when --app differs.
if (currentName && currentName !== appName) {
  writeFileSync('amplify.jsonc', readFileSync('amplify.jsonc', 'utf8').split(currentName).join(appName))
}

// 2. Create the cloud app unless it exists.
if (!appExists(region, appName)) {
  const r = amp(region, ['create', '--name', appName])
  if (r.status !== 0) die(`create failed:\n${clean(r.stderr || r.stdout).slice(-600)}`)
}

// 3. Variables, through a 0600 temp file that is removed afterwards. BRIDGE_PASSWORD is a secret: it can't be read back.
const dir = mkdtempSync(join(tmpdir(), 'ns-setup-'))
try {
  const f = join(dir, 'vars.env')
  const lines = [`NS_API_SECRET=${apiSecret}`]
  if (!noDexcom) lines.push(`BRIDGE_USER_NAME=${dexUser}`, `BRIDGE_PASSWORD=${dexPass}`, `BRIDGE_SERVER=${dexServer}`)
  writeFileSync(f, lines.join('\n') + '\n', { mode: 0o600 })
  chmodSync(f, 0o600)
  // Both are stored as secrets: `aws amplifygen3 var get` and `var list` mask them, and the console never shows them.
  const secrets = noDexcom ? 'NS_API_SECRET' : 'NS_API_SECRET,BRIDGE_PASSWORD'
  const r = amp(region, ['var', 'upload', f, '--app', appName, '--env', 'preview', '--secrets', secrets, '--scope', 'ALL'])
  if (r.status !== 0) die('variable upload failed (output withheld because it may contain values)')
} finally { rmSync(dir, { recursive: true, force: true }) }

// 4. Deploy.
let appUrl
{
  const r = amp(region, ['deploy', '--app', appName, '--env', 'preview'])
  const out = clean(r.stdout + r.stderr)
  if (r.status !== 0) die(`deploy failed:\n${out.replace(/(BRIDGE_\w+|NS_API_SECRET)=\S+/g, '$1=***').slice(-800)}`)
  appUrl = /https:\/\/\S+\.amplify\.app/.exec(out)?.[0]
  if (!appUrl) die('deploy finished but no URL was reported')
}

// 5. Owner user and allowlist. The backend URL and the publishable key (public by design: it grants only the anonymous role) come from the API.
{
  const c = amp(region, ['backend', 'user', 'create', '--app', appName, '--email', owner, '--email-verified', '--env', 'preview'], { input: `${ownerPass}\n` })
  if (c.status !== 0 && !/taken|exists|already/i.test(clean(c.stderr + c.stdout))) die(`user create failed:\n${clean(c.stderr || c.stdout).slice(-400)}`)
  const g = amp(region, ['backend', 'user', 'get', '--app', appName, '--email', owner, '--env', 'preview'])
  const id = /^Id:\s*(\S+)/m.exec(clean(g.stdout))?.[1]
  if (!id) die('could not read the new user id')
  const be = backendInfo(region, appName, 'preview')
  if (be.error) die(be.error)
  const { createClient } = await import('@aws-amplifygen3/backend-client-js')
  const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers')
  const db = createClient(be.url, be.publishableKey, { awsCredentialsProvider: fromNodeProviderChain() })
  const { error } = await db.from('viewers').upsert({ user_id: id, label: 'owner account' }, { onConflict: 'user_id' })
  if (error) die(`allowlist failed: ${error.code}`)
}

// 6. Check.
const sha1 = createHash('sha1').update(apiSecret).digest('hex')
if (!noDexcom) {
  const r = await fetch(`${appUrl}/api/bridge/sync`, { method: 'POST', headers: { 'user-agent': 'setup/1.0' } }).catch(() => null)
  console.log(`first sync: ${r ? (await r.text()).slice(0, 60) : 'no answer'}`)
  const c = await fetch(`${appUrl}/api/v1/entries/current`, { headers: { 'api-secret': sha1 } }).then((x) => x.json()).catch(() => null)
  const age = c?.[0] ? (Date.now() - c[0].date) / 60000 : null
  console.log(age !== null && age <= 15 ? `fresh reading, ${age.toFixed(1)} min old` : 'no fresh reading yet: open the dashboard and check again in a minute')
} else {
  const s = await fetch(`${appUrl}/api/v1/status.json`, { headers: { 'user-agent': 'setup/1.0' } }).then((x) => x.status).catch(() => null)
  console.log(`status.json answered HTTP ${s}`)
}
mkdirSync('.secrets', { recursive: true })
writeFileSync('.secrets/api-secret.txt', `${apiSecret}\n`, { mode: 0o600 })
console.log(`\nOpen ${appUrl} and sign in as ${owner}.`)
console.log('The Nightscout API secret for uploaders and followers is in .secrets/api-secret.txt (not printed).')
