// What the test and probe scripts need to talk to YOUR deployed app: its addresses, its publishable key, the API secret that
// setup.mjs saved, and (for the privilege tests) the throwaway users that test-users.mjs creates. Nothing here is hard-coded and
// nothing is printed. The app is found through the AWS CLI, in the Region from --region, AWS_REGION, AWS_DEFAULT_REGION or `aws configure`.
import { existsSync, readFileSync } from 'node:fs'
import { backendInfo, envUrl, cliReady, resolveRegion } from './amplify.mjs'

const fail = (m) => { console.error(`error: ${m}`); process.exit(2) }

export function appNameFromConfig() {
  return existsSync('amplify.jsonc') ? /"name"\s*:\s*"([^"]+)"/.exec(readFileSync('amplify.jsonc', 'utf8'))?.[1] : undefined
}

/** { app, env, region, previewUrl, backendUrl, publishableKey, branchArn } for the deployed environment. Exits with a plain message when it can't. */
export function liveCloud({ app = process.env.NS_APP ?? appNameFromConfig(), env = process.env.NS_ENV ?? 'preview', region } = {}) {
  if (!app) fail('no app name: run this in the project folder, or set NS_APP')
  if (!cliReady()) fail('the AWS CLI is too old or missing: scripts need AWS CLI v2 2.43.0 or later (`aws --version`; `aws amplifygen3 help` and `aws amplifygen3-api help` must both work)')
  let r
  try { r = resolveRegion(region) } catch (e) { fail(e.message) }
  // A backend address has no Region in it, so the SDK signs for AWS_REGION (documented). Use the app's Region.
  process.env.AWS_REGION = r
  const be = backendInfo(r, app, env)
  if (be.error) fail(be.error)
  const previewUrl = envUrl(r, app, env)
  if (!previewUrl) fail('this environment has no URL yet: deploy first')
  return { app, env, region: r, previewUrl, backendUrl: be.url, publishableKey: be.publishableKey, branchArn: be.branchArn }
}

/** { apiSecret, viewerEmail, viewerPassword, outsiderEmail, outsiderPassword }. The users come from `node scripts/test-users.mjs create`. */
export function loadCreds({ needUsers = true } = {}) {
  if (!existsSync('.secrets/api-secret.txt')) fail('.secrets/api-secret.txt is missing: run `node scripts/setup.mjs ... --go` first (it writes the API secret there)')
  const out = { apiSecret: readFileSync('.secrets/api-secret.txt', 'utf8').trim() }
  if (needUsers) {
    if (!existsSync('.secrets/test-users.json')) fail('no test users: run `node scripts/test-users.mjs create` first (and `delete` when you are done)')
    Object.assign(out, JSON.parse(readFileSync('.secrets/test-users.json', 'utf8')))
  }
  return out
}
