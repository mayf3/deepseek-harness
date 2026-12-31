/** Keyless repository checks. The paired runtime tests additionally require Core. */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { verifyAttempts } from './evidence.mjs'
import { digest, encode } from './wire.mjs'
import { installedHarness } from './installation.mjs'
import { census, sourceInventory } from './surface.mjs'

test('current private sources and installed package set agree with the reviewed inventory', () => {
  const review = JSON.parse(readFileSync(new URL('./surface.json', import.meta.url)))
  assert.match(review.reason, /CTR-DSH-014/)
  assert.deepEqual(sourceInventory(), review.sources)
})

test('a new sender, modified adapter and missing source each change the inventory', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wti-census-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const adapter = join(dir, 'adapter.ts')
  const added = join(dir, 'unrelated.ts')
  writeFileSync(adapter, 'export const send = reviewed\n')
  const expected = census(dir)
  writeFileSync(added, 'export const post = fetch\n')
  assert.notDeepEqual(census(dir), expected)
  unlinkSync(added)
  assert.deepEqual(census(dir), expected)
  writeFileSync(adapter, 'export const send = bypassed\n')
  assert.notDeepEqual(census(dir), expected)
  unlinkSync(adapter)
  assert.notDeepEqual(census(dir), expected)
})

test('actual installation includes worker, direct and transitive libraries and transport', () => {
  const entries = installedHarness()
  const files = new Map(entries)
  assert.equal(files.size, entries.length)
  for (const path of [
    'apps/cli/lib/workflow-trace/cli.js',
    'packages/llm/llm-deepseek/lib/index.js',
    'packages/session/session-persistence/lib/index.js',
    'scripts/workflow-trace/transport.mjs',
  ]) assert.match(files.get(path), /^[a-f0-9]{64}$/)
  assert.ok([...files.keys()].some(path => path.includes('/node_modules/eventsource-parser/')))
})

function attempt(id, step, retryOf, status) {
  const invocationId = '00000000-0000-4000-8000-00000000000' + id
  const row = (stage, payload, outcome = 'OPEN') => {
    const bytes = encode(payload)
    const identity = { byteLength: String(bytes.length), sha256: digest(bytes) }
    const native = {
      turn: '5', step, retryOf, invocationId, attemptOrdinal: retryOf ? '2' : '1', seq: '20',
      provider: 'isolated', model: 'example', outcome, offset: stage === 'CHUNK' ? '0' : null,
      statusCode: ['PREPARE', 'SEND'].includes(stage) ? null : String(status),
    }
    const obs = { ...identity, chunkMap: [{ ...identity, offset: '0', data: bytes.toString('base64url') }] }
    return { kind: 'MODEL', stage, native, objects: [obs] }
  }
  const ok = status === 200
  return [
    row('PREPARE', {}), row('SEND', {}), row('RECEIVE', { status }), row('CHUNK', {}),
    row('SETTLE', { done: ok, eof: true, byteLength: '2' }, ok ? 'OK' : 'ERROR'),
  ]
}

test('native attempts account for retries independently of turn and step counts', () => {
  const rows = []
  const events = []
  const append = (type, step, data) => rows.push({ type, seq: rows.length, data: { step, ...data } })
  for (const step of [1, 2, 3]) {
    append('step/start', step)
    const finish = () => append('assistant/chunk', step, { chunk: { type: 'finish' } })
    let previous = null
    if (step === 2) {
      const failed = attempt('4', '2', null, 503)
      events.push(...failed)
      previous = failed[0].native.invocationId
      finish()
      append('llm/retry', step, { retryId: 'pending' })
      append('llm/retry-started', step, { retryId: 'pending' })
    }
    events.push(...attempt(String(step), String(step), previous, 200))
    finish()
    append('step/end', step)
    const verify = batch => verifyAttempts(rows, batch, 5)
    verify(events)
    assert.throws(() => verify(events.slice(0, -1)))
    assert.throws(() => verify([...events, events[0]]))
  }
  const edited = structuredClone(events)
  for (const row of edited.slice(10, 15)) row.native.retryOf = events[0].native.invocationId
  assert.throws(() => verifyAttempts(rows, edited, 5))
  assert.throws(() => verifyAttempts(rows, events.filter(e => e.native.statusCode !== '503'), 5))
  assert.throws(() => verifyAttempts(rows, events, 4))
  assert.throws(() => verifyAttempts(rows.slice(0, -1), events, 5))
})
