/** Private built-entry acceptance. Requires the paired Core checkout and a keyless loopback TLS peer. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { connectHarness, measureBuild } from './client.mjs'
import { binary, compare, decode, digest, hash, profile } from './wire.mjs'

const coreRoot = realpathSync(process.env.WTI_CORE_ROOT)
const fromCore = name => import(join(coreRoot, 'packages/workflow-trace-source/src', name + '.js'))
const { createSigner, verifyWithKey } = await fromCore('trust')
const { requestFor, validatePage, pageRange, validateVector } = await fromCore('protocol')
const { hash: coreHash } = await fromCore('wire')
const { inlineBytes } = await import(join(coreRoot, 'packages/workflow-trace-reader/src/content.js'))

test('control values reject lossy or ambiguous bytes', () => {
  for (const value of ['{"x":1,"x":2}', '-0', '1.0', '1e0', '9007199254740992', '"\\ud800"', '\ufeff{}']) {
    assert.throws(() => decode(Buffer.from(value)))
  }
  assert.throws(() => binary('YQ=='))
  const value = { '𐀀': 'é', '�': 'a', n: 1, data: [false, true, null] }
  assert.equal(hash(value), coreHash(value))
})

async function trial(t, fault = '') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-protected-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cert = realpathSync(join(process.env.WTI_EPHEMERAL_TLS, 'cert.pem'))
  const key = realpathSync(join(process.env.WTI_EPHEMERAL_TLS, 'key.pem'))
  const modelKey = randomUUID()
  const root = ['tenant', 'testing', randomUUID(), '1']
  const agents = [0, 1].map(index => ({
    agentId: 'agt_synthetic_' + index, principalId: randomUUID(), cwd: join(dir, 'workspace' + index),
    home: join(dir, 'home' + index),
  }))
  const transitions = agents.map((agent, index) => ({
    workflowInstanceId: root[2], transitionDefinitionId: randomUUID(),
    expectedWorkflowStateVersion: index + 1, submissionPayload: { result: 'ok' },
  }))
  for (const a of agents) mkdirSync(a.cwd, { mode: 0o700 })
  const requests = []
  const replies = []
  const calls = []
  let index = 0
  const tls = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, 'Bearer ' + modelKey)
    const parts = []
    for await (const part of req) parts.push(part)
    const bytes = Buffer.concat(parts)
    const doc = JSON.parse(bytes)
    requests.push(bytes)
    if (requests.length === 1) {
      res.writeHead(503, { 'content-type': 'application/json' })
      replies.push('{"error":{"message":"retry once"}}')
      res.end(replies.at(-1))
      return
    }
    const next = doc.messages.some(m => m.role === 'tool')
    const args = { operation: 'transition', ...transitions[index] }
    if (fault === 'wrong-transition') args.expectedWorkflowStateVersion++
    const block = next ? { content: 'ok' } : {
      tool_calls: [{ index: 0, type: 'function', id: 'call-' + index,
        function: { name: 'workflow_execute', arguments: JSON.stringify(args, null, 1) } }],
    }
    if (fault === 'hidden') block.reasoning_content = 'never-capture'
    if (fault === 'credential') block.content = modelKey
    const data = { choices: [{ index: 0, delta: block, finish_reason: next ? 'stop' : 'tool_calls' }] }
    const sse = 'data: ' + JSON.stringify(data) + '\n\n' + (fault === 'truncated' ? '' : 'data: [DONE]\n\n')
    replies.push(sse)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (fault === 'disconnect') {
      res.write(sse.split('data: [DONE]')[0])
      setTimeout(() => res.destroy(), 20)
      return
    }
    res.write(sse.slice(0, 20))
    setImmediate(() => res.end(sse.slice(20)))
  })
  tls.listen(0, '127.0.0.1')
  await once(tls, 'listening')
  t.after(() => tls.close())
  const child = spawn(process.execPath, [fileURLToPath(new URL('./owner.mjs', import.meta.url))], {
    stdio: ['ignore', 'ignore', 'inherit', 'pipe'], env: {},
  })
  const client = connectHarness({ child, broker: async ({ agentId, turnExecutionId, callId, params, handoff }) => {
    const body = verifyWithKey(handoff, 'HANDOFF', keys.HANDOFF)
    assert.equal(body.inputDigest, coreHash({ agentId, turnExecutionId, callId, params }))
    assert.equal(params.operation, 'transition')
    assert.deepEqual(params.args, transitions[index])
    calls.push(callId)
    if (fault === 'lost-ack') throw new Error('downstream outcome unavailable')
    return { ok: true, result: { ok: true, result: { workflowStateVersion: index + 2 } } }
  } })
  t.after(async () => { await client.close() })
  const make = kind => createSigner(kind)
  const sender = make('HANDOFF')
  const source = make('REQUEST')
  const coreKeys = { HANDOFF: sender.publicKey, REQUEST: source.publicKey }
  const context = {
    tenantId: root[0], environmentId: root[1], actorPrincipalId: randomUUID(), clientId: 'trace-test',
    sourceClientId: 'source-test', agentId: 'agt_reader', recipient: 'reader', channelId: 'channel',
    purpose: 'debug', runId: randomUUID(), view: 'FULL', authEpoch: randomUUID(),
  }
  const store = join(dir, 'store')
  const install = {
    root, domainId: randomUUID(), coreRoot, buildDigest: measureBuild(coreRoot), store, agents,
    model: 'deepseek-v4-flash', baseURL: 'https://127.0.0.1:' + tls.address().port + '/v1',
    modelKey, modelCaFile: cert, coreKeys, context, policyVersion: 'wti1-harness-v1',
    expiresAt: String(Date.now() + 300000),
  }
  if (fault === 'build') {
    await assert.rejects(client.start({ ...install, buildDigest: digest(Buffer.from('another-build')) }))
    await assert.rejects(client.verify())
    return
  }
  const { keys, catalog } = await client.start(install)
  const upstream = []
  const prompts = []
  for (const { agentId, principalId, cwd } of agents) {
    const params = {
      sessionId: 'main', cwd, turnExecutionId: randomUUID(),
      contentBlocks: [{ type: 'text', text: 'Submit one approved result.' }],
      messageOrigin: { kind: 'workflow_execution', workflowInstanceId: root[2], nodeVisitId: randomUUID(),
        attemptId: 'wfeat-' + digest(Buffer.from(agentId)).slice(0, 24) },
    }
    const input = { params, agentId, transition: transitions[index] }
    const now = Date.now()
    const handoff = sender.sign({
      wireProfile: profile, schemaVersion: '1', tenantId: root[0], environmentId: root[1], rootSet: [root],
      parentEventIds: [], senderKey: ['core', 'delivery', '1', String(index + 1), '0'],
      launchId: randomUUID(), operationId: randomUUID(), invocationId: randomUUID(),
      attemptOrdinal: '1', producerEpoch: '1', retryOf: null, sender: 'core', recipient: 'harness',
      routeId: 'session/prompt', actorPrincipalId: principalId, inputDigest: coreHash(input),
      issuedAt: String(now), expiresAt: String(now + 30000),
    })
    const body = { ...input, handoff }
    if (fault === 'handoff') body.transition = { ...body.transition, expectedWorkflowStateVersion: 5 }
    if (fault && !fault.startsWith('release-')) {
      await assert.rejects(client.prompt(body))
      await assert.rejects(client.prompt(body))
      await assert.rejects(client.drain())
      assert.equal(calls.length, fault === 'lost-ack' ? 1 : 0)
      if (fault === 'handoff') assert.equal(requests.length, 0)
      const files = readdirSync(store).map(name => readFileSync(join(store, name), 'utf8'))
      assert.ok(files.every(content => !content.includes(modelKey) && !content.includes('never-capture')))
      for (const file of files) {
        for (const row of file.trim().split('\n').filter(Boolean)) {
          const event = JSON.parse(row).record
          for (const object of event.objects ?? []) {
            const bytes = inlineBytes(object)
            assert.ok(!bytes.includes(modelKey) && !bytes.includes('never-capture'))
          }
        }
      }
      if (fault === 'disconnect' || fault === 'truncated') {
        const observations = files.join('')
        assert.match(observations, /"outcome":"UNKNOWN"/)
        assert.match(observations, /"stage":"CHUNK"/)
      }
      return
    }
    const receipt = await client.prompt(body)
    assert.equal(receipt.reply, 'ok')
    prompts.push(body)
    upstream.push(hash(handoff))
    index++
  }
  const { checkpointDigest } = await client.drain()
  await assert.rejects(client.prompt(prompts[0]))
  assert.equal(requests.length, 5)
  assert.equal(calls.length, 2)
  const { streams } = await client.verify()
  assert.equal(streams.length, 2)
  assert.notEqual(streams[0].trajectoryEpoch, streams[1].trajectoryEpoch)
  assert.deepEqual(streams.flatMap(s => s.objects.filter(o => o.kind === 'MODEL' && o.stage === 'SEND')
    .map(o => o.sha256)), requests.map(digest))
  const barrierId = randomUUID()
  const scope = { ...context, deliveryId: randomUUID() }
  const prepare = (action, args, actor = scope) =>
    source.sign(requestFor({ sourceId: 'harness', action, args, scope: actor, barrierId }))
  const receive = async req => {
    const r = verifyWithKey(await client.request(req), 'RESPONSE', keys.RESPONSE)
    assert.equal(r.requestDigest, coreHash(req))
    return r.result
  }
  const args = { workflowInstanceId: root[2], rootRevision: '1', mode: 'FINAL', upstream }
  const req = prepare('openInstanceSnapshot', args)
  await assert.rejects(receive(prepare('openInstanceSnapshot', { ...args, upstream: [] })))
  await assert.rejects(receive(prepare('openInstanceSnapshot', { ...args, mode: 'LIVE' })))
  const invalid = prepare('openInstanceSnapshot', args).body
  await assert.rejects(receive(source.sign({ ...invalid, args: { ...args, other: true } })))
  const { candidate, manifest } = await receive(req)
  assert.deepEqual(manifest.catalog, catalog)
  assert.equal(manifest.closure.checkpointDigest, checkpointDigest)
  await assert.rejects(receive(req))
  await assert.rejects(receive(prepare('openInstanceSnapshot', args, { ...scope, recipient: 'other' })))
  const body = verifyWithKey(candidate, 'CANDIDATE', keys.CANDIDATE)
  const { sourceSnapshotId, manifestDigest, catalogDigest } = body
  const events = []
  const ranges = []
  for (const p of manifest.partitions) {
    const partition = [p.streamId, p.writerEpoch]
    let cursor = p.cursor
    const records = []
    do {
      const input = { sourceSnapshotId, partition, cursor }
      await assert.rejects(receive(prepare('readPartition', { ...input, cursor: randomUUID() })))
      const page = await receive(prepare('readPartition', input))
      assert.deepEqual(await receive(prepare('readPartition', input)), page)
      ranges.push(pageRange('harness', page))
      validatePage(page, input, records.length)
      records.push(...page.items)
      cursor = page.nextCursor
    } while (cursor)
    assert.equal(p.membersDigest, coreHash(records.map(e => [e.eventKey, coreHash(e)])))
    events.push(...records)
  }
  for (const event of events) {
    for (const object of event.objects) assert.ok(!inlineBytes(object).includes(modelKey))
  }
  assert.deepEqual(events.filter(e => e.kind === 'MODEL' && e.stage === 'SEND').map(e => {
    const chunks = events.filter(r => r.kind === 'MODEL' && r.stage === 'CHUNK' && r.native.invocationId === e.native.invocationId)
    return Buffer.concat(chunks.flatMap(c => c.objects[0].chunkMap.map(m => binary(m.data)))).toString()
  }), replies)
  assert.equal(events.filter(e => e.kind === 'MODEL' && e.stage === 'SEND' && e.native.retryOf).length, 1)
  const vector = [profile, barrierId, [root], [
    ['core', randomUUID(), hash('peer-c')], ['harness', sourceSnapshotId, coreHash(candidate)], ['svc', randomUUID(), hash('peer-s')],
  ].sort(compare)]
  validateVector(vector, barrierId, root, 'harness', candidate)
  const sealArgs = { sourceSnapshotId, mode: 'FINAL', catalogDigest, manifestDigest, vector,
    barrierVectorDigest: coreHash(vector), closureDigest: hash('test-coordinator') }
  const { seal } = await receive(prepare('seal', sealArgs))
  assert.equal(verifyWithKey(seal, 'SEAL', keys.SEAL).localProofDigest, hash(candidate))
  await assert.rejects(receive(prepare('seal', { ...sealArgs, closureDigest: hash('other') })))
  const splice = structuredClone(vector)
  splice[3][0][2] = hash('spliced-peer')
  await assert.rejects(receive(prepare('seal', { ...sealArgs, vector: splice, barrierVectorDigest: hash(splice) })))
  const release = { sourceSnapshotId, snapshotId: hash('global'), manifestDigest: hash('directory'),
    range: { partition: 'manifest', firstOrdinal: '0', itemCount: '1', pageDigest: hash('manifest') } }
  await assert.rejects(receive(prepare('hold', { ...release, range: { ...ranges[0], pageDigest: hash('other') } })))
  const { holdId } = await receive(prepare('hold', release))
  if (fault === 'release-unknown') {
    await receive(prepare('release', { sourceSnapshotId, holdId, outcome: 'UNKNOWN' }))
    await assert.rejects(receive(prepare('hold', release)))
    return
  }
  if (fault === 'release-disconnect') {
    const exited = once(child, 'close')
    child.stdio[3].destroy()
    await exited
    assert.match(readFileSync(join(store, 'audit.ndjson'), 'utf8'), /"kind":"UNKNOWN"/)
    return
  }
  await assert.rejects(receive(prepare('hold', release)))
  await receive(prepare('release', { sourceSnapshotId, holdId, outcome: 'DELIVERED' }))
  await assert.rejects(receive(prepare('release', { sourceSnapshotId, holdId, outcome: 'DELIVERED' })))
  const onPage = await receive(prepare('hold', { ...release, range: ranges[0] }))
  await receive(prepare('release', { sourceSnapshotId, holdId: onPage.holdId, outcome: 'ABORTED' }))
  appendFileSync(join(store, streams[0].streamId + '.ndjson'), 'x')
  await assert.rejects(client.verify())
  await assert.rejects(receive(prepare('hold', release)))
}

test('two built CLI turns preserve physical requests, 503 retry, native logs and broker calls', trial)
for (const fault of ['build', 'handoff', 'wrong-transition', 'hidden', 'credential', 'truncated', 'disconnect']) {
  test('denies ' + fault + ' before any broker effect', t => trial(t, fault))
}

test('preserves an unresolved broker operation without replaying it', t => trial(t, 'lost-ack'))
test('unknown release outcome prevents later disclosure', t => trial(t, 'release-unknown'))
test('channel loss records uncertainty before exit', t => trial(t, 'release-disconnect'))
