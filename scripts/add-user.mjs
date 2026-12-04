// Give another person (or yourself, on a second account) access to the dashboard, or take it away.
//
//   node scripts/add-user.mjs --email person@example.com             asks for their password (hidden, 8+ characters)
//   node scripts/add-user.mjs --email person@example.com --generate  makes a random password and saves it in .secrets/users/ (mode 0600)
//   node scripts/add-user.mjs --email person@example.com --remove    removes their access and deletes the account
//   options: [--app NAME] [--region R] [--env preview]
//
// Two things make someone a dashboard user, and the script does both:
//   1. a sign-in account in the app's backend (`aws amplifygen3 backend user create`), because public sign-up is closed;
//   2. a row in the `viewers` table, because row level security shows readings only to people on that list.
// An account without the row can sign in and sees nothing. Passwords are never taken as arguments and never printed.
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { amp, clean } from './lib/amplify.mjs'
import { liveCloud } from './lib/live.mjs'

const args = process.argv.slice(2)
const flag = (n) => args.includes(`--${n}`)
const val = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined }
const die = (m) => { console.error(`error: ${m}`); process.exit(1) }
const email = val('email')
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) die('--email must be an email address')

const L = liveCloud({ app: val('app'), env: val('env'), region: val('region') })
const idOf = () => /^Id:\s*(\S+)/m.exec(clean(amp(L.region, ['backend', 'user', 'get', '--app', L.app, '--email', email, '--env', L.env]).stdout))?.[1]
const { createClient } = await import('@aws-amplifygen3/backend-client-js')
const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers')
const db = createClient(L.backendUrl, L.publishableKey, { awsCredentialsProvider: fromNodeProviderChain() })

if (flag('remove')) {
  const id = idOf()
  if (!id) die(`no sign-in account for ${email} in ${L.app} (${L.env})`)
  const d = await db.from('viewers').delete().eq('user_id', id)
  if (d.error) die(`could not remove the allowlist row: ${d.error.code}`)
  const r = amp(L.region, ['backend', 'user', 'delete', '--app', L.app, '--email', email, '--env', L.env, '--yes'])
  if (r.status !== 0) die(`could not delete the account: ${clean(r.stderr || r.stdout).slice(-200)}`)
  console.log(`removed ${email}: off the allowlist and the account is deleted`)
  process.exit(0)
}

const ask = (q) => new Promise((res) => {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
  rl._writeToOutput = (s) => { if (s.startsWith(q)) process.stderr.write(s); else if (/[\r\n]/.test(s)) process.stderr.write('\n') }
  rl.question(q, (a) => { rl.close(); res(a) })
})
let password, saved
if (flag('generate')) {
  password = randomBytes(18).toString('base64url')
  mkdirSync('.secrets/users', { recursive: true })
  saved = `.secrets/users/${email.replace(/[^A-Za-z0-9@._-]/g, '_')}.txt`
  writeFileSync(saved, `${password}\n`, { mode: 0o600 })
  chmodSync(saved, 0o600)
} else {
  password = process.env.USER_PASSWORD ?? (await ask(`Password for ${email} (hidden, 8+ characters): `))
  if (!process.env.USER_PASSWORD && password !== (await ask('Again: '))) die('the two passwords differ')
}
if (!password || password.length < 8) die('the password needs at least 8 characters')

const c = amp(L.region, ['backend', 'user', 'create', '--app', L.app, '--email', email, '--email-verified', '--env', L.env], { input: `${password}\n` })
if (c.status !== 0 && !/taken|exists|already/i.test(clean(c.stderr + c.stdout))) die(`could not create the account: ${clean(c.stderr || c.stdout).slice(-300)}`)
const id = idOf()
if (!id) die('could not read the new account id')
const { error } = await db.from('viewers').upsert({ user_id: id, label: `added with add-user.mjs` }, { onConflict: 'user_id' })
if (error) die(`allowlist failed: ${error.code}`)
console.log(`${email} can now sign in at ${L.previewUrl}`)
if (saved) console.log(`The generated password is in ${saved} (not printed). Give it to them once, and ask them to keep it.`)
