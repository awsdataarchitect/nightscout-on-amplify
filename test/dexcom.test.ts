import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  shareBase, classifyError, parseShareDate, directionFromTrend, toShareEntries, DexcomError, DIRECTIONS,
} from '../lib/dexcom.ts'

const NOW = Date.parse('2026-11-10T16:00:00Z')

test('shareBase maps Nightscout BRIDGE_SERVER values and refuses unknown hosts', () => {
  assert.equal(shareBase(undefined), 'https://share2.dexcom.com/ShareWebServices/Services/')
  assert.equal(shareBase(''), 'https://share2.dexcom.com/ShareWebServices/Services/')
  assert.equal(shareBase('US'), 'https://share2.dexcom.com/ShareWebServices/Services/')
  assert.equal(shareBase('EU'), 'https://shareous1.dexcom.com/ShareWebServices/Services/')
  assert.equal(shareBase(' eu '), 'https://shareous1.dexcom.com/ShareWebServices/Services/')
  assert.equal(shareBase('JP'), 'https://share.dexcom.jp/ShareWebServices/Services/')
  assert.equal(shareBase('shareous1.dexcom.com'), 'https://shareous1.dexcom.com/ShareWebServices/Services/')
  for (const bad of ['evil.example.com', 'dexcom.com.evil.net', 'https://share2.dexcom.com', 'share2.dexcom.com/x', 'localhost']) {
    assert.throws(() => shareBase(bad), (e: unknown) => e instanceof DexcomError && e.code === 'BadServerSetting', bad)
  }
})

test('parseShareDate reads the instant and ignores the display offset', () => {
  assert.equal(parseShareDate('/Date(1426292016000)/'), 1426292016000)
  assert.equal(parseShareDate('/Date(1426292016000-0700)/'), 1426292016000)
  assert.equal(parseShareDate('Date(1426292016000+0100)'), 1426292016000)
  assert.equal(parseShareDate('/Date(abc)/'), null)
  assert.equal(parseShareDate(12345), null)
  assert.equal(parseShareDate(undefined), null)
})

test('directionFromTrend accepts numbers, names and spaced names', () => {
  assert.equal(directionFromTrend(4), 'Flat')
  assert.equal(directionFromTrend('4'), 'Flat')
  assert.equal(directionFromTrend('Flat'), 'Flat')
  assert.equal(directionFromTrend('FortyFiveUp'), 'FortyFiveUp')
  assert.equal(directionFromTrend('DoubleDown'), 'DoubleDown')
  assert.equal(directionFromTrend('NotComputable'), 'NOT COMPUTABLE')
  assert.equal(directionFromTrend('NOT COMPUTABLE'), 'NOT COMPUTABLE')
  assert.equal(directionFromTrend('RateOutOfRange'), 'RATE OUT OF RANGE')
  assert.equal(directionFromTrend('None'), 'NONE')
  assert.equal(directionFromTrend(null), 'NONE')
  assert.equal(directionFromTrend(42), 'NONE')
  assert.equal(directionFromTrend('sideways'), 'NONE')
  assert.equal(DIRECTIONS.length, 10)
})

test('toShareEntries maps readings, drops bad ones, and dedupes by time', () => {
  const t = (offsetMin: number) => `/Date(${NOW - offsetMin * 60_000})/`
  const raw = [
    { WT: t(1), ST: t(1), DT: t(1), Value: 105, Trend: 'Flat' },
    { WT: t(6), Value: '112', Trend: 3 },
    { WT: t(11), Value: 0, Trend: 'Flat' },          // below range
    { WT: t(16), Value: 1001, Trend: 'Flat' },       // above range
    { WT: t(21), Value: 99.5, Trend: 'Flat' },       // not an integer
    { WT: `/Date(${NOW + 60 * 60_000})/`, Value: 100, Trend: 'Flat' },   // an hour in the future
    { WT: `/Date(${NOW - 72 * 3_600_000})/`, Value: 100, Trend: 'Flat' }, // three days old
    { WT: t(1), Value: 105, Trend: 'Flat' },         // duplicate time
    { Value: 100, Trend: 'Flat' },                   // no time
  ]
  const { entries, skipped } = toShareEntries(raw, NOW)
  assert.equal(entries.length, 2)
  assert.equal(skipped, 7)
  assert.deepEqual(entries.map((e) => e.sgv), [112, 105], 'sorted oldest first')
  assert.equal(entries[1].direction, 'Flat')
  assert.equal(entries[0].direction, 'FortyFiveUp')
  assert.equal(entries[1].device, 'share2')
  assert.equal(entries[1].type, 'sgv')
  assert.equal(entries[1].ts, new Date(NOW - 60_000).toISOString())
})

test('toShareEntries can read a different time field', () => {
  const raw = [{ WT: `/Date(${NOW - 60_000})/`, ST: `/Date(${NOW - 3_660_000})/`, Value: 100, Trend: 'Flat' }]
  assert.equal(toShareEntries(raw, NOW, 'WT').entries[0].date_ms, NOW - 60_000)
  assert.equal(toShareEntries(raw, NOW, 'ST').entries[0].date_ms, NOW - 3_660_000)
})

test('classifyError sorts Dexcom error codes into the kinds that decide retry behaviour', () => {
  const k = (status: number, body: unknown) => { const e = classifyError(status, body); return `${e.kind}:${e.code}` }
  assert.equal(k(500, { Code: 'AccountPasswordInvalid', Message: 'x' }), 'auth:AccountPasswordInvalid')
  assert.equal(k(500, { Code: 'SSO_AuthenticateMaxAttemptsExceeded', Message: 'x' }), 'lockout:SSO_AuthenticateMaxAttemptsExceeded')
  assert.equal(k(500, { Code: 'SessionIdNotFound' }), 'session:SessionIdNotFound')
  assert.equal(k(500, { Code: 'SessionNotValid' }), 'session:SessionNotValid')
  assert.equal(k(500, { Code: 'SSO_InternalError', Message: 'Cannot Authenticate by AccountName' }), 'auth:AccountPasswordInvalid')
  assert.equal(k(500, { Code: 'SSO_InternalError', Message: 'something else' }), 'transient:SSO_InternalError')
  assert.equal(k(400, { Code: 'InvalidArgument', Message: 'accountName' }), 'auth:InvalidArgument')
  assert.equal(k(503, null), 'transient:HTTP503')
  assert.equal(k(429, null), 'transient:HTTP429')
  assert.equal(k(404, 'not json'), 'transient:HTTP404')
})

test('error messages never contain the request body or credentials', () => {
  const e = classifyError(500, { Code: 'AccountPasswordInvalid', Message: 'password hunter2 for bob@example.com' })
  assert.ok(!e.message.includes('hunter2') && !e.message.includes('bob@example.com'))
})
