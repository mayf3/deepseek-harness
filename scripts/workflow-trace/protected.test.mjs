/** Private built-entry acceptance. Requires the paired Core checkout and a keyless loopback TLS peer. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { verifyNative } from './evidence.mjs'
import { connectHarness, measureBuild } from './client.mjs'
import { binary, compare, decode, digest, hash, issuanceWindow, profile } from './wire.mjs'

const coreRoot = realpathSync(process.env.WTI_CORE_ROOT)
const fromCore = name => import(join(coreRoot, 'packages/broker/src/capabilities/workflow/trace-wire', name + '.js'))
const { createSigner, verifyWithKey } = await fromCore('trust')
const { requestFor, validatePage, pageRange, validateVector } = await fromCore('protocol')
const { hash: coreHash, withinWindow } = await fromCore('wire')
const { inlineBytes, objectVerifier } = await import(join(coreRoot, 'packages/execution-history/src/workflow-trace-reader/content.js'))

test('control values reject lossy or ambiguous bytes', () => {
  for (const value of ['{"x":1,"x":2}', '-0', '1.0', '1e0', '9007199254740992', '"\\ud800"', '\ufeff{}']) {
    assert.throws(() => decode(Buffer.from(value)))
  }
  assert.throws(() => binary('YQ=='))
  const value = { '𐀀': 'é', '�': 'a', n: 1, data: [false, true, null] }
  assert.equal(hash(value), coreHash(value))
})

test('handoffs and candidates keep the same 60 s bound across a clock tick', t => {
  const start = 1754000000000
  let now = start
  t.mock.method(Date, 'now', () => now++)
  const full = issuanceWindow(String(start + 120000))
  assert.deepEqual(full, { issuedAt: String(start), expiresAt: String(start + 60000) })
  assert.equal(now, start + 1)
  withinWindow(full, now)
  withinWindow(full, start + 59999)
  assert.throws(() => withinWindow(full, start + 60000))
  assert.throws(() => withinWindow({ ...full, expiresAt: String(start + 60001) }, now))
  const bounded = issuanceWindow(String(start + 10))
  assert.deepEqual(bounded, { issuedAt: String(start + 1), expiresAt: String(start + 10) })
  withinWindow(bounded, start + 9)
  assert.throws(() => withinWindow(bounded, start + 10))
  assert.throws(() => issuanceWindow(String(now)), /EXPIRED/)
  assert.throws(() => issuanceWindow(String(start)), /EXPIRED/)
  assert.throws(() => issuanceWindow('not-a-time'), /EXPIRED/)
})

async function trial(t, fault = '', large = false) {
  const resume = fault.startsWith('resume-')
  const five = fault.startsWith('five-')
  const pair = fault.startsWith('pair-')
  const returning = ['pair-return', 'pair-prefix', 'pair-missing', 'pair-wrong-target'].includes(fault)
  const runId = randomUUID()
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-protected-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cert = realpathSync(join(process.env.WTI_EPHEMERAL_TLS, 'cert.pem'))
  const key = realpathSync(join(process.env.WTI_EPHEMERAL_TLS, 'key.pem'))
  const modelKey = randomUUID()
  const root = five || pair ? ['lab-' + runId, 'isolated-' + randomUUID(), randomUUID(), '1']
    : ['tenant', 'testing', randomUUID(), '1']
  const agents = Array.from({ length: five ? 5 : 2 }, (_, index) => ({
    agentId: 'agt_synthetic_' + index, principalId: randomUUID(), cwd: join(dir, 'workspace' + index),
    home: join(dir, 'home' + index),
  }))
  const route = pair ? [0, 0, 0, 0, 1, ...(returning ? [0] : [])] : agents.map((_, i) => i)
  const transitions = route.map((agent, index) => ({
    workflowInstanceId: root[2], transitionDefinitionId: randomUUID(),
    expectedWorkflowStateVersion: index + 1, submissionPayload: { result: 'ok' },
  }))
  if (five) transitions[3].transitionDefinitionId = transitions[1].transitionDefinitionId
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
    if (requests.length === 1 || (pair && requests.length === 2 * route.length + 1)) {
      res.writeHead(503, { 'content-type': 'application/json' })
      replies.push('{"error":{"message":"retry once"}}')
      res.end(replies.at(-1))
      return
    }
    const first = resume && requests.length === 2 && fault !== 'resume-early-tool'
    const next = first || doc.messages.at(-1).role === 'tool'
    const args = { operation: 'transition', ...transitions[fault === 'pair-stale' ? 0 : index] }
    if (fault === 'wrong-transition') args.expectedWorkflowStateVersion++
    const block = next ? { content: first ? 'waiting' : 'ok' } : {
      tool_calls: [{ index: 0, type: 'function', id: 'call-' + (fault === 'pair-call' ? 0 : index),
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
    withinWindow(body, Date.now())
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
    purpose: 'debug', runId, view: 'FULL', authEpoch: randomUUID(),
  }
  if (five || pair) Object.assign(context, { purpose: 'workflow-debug', recipient: 'managed-reader' })
  const store = join(dir, 'store')
  const install = {
    ...(resume ? { continuation: 'WEC1-004' } : {}),
    ...(five ? { profile: 'podcast-five' } : {}),
    ...(pair ? { profile: returning ? 'author-return' : 'author-review' } : {}),
    root, domainId: randomUUID(), coreRoot, buildDigest: measureBuild(coreRoot), store, agents,
    model: 'deepseek-v4-flash', baseURL: 'https://127.0.0.1:' + tls.address().port + '/v1',
    modelKey, modelCaFile: cert, coreKeys, context, policyVersion: 'wti1-harness-v1',
    expiresAt: String(Date.now() + 300000),
  }
  if (['five-missing', 'five-short', 'five-mixed', 'five-domain', 'five-duplicate', 'five-reader', 'five-recipient'].includes(fault)) {
    if (fault === 'five-missing') delete install.profile
    if (fault === 'five-short') install.agents = agents.slice(0, 2)
    if (fault === 'five-mixed') install.continuation = 'WEC1-004'
    if (fault === 'five-domain') root[1] = context.environmentId = 'other'
    if (fault === 'five-duplicate') agents[4].principalId = agents[0].principalId
    if (fault === 'five-recipient') context.recipient = 'other'
    if (fault === 'five-reader') agents[4].principalId = context.actorPrincipalId
    await assert.rejects(client.start(install))
    assert.equal(requests.length + calls.length, 0)
    return
  }
  if (fault === 'pair-mixed') {
    await assert.rejects(client.start({ ...install, continuation: 'WEC1-004' }))
    assert.equal(requests.length, 0)
    return
  }
  if (fault === 'build') {
    await assert.rejects(client.start({ ...install, buildDigest: digest(Buffer.from('another-build')) }))
    await assert.rejects(client.verify())
    return
  }
  const { keys, catalog, workers, ownerGeneration } = await client.start(install)
  assert.deepEqual(workers.map(w => w.agentId), agents.map(a => a.agentId))
  assert.notEqual(workers[0].workerId, workers[1].workerId)
  const upstream = []
  const prompts = []
  const visit = randomUUID()
  const deliveries = resume ? [agents[0], ...agents] : route.map(i => agents[i])
  if (fault === 'pair-role') deliveries[1] = agents[1]
  for (const [n, { agentId, principalId, cwd }] of deliveries.entries()) {
    const readOnly = resume && n === 0
    const sameVisit = resume && index === 0 && !(n === 1 && fault === 'resume-visit')
    const nodeVisitId = sameVisit || ['five-replay', 'pair-replay'].includes(fault) ? visit : randomUUID()
    const generation = !resume || n !== 1 || fault === 'resume-attempt' ? '' : '#gen2'
    const attemptId = 'wfeat-' + digest(Buffer.from(nodeVisitId + generation)).slice(0, 24)
    const params = {
      sessionId: 'main', cwd, turnExecutionId: randomUUID(),
      contentBlocks: [{ type: 'text', text: readOnly ? 'Acknowledge and wait.' : 'Submit one approved result.' + (large ? '测'.repeat(262144) : '') }],
      messageOrigin: { kind: 'workflow_execution', workflowInstanceId: root[2], nodeVisitId, attemptId },
    }
    if (returning && n === 4) {
      transitions[index].submissionPayload = {
        rootCauseNodeVisitId: prompts[fault === 'pair-wrong-target' ? 1 : 0].params.messageOrigin.nodeVisitId,
        reasonCode: 'NEEDS_REVISION', reason: 'synthetic review',
      }
    }
    if (pair) params.contentBlocks[0].text = 'Synthetic Visit ' + n
    if (fault === 'pair-order' && n === 1) transitions[index].expectedWorkflowStateVersion++
    if (fault === 'five-version') transitions[index].expectedWorkflowStateVersion++
    if (fault === 'five-generation') params.messageOrigin.attemptId = 'wfeat-' + digest(Buffer.from(nodeVisitId + '#gen2')).slice(0, 24)
    const input = { params, agentId, transition: transitions[index] }
    const now = Date.now()
    const handoff = sender.sign({
      wireProfile: profile, schemaVersion: '1', tenantId: root[0], environmentId: root[1], rootSet: [root],
      parentEventIds: [], senderKey: ['core', 'delivery', '1', String(n + 1), '0'],
      launchId: randomUUID(), operationId: attemptId, invocationId: randomUUID(),
      attemptOrdinal: '1', producerEpoch: '1', retryOf: null, sender: 'core', recipient: 'harness',
      routeId: 'session/prompt', actorPrincipalId: principalId, inputDigest: coreHash(input),
      issuedAt: String(now), expiresAt: String(now + 30000),
    })
    const body = { ...input, handoff }
    if (fault === 'handoff') body.transition = { ...body.transition, expectedWorkflowStateVersion: 5 }
    if (resume && fault !== 'resume-complete' && (n === 1 || fault === 'resume-early-tool')) {
      await assert.rejects(client.prompt(body))
      await assert.rejects(client.drain())
      assert.equal(calls.length, 0)
      assert.equal(requests.length, 2)
      return
    }
    if (fault === 'five-replay' && n === 1) {
      const before = requests.length
      await assert.rejects(client.prompt(body))
      await assert.rejects(client.drain())
      assert.equal(calls.length, 1)
      assert.equal(requests.length, before)
      return
    }
    if (fault === 'five-generation' || fault === 'five-version') {
      await assert.rejects(client.prompt(body))
      await assert.rejects(client.drain())
      assert.equal(requests.length + calls.length, 0)
      return
    }
    if (pair && n === 1 && ['pair-order', 'pair-role', 'pair-replay', 'pair-stale', 'pair-call'].includes(fault)) {
      const before = requests.length
      await assert.rejects(client.prompt(body))
      await assert.rejects(client.drain())
      assert.equal(calls.length, 1)
      assert.equal(requests.length, before + Number(['pair-stale', 'pair-call'].includes(fault)))
      return
    }
    if (fault === 'pair-wrong-target' && n === 4) {
      const before = requests.length
      await assert.rejects(client.prompt(body))
      await assert.rejects(client.drain())
      assert.equal(calls.length, 4)
      assert.equal(requests.length, before)
      return
    }
    if (pair && n === 5 && ['pair-prefix', 'pair-missing'].includes(fault)) {
      await assert.rejects(client.drain())
      if (fault === 'pair-missing') return
      const folder = join(agents[0].home, 'sessions')
      const path = join(folder, readdirSync(folder, { recursive: true }).find(name => name.endsWith('session.jsonl')))
      const bytes = readFileSync(path)
      const pos = bytes.indexOf('Synthetic Visit 1')
      assert.ok(pos > 0)
      bytes[pos] = 88
      writeFileSync(path, bytes)
      const before = requests.length
      await assert.rejects(client.prompt(body))
      await assert.rejects(client.drain())
      assert.equal(requests.length, before)
      assert.equal(calls.length, 5)
      return
    }
    if (fault && !resume && !five && !pair && !fault.startsWith('release-')) {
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
    assert.equal(receipt.trajectoryEpoch, workers[route[index]].trajectoryEpoch)
    assert.equal(receipt.reply, readOnly ? 'waiting' : 'ok')
    prompts.push(body)
    upstream.push(hash(handoff))
    if (readOnly) {
      assert.equal(calls.length, 0)
      await assert.rejects(client.drain())
      if (fault === 'resume-close') return
      if (fault === 'resume-prefix') {
        const dir = join(agents[0].home, 'sessions')
        const raw = readdirSync(dir, { recursive: true }).find(name => name.endsWith('session.jsonl'))
        const path = join(dir, raw)
        const bytes = readFileSync(path)
        const i = bytes.indexOf('Acknowledge')
        assert.ok(i > 0)
        bytes[i] = 66
        writeFileSync(path, bytes)
      }
    } else index++
  }
  if (fault === 'release-process') {
    const path = join(store, 'control.ndjson')
    const records = readFileSync(path, 'utf8').trim().split('\n')
    const position = records.findIndex(row => JSON.parse(row).record.kind === 'SPAWNED')
    assert.ok(position > 0 && records[position].includes(workers[0].workerId))
    records[position] = records[position].replace(workers[0].workerId, workers[1].workerId)
    writeFileSync(path, records.join('\n') + '\n')
    await assert.rejects(client.drain())
    await assert.rejects(client.verify())
    return
  }
  const { checkpointDigest } = await client.drain()
  await assert.rejects(client.prompt(prompts[0]))
  const partitionOrder = rows => returning ? [...rows.slice(0, 9), ...rows.slice(11), ...rows.slice(9, 11)] : rows
  if (pair) {
    assert.equal(requests.length, route.length * 2 + 2)
    assert.deepEqual(requests[0], requests[1])
    assert.deepEqual(requests.at(-2), requests.at(-1))
    const previous = [[], []]
    for (const [n, worker] of route.entries()) {
      const start = JSON.parse(requests[2 * n + 1]).messages
      const finish = JSON.parse(requests[2 * n + 2]).messages
      assert.equal(start[0].role, 'system')
      assert.deepEqual(start.slice(1), [...previous[worker], { role: 'user', content: 'Synthetic Visit ' + n }])
      assert.deepEqual(finish.slice(0, -2), start)
      assert.equal(finish.at(-2).tool_calls[0].id, 'call-' + n)
      assert.equal(finish.at(-1).tool_call_id, 'call-' + n)
      previous[worker] = [...finish.slice(1), { role: 'assistant', content: 'ok' }]
    }
  } else assert.equal(requests.length, resume ? 6 : five ? 11 : 5)
  if (resume) {
    const messages = JSON.parse(requests[2]).messages
    assert.deepEqual(messages.slice(-3).map(m => m.content), ['Acknowledge and wait.', 'waiting', 'Submit one approved result.'])
  }
  assert.equal(calls.length, route.length)
  const streams = fault === 'release-unknown' ? null : (await client.verify()).streams
  if (streams) {
    await assert.rejects(client.verify())
    assert.equal(streams.length, agents.length)
    assert.equal(new Set(streams.map(s => s.trajectoryEpoch)).size, agents.length)
    assert.notEqual(streams[0].trajectoryEpoch, streams[1].trajectoryEpoch)
    for (const [i, stream] of streams.entries()) {
      assert.equal(stream.ownerGeneration, ownerGeneration)
      assert.equal(stream.ownerPid, child.pid)
      assert.ok(stream.pid > 0 && stream.pid !== child.pid)
      assert.equal(stream.processGeneration, '1')
      assert.equal(stream.workerId, workers[i].workerId)
      assert.equal(stream.censusDigest === stream.ledgerDigest, !large)
    }
    assert.deepEqual(streams.flatMap(s => s.objects.filter(o => o.kind === 'MODEL' && o.stage === 'SEND')
      .map(o => o.sha256)), partitionOrder(requests).map(digest))
  }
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
  if (resume || five || pair) {
    for (const missing of upstream.keys()) {
      const partial = upstream.filter((_, i) => i !== missing)
      await assert.rejects(receive(prepare('openInstanceSnapshot', { ...args, upstream: partial })))
    }
  }
  await assert.rejects(receive(prepare('openInstanceSnapshot', { ...args, upstream: [] })))
  await assert.rejects(receive(prepare('openInstanceSnapshot', { ...args, mode: 'LIVE' })))
  const invalid = prepare('openInstanceSnapshot', args).body
  await assert.rejects(receive(source.sign({ ...invalid, args: { ...args, other: true } })))
  const { candidate, manifest } = await receive(req)
  await assert.rejects(client.verify())
  assert.deepEqual(manifest.catalog, catalog)
  assert.equal(manifest.closure.checkpointDigest, checkpointDigest)
  assert.deepEqual(manifest.partitions.map(p => p.previousSealDigest), agents.map(() => null))
  assert.equal(manifest.obligations.length, route.length)
  await assert.rejects(receive(req))
  await assert.rejects(receive(prepare('openInstanceSnapshot', args, { ...scope, recipient: 'other' })))
  const body = verifyWithKey(candidate, 'CANDIDATE', keys.CANDIDATE)
  const { sourceSnapshotId, manifestDigest, catalogDigest } = body
  const events = []
  const ranges = []
  for (const [index, p] of manifest.partitions.entries()) {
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
    if (streams) assert.equal(p.membersDigest, streams[index].censusDigest)
    events.push(...records)
  }
  const detached = []
  for (const event of events) {
    for (const object of event.objects) {
      if (object.chunkMap[0]?.data === null) detached.push(object)
      else assert.ok(!inlineBytes(object).includes(modelKey))
    }
  }
  assert.equal(detached.length > 0, large)
  if (!fault && !large) {
    const first = events.filter(e => e.native.agentId === agents[0].agentId)
    const rows = first.filter(e => e.kind === 'SESSION' && e.stage === 'EVENT')
      .map(e => JSON.parse(inlineBytes(e.objects[0])))
    const verify = records => verifyNative(rows, records, 1, false)
    verify(first)
    const failed = first.find(e => e.kind === 'MODEL' && e.native.outcome === 'ERROR')
    assert.throws(() => verify(first.filter(e => e.native.invocationId !== failed.native.invocationId)))
    assert.throws(() => verify(first.filter(e => e.kind !== 'TOOL' || e.stage !== 'OUTPUT')))
    const orphan = first.find(e => e.kind === 'MODEL')
    assert.throws(() => verify([orphan, ...first]))
    const changed = structuredClone(first)
    changed.find(e => e.kind === 'MODEL' && e.stage === 'CHUNK').native.offset = '1'
    assert.throws(() => verify(changed))
    const swapped = [...first]
    const replies = first.flatMap((e, i) => e.kind === 'MODEL' && e.stage === 'RECEIVE' ? [i] : [])
    swapped[replies[0]] = first[replies[1]]
    swapped[replies[1]] = first[replies[0]]
    assert.throws(() => verify(swapped))
  }
  if (resume) {
    const first = events.filter(e => e.native.agentId === agents[0].agentId)
    const deliveries = first.filter(e => e.kind === 'TRANSFER' && e.stage === 'RECEIVE')
    assert.deepEqual(deliveries.map(e => e.native.turnExecutionId), prompts.slice(0, 2).map(x => x.params.turnExecutionId))
    assert.notEqual(deliveries[0].native.messageId, deliveries[1].native.messageId)
    assert.equal(first.filter(e => e.kind === 'SESSION' && e.stage === 'OPEN').length, 1)
    assert.deepEqual(first.filter(e => e.kind === 'MODEL' && e.stage === 'SEND').map(e => e.native.turn), ['1','1','2','2'])
    assert.ok(first.filter(e => e.kind === 'TOOL').every(e => e.native.turn === '2'))
  }
  if (pair) {
    for (const [i, worker] of workers.entries()) {
      const parts = events.filter(e => e.native.trajectoryEpoch === worker.trajectoryEpoch)
      const visits = route.flatMap((slot, j) => slot === i ? [prompts[j]] : [])
      assert.deepEqual(parts.filter(e => e.kind === 'TRANSFER' && e.stage === 'RECEIVE')
        .map(e => e.native.turnExecutionId), visits.map(v => v.params.turnExecutionId))
      assert.deepEqual(parts.filter(e => e.kind === 'TOOL' && e.stage === 'ENTER').map(e => e.native.turn),
        visits.map((_, j) => String(j + 1)))
      assert.equal(parts.filter(e => e.kind === 'SESSION' && e.stage === 'OPEN').length, 1)
      assert.equal(parts.filter(e => e.native.eventType === 'request/header').length, 1)
    }
  }
  assert.deepEqual(events.filter(e => e.kind === 'SESSION' && e.stage === 'CLOSE').map(e =>
    decode(inlineBytes(e.objects[0])).process.workerId), workers.map(w => w.workerId))
  assert.deepEqual(events.filter(e => e.kind === 'MODEL' && e.stage === 'SEND').map(e => {
    const chunks = events.filter(r => r.kind === 'MODEL' && r.stage === 'CHUNK' && r.native.invocationId === e.native.invocationId)
    return Buffer.concat(chunks.flatMap(c => c.objects[0].chunkMap.map(m => binary(m.data)))).toString()
  }), partitionOrder(replies))
  assert.equal(events.filter(e => e.kind === 'MODEL' && e.stage === 'SEND' && e.native.retryOf).length, pair ? 2 : 1)
  const vector = [profile, barrierId, [root], [
    ['core', randomUUID(), hash('peer-c')], ['harness', sourceSnapshotId, coreHash(candidate)], ['svc', randomUUID(), hash('peer-s')],
  ].sort(compare)]
  validateVector(vector, barrierId, root, 'harness', candidate)
  const sealArgs = { sourceSnapshotId, mode: 'FINAL', catalogDigest, manifestDigest, vector,
    barrierVectorDigest: coreHash(vector), closureDigest: hash('test-coordinator') }
  if (large) {
    await assert.rejects(receive(prepare('seal', sealArgs)))
    assert.ok(detached.some(object => Number(object.byteLength) > 786432))
    for (const object of detached) {
      const verifier = objectVerifier(object, Date.now())
      const partition = ['object', object.objectId, object.sourceVersion]
      let cursor = object.objectId
      let count = 0
      const payload = []
      do {
        const input = { sourceSnapshotId, partition, cursor }
        if (!count) {
          await assert.rejects(receive(prepare('readPartition', { ...input, partition: ['object', object.objectId, '2'] })))
        }
        const page = await receive(prepare('readPartition', input))
        validatePage(page, input, count)
        assert.equal(page.items.length, 1)
        ranges.push(pageRange('harness', page))
        payload.push(verifier.add(page.items[0]))
        cursor = page.nextCursor
        count++
      } while (cursor)
      assert.equal(verifier.finish(), BigInt(object.byteLength))
      assert.equal(count, object.chunkMap.length)
      const bytes = Buffer.concat(payload)
      assert.ok(!bytes.includes(modelKey))
      if (object.stage === 'SEND') assert.ok(requests.some(req => req.equals(bytes)))
    }
  }
  async function nextCut(previous) {
    const barrier = randomUUID()
    const actor = { ...context, deliveryId: randomUUID() }
    const send = (action, args, auth = actor) =>
      receive(source.sign(requestFor({ sourceId: 'harness', action, args, scope: auth, barrierId: barrier })))
    const opened = await send('openInstanceSnapshot', args)
    const local = verifyWithKey(opened.candidate, 'CANDIDATE', keys.CANDIDATE)
    assert.equal(local.scopeDigest, coreHash(actor))
    assert.equal(local.manifestDigest, coreHash(opened.manifest))
    assert.deepEqual(opened.manifest.closure, manifest.closure)
    assert.equal(opened.manifest.partitions.length, agents.length)
    for (const [i, p] of opened.manifest.partitions.entries()) {
      const { cursor, previousSealDigest, ...rest } = p
      assert.equal(previousSealDigest, previous)
      assert.deepEqual({ ...rest, previousSealDigest: null, cursor: manifest.partitions[i].cursor }, manifest.partitions[i])
      const partition = [p.streamId, p.writerEpoch]
      const page = await send('readPartition', { sourceSnapshotId: local.sourceSnapshotId, partition, cursor })
      assert.equal(page.nextCursor, null)
      assert.equal(page.items.length, Number(p.count))
    }
    const nextVector = [profile, barrier, [root], [
      ['core', randomUUID(), hash('peer-a')], ['harness', local.sourceSnapshotId, coreHash(opened.candidate)],
      ['svc', randomUUID(), hash('peer-b')],
    ].sort(compare)]
    const nextArgs = { ...sealArgs, sourceSnapshotId: local.sourceSnapshotId, manifestDigest: local.manifestDigest,
      vector: nextVector, barrierVectorDigest: coreHash(nextVector), closureDigest: coreHash(['closure', barrier]) }
    return {
      sign: () => send('seal', nextArgs),
      wrongScope: () => send('seal', nextArgs, scope),
    }
  }
  const competing = fault === 'release-chain' && await nextCut(null)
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
    await assert.rejects(receive(prepare('openInstanceSnapshot', args)))
    await assert.rejects(receive(prepare('seal', sealArgs)))
    await assert.rejects(receive(source.sign(requestFor({ sourceId: 'harness', action: 'openInstanceSnapshot', args,
      scope: { ...context, deliveryId: randomUUID() }, barrierId: randomUUID() }))))
    await assert.rejects(client.verify())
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
  const onPage = await receive(prepare('hold', { ...release, range: ranges.at(-1) }))
  await receive(prepare('release', { sourceSnapshotId, holdId: onPage.holdId, outcome: 'ABORTED' }))
  if (competing) {
    await assert.rejects(competing.sign())
    assert.deepEqual(await receive(prepare('seal', sealArgs)), { seal })
    const successor = await nextCut(coreHash(seal))
    await assert.rejects(successor.wrongScope())
    const second = await successor.sign()
    verifyWithKey(second.seal, 'SEAL', keys.SEAL)
    assert.deepEqual(await successor.sign(), second)
    assert.deepEqual(await receive(prepare('seal', sealArgs)), { seal })
    await assert.rejects(competing.sign())
    const third = await nextCut(coreHash(second.seal))
    await assert.rejects(client.verify())
    const path = join(store, 'checkpoint.ndjson')
    const records = readFileSync(path, 'utf8').trim().split('\n')
    const [fixed, first, next] = records.map(line => JSON.parse(line).record)
    assert.equal(records.length, 3)
    assert.deepEqual(fixed, { checkpointDigest })
    assert.deepEqual(first.seal, seal)
    assert.deepEqual(next.seal, second.seal)
    assert.equal(first.sealDigest, coreHash(first.seal))
    assert.equal(next.sealDigest, coreHash(next.seal))
    // Reinstall a valid but stale prefix while both cached signatures exist.
    writeFileSync(path, records.slice(0, 2).join('\n') + '\n')
    await assert.rejects(third.sign())
    await assert.rejects(successor.sign())
    await assert.rejects(receive(prepare('hold', release)))
    return
  }
  appendFileSync(join(store, streams[0].streamId + '.ndjson'), 'x')
  await assert.rejects(client.verify())
  await assert.rejects(receive(prepare('hold', release)))
}

test('pair preserves the author history through four Visits and keeps the review separate', t => trial(t, 'pair-review'))
test('pair resumes the same author after review under a fresh Visit', t => trial(t, 'pair-return'))
for (const fault of ['stale', 'order', 'role', 'replay', 'mixed', 'call', 'prefix', 'missing', 'wrong-target']) {
  test('pair refuses ' + fault, t => trial(t, 'pair-' + fault))
}

test('podcast-five refuses a second delivery of an earlier Visit', t => trial(t, 'five-replay'))
test('podcast-five captures five workers and a repeated definition under fresh Visits', t => trial(t, 'five-complete'))
for (const fault of ['missing', 'short', 'mixed', 'domain', 'duplicate', 'reader', 'recipient', 'generation', 'version']) {
  test('podcast-five refuses ' + fault + ' before execution', t => trial(t, 'five-' + fault))
}

test('resume keeps both WEC attempts in a single live main', t => trial(t, 'resume-complete'))
test('resume rejects reuse of an earlier attempt', t => trial(t, 'resume-attempt'))
test('resume rejects a different Visit', t => trial(t, 'resume-visit'))
test('resume rejects a change to the flushed idle prefix', t => trial(t, 'resume-prefix'))
test('resume forbids an early tool', t => trial(t, 'resume-early-tool'))
test('resume exits the idle worker without a second prompt', t => trial(t, 'resume-close'))

test('two built CLI turns preserve physical requests, 503 retry, native logs and broker calls', trial)
test('large native objects require signed detached pages before sealing', t => trial(t, '', true))
for (const fault of ['build', 'handoff', 'wrong-transition', 'hidden', 'credential', 'truncated', 'disconnect']) {
  test('denies ' + fault + ' before any broker effect', t => trial(t, fault))
}

test('preserves an unresolved broker operation without replaying it', t => trial(t, 'lost-ack'))
test('a substituted worker identity cannot be fenced', t => trial(t, 'release-process'))
test('every partition follows the last durable seal and competing snapshots cannot fork it', t => trial(t, 'release-chain'))
test('unknown release outcome prevents later disclosure', t => trial(t, 'release-unknown'))
test('channel loss records uncertainty before exit', t => trial(t, 'release-disconnect'))
