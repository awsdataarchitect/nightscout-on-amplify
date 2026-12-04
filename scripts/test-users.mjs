// Throwaway users for the privilege tests (rls-check.mjs, e2e.mjs, probes). They exist only while you test.
//
//   node scripts/test-users.mjs create     makes a viewer (on the allowlist) and an outsider (signed in, not on it), writes .secrets/test-users.json
//   node scripts/test-users.mjs delete     deletes both users, removes the allowlist row and the file
//
// Passwords are random, written only to .secrets/test-users.json (mode 0600) and never printed.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { amp, clean } from './lib/amplify.mjs'
import { liveCloud } from './lib/live.mjs'

const mode = process.argv[2]
if (!['create', 'delete'].includes(mode)) { console.error('usage: node scripts/test-users.mjs create|delete'); process.exit(2) }
const L = liveCloud()
const FILE = '.secrets/test-users.json'
const die = (m) => { console.error(`error: ${m}`); process.exit(1) }
const idOf = (email) => /^Id:\s*(\S+)/m.exec(clean(amp(L.region, ['backend', 'user', 'get', '--app', L.app, '--email', email, '--env', L.env]).stdout))?.[1]

const { createClient } = await import('@aws-amplifygen3/backend-client-js')
const { fromNodeProviderChain } = await import('@aws-sdk/credential-providers')
const db = createClient(L.backendUrl, L.publishableKey, { awsCredentialsProvider: fromNodeProviderChain() })

if (mode === 'create') {
  if (existsSync(FILE)) die(`${FILE} already exists: run \`node scripts/test-users.mjs delete\` first`)
  const tag = randomBytes(3).toString('hex')
  const make = (role) => {
    const email = `${role}-${tag}@nightscout-test.example.com`
    const password = randomBytes(18).toString('base64url')
    const r = amp(L.region, ['backend', 'user', 'create', '--app', L.app, '--email', email, '--email-verified', '--env', L.env], { input: `${password}\n` })
    if (r.status !== 0) die(`could not create the ${role}: ${clean(r.stderr || r.stdout).slice(-200)}`)
    return { email, password }
  }
  const viewer = make('viewer'), outsider = make('outsider')
  const id = idOf(viewer.email)
  if (!id) die('could not read the viewer id')
  const { error } = await db.from('viewers').upsert({ user_id: id, label: 'test viewer (test-users.mjs)' }, { onConflict: 'user_id' })
  if (error) die(`allowlist failed: ${error.code}`)
  writeFileSync(FILE, JSON.stringify({ viewerEmail: viewer.email, viewerPassword: viewer.password, outsiderEmail: outsider.email, outsiderPassword: outsider.password, viewerId: id }, null, 2), { mode: 0o600 })
  console.log(`created a viewer and an outsider in ${L.app} (${L.env}); credentials are in ${FILE}`)
} else {
  if (!existsSync(FILE)) die(`${FILE} not found: nothing to delete`)
  const c = JSON.parse(readFileSync(FILE, 'utf8'))
  if (c.viewerId) await db.from('viewers').delete().eq('user_id', c.viewerId)
  for (const email of [c.viewerEmail, c.outsiderEmail]) {
    const r = amp(L.region, ['backend', 'user', 'delete', '--app', L.app, '--email', email, '--env', L.env, '--yes'])
    if (r.status !== 0) console.error(`could not delete ${email}: ${clean(r.stderr || r.stdout).slice(-160)}`)
  }
  rmSync(FILE)
  console.log('deleted both test users, their allowlist row and the credentials file')
}
