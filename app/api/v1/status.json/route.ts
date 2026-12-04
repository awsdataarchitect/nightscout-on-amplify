import { json } from '../../../../lib/server'

// Public and minimal on purpose: it tells an uploader the API is up, and nothing about the data.
export async function GET() {
  return json({
    status: 'ok',
    name: process.env.AMPLIFY_PROJECT_NAME ?? 'nightscout',
    version: '0.1.0',
    serverTime: new Date().toISOString(),
    apiEnabled: true,
    settings: { units: 'mmol', thresholds: { bgHigh: 260, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 } },
  })
}
