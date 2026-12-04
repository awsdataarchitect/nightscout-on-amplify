// Server-only. Never import this from a client component.
import { createHash } from 'node:crypto'
import { createClientFromEnv } from '@aws-amplifygen3/backend-client-js'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import { hexEqual } from './ns'
import type { Database } from './database.types'

// Path A: Data API signed with the app's AWS credentials (SigV4). The signature makes the caller
// `service_role`, so row level security is bypassed. Use only on the server.
let admin: ReturnType<typeof createClientFromEnv<Database>> | null = null
export function adminBackend() {
  if (!admin) admin = createClientFromEnv<Database>({ awsCredentialsProvider: fromNodeProviderChain() })
  return admin
}

// Nightscout clients send the SHA-1 hex digest of API_SECRET in the api-secret header.
// SHA-1 is the Nightscout wire contract (xDrip+, Loop, AAPS and followers all hash this way), so it
// cannot be swapped for SHA-256 without breaking every uploader. It is used only as an equality token
// here; the secret itself must still be long and random.
// The server refuses every request when NS_API_SECRET is unset or shorter than 12 characters
// (Nightscout enforces the same minimum).
export function checkApiSecret(req: Request): boolean {
  const secret = process.env.NS_API_SECRET
  if (!secret || secret.length < 12) return false
  const expected = createHash('sha1').update(secret).digest('hex')
  return hexEqual((req.headers.get('api-secret') ?? '').toLowerCase(), expected)
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}

export const unauthorized = () => json({ status: 401, message: 'Unauthorized', description: 'api-secret header missing or wrong' }, 401)

// Nightscout field names for an entries row.
export function toNightscout(r: { id?: number; date_ms: number; ts: string; type: string; sgv: number | null; direction: string | null; device: string }) {
  return { _id: r.id != null ? String(r.id) : undefined, type: r.type, sgv: r.sgv, direction: r.direction, device: r.device, date: r.date_ms, dateString: r.ts }
}
