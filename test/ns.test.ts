import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  toMmol, level, arrow, directionFromDelta, ageLabel, parseEntries, hexEqual, MAX_BATCH,
} from '../lib/ns.ts'

const NOW = Date.parse('2026-11-10T15:00:00Z')

test('toMmol matches Nightscout rounding to one decimal', () => {
  assert.equal(toMmol(100), 5.5)
  assert.equal(toMmol(180), 10)
  assert.equal(toMmol(54), 3)
  assert.equal(toMmol(260), 14.4)
})

test('level uses Nightscout default thresholds', () => {
  assert.equal(level(55), 'urgent-low')
  assert.equal(level(56), 'low')
  assert.equal(level(79), 'low')
  assert.equal(level(80), 'in-range')
  assert.equal(level(180), 'in-range')
  assert.equal(level(181), 'high')
  assert.equal(level(259), 'high')
  assert.equal(level(260), 'urgent-high')
})

test('arrow and directionFromDelta agree', () => {
  assert.equal(arrow('Flat'), '→')
  assert.equal(arrow('DoubleDown'), '⇊')
  assert.equal(arrow('NOT COMPUTABLE'), '–')
  assert.equal(arrow(null), '–')
  for (const [d, dir] of [[20, 'DoubleUp'], [12, 'SingleUp'], [6, 'FortyFiveUp'], [0, 'Flat'], [-6, 'FortyFiveDown'], [-12, 'SingleDown'], [-20, 'DoubleDown']] as const) {
    assert.equal(directionFromDelta(d), dir)
  }
})

test('ageLabel', () => {
  assert.equal(ageLabel(NOW, NOW - 10_000), 'just now')
  assert.equal(ageLabel(NOW, NOW - 5 * 60_000), '5 min ago')
  assert.equal(ageLabel(NOW, NOW - 125 * 60_000), '2 h 5 min ago')
})

test('parseEntries accepts an xDrip+ style array', () => {
  const body = [
    { type: 'sgv', sgv: 118, direction: 'Flat', device: 'xDrip-DexcomG6', dateString: '2026-11-10T14:55:00.000Z', date: NOW - 300_000 },
    { type: 'sgv', sgv: '121', direction: 'FortyFiveUp', device: 'xDrip-DexcomG6', date: String(NOW) },
  ]
  const { rows, errors } = parseEntries(body, NOW)
  assert.deepEqual(errors, [])
  assert.equal(rows.length, 2)
  assert.equal(rows[0].date_ms, NOW - 300_000)
  assert.equal(rows[1].sgv, 121)
  assert.equal(rows[1].ts, '2026-11-10T15:00:00.000Z')
})

test('parseEntries uses dateString when date is missing', () => {
  const { rows, errors } = parseEntries({ sgv: 100, dateString: '2026-11-10T14:00:00Z' }, NOW)
  assert.deepEqual(errors, [])
  assert.equal(rows[0].date_ms, Date.parse('2026-11-10T14:00:00Z'))
  assert.equal(rows[0].device, 'unknown')
})

test('parseEntries rejects bad input and reports which entry', () => {
  const cases: [unknown, RegExp][] = [
    [[{ sgv: 0, date: NOW }], /entry 0: sgv must be an integer 1-1000/],
    [[{ sgv: 1001, date: NOW }], /sgv must be/],
    [[{ sgv: 100.5, date: NOW }], /sgv must be/],
    [[{ sgv: 'abc', date: NOW }], /sgv must be/],
    [[{ sgv: 100 }], /missing or invalid date/],
    [[{ sgv: 100, date: 'not-a-date' }], /missing or invalid date/],
    [[{ sgv: 100, date: NOW + 3_600_000 }], /in the future/],
    [[{ sgv: 100, date: NOW - 400 * 24 * 3600 * 1000 }], /older than one year/],
    [[], /non-empty array/],
    ['text', /non-empty array/],
    [null, /non-empty array/],
  ]
  for (const [body, re] of cases) {
    const { rows, errors } = parseEntries(body, NOW)
    assert.equal(rows.length, 0, JSON.stringify(body))
    assert.match(errors.join(' | '), re, JSON.stringify(body))
  }
})

test('parseEntries keeps valid rows when one entry is bad', () => {
  const { rows, errors } = parseEntries([{ sgv: 100, date: NOW }, { sgv: 0, date: NOW }], NOW)
  assert.equal(rows.length, 1)
  assert.equal(errors.length, 1)
})

test('parseEntries caps the batch size', () => {
  const big = Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ sgv: 100, date: NOW - i * 1000 }))
  assert.match(parseEntries(big, NOW).errors[0], /at most 1000/)
  assert.equal(parseEntries(big.slice(0, MAX_BATCH), NOW).rows.length, MAX_BATCH)
})

test('non-sgv entries are stored without a value', () => {
  const { rows, errors } = parseEntries({ type: 'mbg', mbg: 120, date: NOW }, NOW)
  assert.deepEqual(errors, [])
  assert.equal(rows[0].sgv, null)
  assert.equal(rows[0].type, 'mbg')
})

test('entry type is limited to 32 letters, digits, underscore and hyphen', () => {
  for (const type of ['__proto__x'.repeat(5), 'a'.repeat(33), 'sgv;drop', 'a b', '../x', '<script>']) {
    const { rows, errors } = parseEntries({ type, sgv: 100, date: NOW }, NOW)
    assert.equal(rows.length, 0, type)
    assert.match(errors[0], /type must be 1-32/, type)
  }
  for (const type of ['sgv', 'mbg', 'cal', 'sensor-change', 'a'.repeat(32), '__proto__']) {
    const { errors } = parseEntries({ type, sgv: type === 'sgv' || type === '__proto__' ? 100 : undefined, date: NOW }, NOW)
    assert.deepEqual(errors, [], type)
  }
})

test('hexEqual compares the SHA-1 api-secret header', () => {
  const secret = createHash('sha1').update('example-secret-not-real').digest('hex')
  assert.equal(hexEqual(secret, secret), true)
  assert.equal(hexEqual(secret, secret.replace(/.$/, '0')), secret.endsWith('0'))
  assert.equal(hexEqual(secret, secret.slice(1)), false)
  assert.equal(hexEqual('', ''), true)
})
