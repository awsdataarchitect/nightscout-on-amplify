// Shared by setup.mjs and feed-gaps.mjs. Uses only the public AWS CLI v2 (2.43.0 or later), which provides `aws amplifygen3`.
//
// Why two command groups: the high-level `aws amplifygen3 ...` commands print text and ignore `--output json`, so scripts read
// structured data (app, branch, backend URL, publishable key) from the raw API commands, `aws amplifygen3-api ...`, which print JSON.
// Nothing here prints a raw CLI answer: some of them carry variable values.
import { spawnSync } from 'node:child_process'

export const clean = (s) => String(s ?? '').replace(/.\x08/g, '')

/** Runs `aws <args>`. Output is captured and returned, never echoed. */
export function aws(args, { input } = {}) {
  return spawnSync('aws', args, {
    encoding: 'utf8',
    input,
    stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['inherit', 'pipe', 'pipe'],
  })
}

/** True when the installed AWS CLI has both command groups these scripts use: `amplifygen3` and the raw `amplifygen3-api` (AWS CLI 2.43.0 or later). */
export function cliReady() {
  const a = aws(['amplifygen3', 'help'])
  const b = aws(['amplifygen3-api', 'help'])
  return a.status === 0 && /amplifygen3/i.test(clean(a.stdout)) && b.status === 0
}

/** The Region to use: an explicit value, then AWS_REGION, AWS_DEFAULT_REGION, then the AWS CLI's configured region. */
export function resolveRegion(explicit) {
  const r = explicit || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || clean(aws(['configure', 'get', 'region']).stdout).trim()
  if (!r) throw new Error('no AWS Region: pass --region, set AWS_REGION, or run `aws configure set region <region>`')
  return r
}

/** `aws amplifygen3 <args> --region R` (text output). */
export const amp = (region, args, opts) => aws(['amplifygen3', ...args, '--region', region], opts)

/** `aws amplifygen3-api <operation> <params> --region R`, parsed from JSON. Returns { ok, data } or { ok: false, error }. */
export function api(region, operation, params = []) {
  const r = aws(['amplifygen3-api', operation, ...params, '--region', region, '--output', 'json'])
  if (r.status !== 0) return { ok: false, error: clean(r.stderr).trim().split('\n').pop()?.slice(0, 240) || 'command failed' }
  try { return { ok: true, data: JSON.parse(clean(r.stdout)) } } catch { return { ok: false, error: 'unreadable CLI output (withheld)' } }
}

export const appExists = (region, app) => api(region, 'get-app', ['--app-name', app]).ok

/** The environment's stable address, such as https://preview-xxxx--my-app.amplify.app, or undefined. */
export function envUrl(region, app, env) {
  const r = api(region, 'list-aliases', ['--app-name', app, '--environment-name', env])
  return r.ok ? r.data.Aliases?.find((a) => a.Type === 'ENVIRONMENT')?.Url : undefined
}

/**
 * The backend of an environment: its URL and its publishable key (public by design: it grants only the anonymous role).
 * Returns { url, publishableKey, branchArn } or { error }.
 */
export function backendInfo(region, app, env) {
  const base = ['--app-name', app, '--environment-name', env]
  const list = api(region, 'list-branches', base)
  if (!list.ok) return { error: `could not read "${app}" (${env}) in ${region}: ${list.error}. If the app is in another Region, pass --region.` }
  const branch = list.data.Branches?.[0]
  if (!branch) return { error: 'this environment has no backend branch yet: deploy first' }
  const got = api(region, 'get-branch', [...base, '--branch-name', branch.BranchName])
  const url = got.ok ? got.data.Backend?.Url : undefined
  if (!url) return { error: 'this environment has no backend URL yet: deploy first' }
  const keys = api(region, 'list-api-keys', ['--branch-arn', branch.BranchArn])
  const keyId = keys.ok ? keys.data.ApiKeys?.find((k) => k.Status === 'ACTIVE')?.ApiKeyId : undefined
  if (!keyId) return { error: 'could not find an active publishable key for the backend' }
  const key = api(region, 'get-api-key', ['--branch-arn', branch.BranchArn, '--api-key-id', keyId])
  const publishableKey = key.ok ? key.data.ApiKey : undefined
  if (!publishableKey) return { error: 'could not read the publishable key' }
  return { url, publishableKey, branchArn: branch.BranchArn }
}
