/** Protected call coordinator. Only committed native prefixes can advance an effect. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { channel } from './ipc.mjs'
import { dependencies, measureBuild, workerPath } from './installation.mjs'
import { inspect, model } from './transport.mjs'
import {
  binary, digest, encode, equal, fields, fresh, hash, isDigest, isId, live, profile,
  requireFact, text, timestamp, verified,
} from './wire.mjs'

const toolName = 'workflow_execute'
const workflow = 'workflow_execution'
const verb = 'transition'
const raw = value => Buffer.from(JSON.stringify(value))

function validateInput(owner, item, stream) {
  const { config } = owner
  const { root } = config
  const { agentId, params, handoff, transition } = fields(item, 'agentId params handoff transition')
  const body = verified(handoff, 'HANDOFF', owner.keys.HANDOFF)
  fields(body, 'wireProfile schemaVersion tenantId environmentId rootSet parentEventIds senderKey launchId operationId invocationId attemptOrdinal producerEpoch retryOf sender recipient routeId actorPrincipalId inputDigest issuedAt expiresAt')
  fresh(body, config.expiresAt)
  requireFact(Number(body.expiresAt) - Number(body.issuedAt) <= 60000)
  requireFact(body.wireProfile === profile && body.schemaVersion === '1' && body.tenantId === root[0]
    && body.environmentId === root[1] && equal(body.rootSet, [root]) && Array.isArray(body.parentEventIds)
    && body.sender === 'core' && body.recipient === 'harness' && body.routeId === 'session/prompt'
    && body.actorPrincipalId === stream.agent.principalId && agentId === stream.agent.agentId
    && body.attemptOrdinal === '1' && body.retryOf === null && text(body.operationId)
    && isId(body.launchId) && isId(body.invocationId) && body.launchId !== body.invocationId
    && body.inputDigest === hash({ agentId, params, transition }), 'HANDOFF')
  const validKey = k => Array.isArray(k) && k.length === 5 && k[0] === 'core' && text(k[1])
    && k.slice(2).every((s, i) => typeof s === 'string' && (i === 2 && s === '0' || /^[1-9]\d*$/.test(s)))
  requireFact(validKey(body.senderKey) && body.producerEpoch === body.senderKey[2]
    && body.parentEventIds.every(p => Array.isArray(p) && p.length === 2 && equal(root, p[0]) && validKey(p[1])))
  fields(params, 'sessionId contentBlocks turnExecutionId cwd messageOrigin')
  const origin = fields(params.messageOrigin, 'kind workflowInstanceId nodeVisitId attemptId')
  requireFact(params.sessionId === 'main' && text(params.turnExecutionId) && params.cwd === stream.agent.cwd
    && Array.isArray(params.contentBlocks) && params.contentBlocks.length === 1
    && fields(params.contentBlocks[0], 'type text').type === 'text' && text(params.contentBlocks[0].text)
    && origin.kind === workflow && origin.workflowInstanceId === root[2] && isId(origin.nodeVisitId)
    && /^wfeat-[a-f0-9]{24}$/.test(origin.attemptId))
  fields(transition, 'workflowInstanceId transitionDefinitionId expectedWorkflowStateVersion submissionPayload')
  requireFact(transition.workflowInstanceId === root[2] && isId(transition.transitionDefinitionId)
    && Number.isSafeInteger(transition.expectedWorkflowStateVersion) && transition.expectedWorkflowStateVersion > 0
    && equal(transition.submissionPayload, { result: 'ok' }))
  inspect(encode({ agentId, params, transition }), config.modelKey)
  for (const id of [body.launchId, body.invocationId, hash(body.senderKey), params.turnExecutionId, origin.attemptId]) {
    requireFact(!owner.used.has(id))
    owner.used.add(id)
  }
}

class Run {
  constructor(owner, input, stream) {
    validateInput(owner, input, stream)
    this.owner = owner
    this.config = owner.config
    this.stream = stream
    this.input = input
    this.params = input.params
    this.phase = 'RESERVED'
    this.attempts = []
    this.signal = AbortSignal.any([owner.abort.signal, AbortSignal.timeout(150000)])
    owner.control.commit({ kind: 'RESERVED', handoff: input.handoff, streamId: stream.streamId,
      worker: stream.worker })
  }

  check() {
    live(this.config.expiresAt)
    this.signal.throwIfAborted()
    requireFact(this.owner.active() && this.owner.state === 'RUNNING'
      && measureBuild(this.config.coreRoot) === this.config.buildDigest, 'NOT_ADMITTED')
  }

  beforeEffect() {
    this.check()
    this.owner.control.read()
    this.stream.log.read()
    this.stream.transport.read()
  }

  transfer(stage, handoff, value, outcome) {
    const { invocationId } = handoff.body
    return this.stream.write('TRANSFER', stage, {
      invocationId, messageId: this.messageId, turnExecutionId: this.params.turnExecutionId,
    }, encode(value), outcome, { handoff })
  }

  tool(stage, bytes, outcome, channel = null) {
    const native = {
      invocationId: this.toolInvocationId, callId: this.callId, toolName, attemptOrdinal: '1', retryOf: null,
      channel, offset: channel ? '0' : null,
    }
    this.stream.write('TOOL', stage, native, bytes, outcome)
  }

  ready({ ack, worker }) {
    const { agentId } = this.input
    const policyDigest = hash({ version: 1, agentId, mode: 'native-allowlist',
      allowedCalls: [{ toolName, argumentEquals: { operation: verb } }] })
    requireFact(this.phase === 'RESERVED' && equal(ack, { version: 1, agentId, policyDigest })
      && equal(worker, this.stream.process))
    this.owner.control.commit({ kind: 'READY', ack, streamId: this.stream.streamId, worker })
    this.phase = 'READY'
    return true
  }

  mint({ messageId, messageDigest }) {
    requireFact(this.phase === 'READY' && text(messageId) && isDigest(messageDigest) && !this.owner.used.has(messageId))
    this.owner.used.add(messageId)
    this.messageId = messageId
    this.messageDigest = messageDigest
    const { agentId, params, transition, handoff } = this.input
    this.transfer('RECEIVE', handoff, { agentId, params, transition }, 'OK')
    this.owner.control.commit({ kind: 'MINT', messageId, messageDigest, streamId: this.stream.streamId })
    this.phase = 'MINT'
    return true
  }

  flush(ack) {
    fields(ack, 'rowDigest count messageId')
    requireFact(ack.messageId === this.messageId && this.phase !== 'FLUSH')
    this.stream.flush(ack)
    const rows = this.stream.events
    const inserted = rows.filter(e => e.type === 'agent/inbox/spliced').flatMap(e => e.data.inserted)
    const messages = rows.filter(e => e.type === 'user/message')
    requireFact(inserted.length === 1 && messages.length === 1 && inserted[0].id === this.messageId
      && digest(raw(inserted[0])) === this.messageDigest && digest(raw(messages[0].data)) === this.messageDigest, 'PROVENANCE')
    const result = rows.filter(e => e.type === 'tool/result')
    const calls = rows.filter(e => e.type === 'tool/call')
    if (this.phase === 'RETURNED') {
      const message = result[0]?.data.message
      requireFact(result.length === 1 && calls.length === 1 && message?.source.callId === this.callId
        && !message.content[0].isError)
      this.tool('PRESENT', raw(message), 'OK')
      this.tool('SETTLE', encode({ messageId: message.id, callId: this.callId }), 'OK')
    }
    if (this.phase === 'MODEL' && this.stream.step === '1') {
      const call = calls[0]?.data
      requireFact(calls.length === 1 && call.name === toolName && text(call.callId) && text(call.arguments))
      requireFact(this.callId === call.callId && this.arguments === call.arguments, 'TOOL_MISMATCH')
      this.phase = 'PLANNED'
    } else if (this.phase === 'MODEL' && this.stream.step === '2') {
      requireFact(rows.at(-1).type === 'turn/end' && rows.at(-1).data.reason.kind === 'completed'
        && calls.length === 1 && result.length === 1)
      this.phase = 'DONE'
    } else {
      requireFact(['MINT', 'RETRY', 'RETURNED'].includes(this.phase))
      this.phase = 'FLUSH'
    }
    return { rowDigest: ack.rowDigest }
  }

  async model(body) {
    requireFact(this.phase === 'FLUSH')
    const response = await model(this, body)
    this.phase = response.status === 200 ? 'MODEL' : 'RETRY'
    return response
  }

  policy({ callId, allowed }) {
    requireFact(this.phase === 'PLANNED' && this.callId === callId)
    this.tool('POLICY', encode({ callId, allowed }), allowed ? 'OK' : 'DENIED')
    requireFact(allowed === true)
    this.phase = 'ALLOWED'
    return true
  }

  enter({ callId, args }) {
    requireFact(this.phase === 'ALLOWED' && this.callId === callId
      && equal(args, { operation: verb, ...this.input.transition }))
    this.tool('ENTER', encode(args), 'OPEN')
    this.phase = 'ENTERED'
    return true
  }

  async relay({ callId, params }) {
    const { owner, stream, config, input } = this
    requireFact(this.phase === 'ENTERED' && callId === this.callId && equal(params, {
      capabilityId: toolName, operation: verb, args: input.transition,
    }))
    const { root } = config
    const { turnExecutionId } = this.params
    const payload = { agentId: input.agentId, turnExecutionId, callId, params }
    this.tool('INPUT', encode(payload), 'OPEN', 'rpc.request')
    const senderKey = stream.nextKey
    const handoff = owner.signer.issue('HANDOFF', {
      wireProfile: profile, schemaVersion: '1', tenantId: root[0], environmentId: root[1], rootSet: [root],
      parentEventIds: [[root, stream.last]], senderKey, launchId: randomUUID(), operationId: this.toolInvocationId,
      invocationId: randomUUID(), attemptOrdinal: '1', producerEpoch: '1', retryOf: null,
      sender: 'harness', recipient: 'core', routeId: 'agent-core/broker', actorPrincipalId: stream.agent.principalId,
      inputDigest: hash(payload), issuedAt: timestamp(), expiresAt: String(Math.min(Date.now() + 60000, Number(config.expiresAt))),
    })
    this.transfer('SEND', handoff, payload, 'OPEN')
    this.beforeEffect()
    stream.observe('TOOL', this.toolInvocationId, 'INPUT', encode(payload))
    const response = await owner.broker({ ...payload, handoff })
    inspect(encode(response), config.modelKey)
    stream.observe('TOOL', this.toolInvocationId, 'OUTPUT', encode(response))
    this.transfer('SETTLE', handoff, response, 'OK')
    this.tool('OUTPUT', encode(response), 'OK', 'rpc.response')
    requireFact(response.ok === true && response.result.ok === true && Object.hasOwn(response.result, 'result'))
    this.response = response.result
    this.phase = 'RELAYED'
    return response
  }

  returned({ callId, body }) {
    const bytes = binary(body)
    requireFact(this.phase === 'RELAYED' && this.callId === callId && equal(JSON.parse(bytes), this.response))
    this.tool('RETURN', bytes, 'OK')
    this.phase = 'RETURNED'
    return true
  }

  finish(result, exit) {
    this.check()
    const { agentId, params, handoff } = this.input
    const last = this.stream.events.findLast(e => e.type === 'assistant/message').data.message
    requireFact(this.phase === 'DONE' && result.messageId === this.messageId
      && text(result.reply) && result.reply === last.content.map(block => block.text).join(''))
    this.stream.write('SESSION', 'CLOSE', { eventType: null, messageIds: [] },
      encode({ ...exit, process: this.stream.process, replyDigest: digest(Buffer.from(result.reply)) }), 'OK')
    const receipt = {
      ...result, turnExecutionId: params.turnExecutionId, agentId, sessionId: 'main', trajectoryEpoch: this.stream.epoch,
    }
    this.transfer('SETTLE', handoff, receipt, 'OK')
    this.owner.control.commit({ kind: 'CLOSED', streamId: this.stream.streamId, digest: hash(this.stream.verify()) })
    return receipt
  }
}

export async function dispatch(owner, input, stream) {
  const run = new Run(owner, input, stream)
  run.check()
  const { agentId, params, transition } = input
  const { coreRoot, model, baseURL } = owner.config
  const { cwd, home } = stream.agent
  const child = spawn(process.execPath, [workerPath], {
    cwd, env: {
      HOME: home, DSH_HOME: home, DSH_AGENT_ID: agentId, DSH_TELEMETRY_DISABLED: '1',
    }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], signal: run.signal, killSignal: 'SIGKILL',
  })
  const exit = new Promise(resolve => {
    child.once('error', () => { if (!child.pid) resolve([]) })
    child.once('close', (code, signal) => resolve([code, signal]))
  })
  let busy = false
  let failed = false
  const handlers = Object.fromEntries(['ready', 'mint', 'flush', 'model', 'policy', 'enter', 'relay', 'returned'].map(name => [
    name, async value => {
      requireFact(!busy && !failed)
      busy = true
      try {
        run.check()
        const result = await run[name](value)
        run.check()
        return result
      } catch (error) {
        failed = true
        throw error
      } finally {
        busy = false
      }
    },
  ]))
  const peer = channel(child.stdio[3], handlers)
  try {
    requireFact(Number.isSafeInteger(child.pid) && child.pid > 0 && child.pid !== process.pid && !stream.process)
    const assignment = { ...stream.worker, ownerGeneration: owner.ownerGeneration }
    stream.process = { ...assignment, pid: child.pid, ownerPid: process.pid }
    owner.control.commit({ kind: 'SPAWNED', streamId: stream.streamId, worker: stream.process })
    const result = await peer.call('run', { agentId, params, transition, coreRoot, deps: dependencies(),
      model, baseURL, sessionRoot: stream.sessionRoot, assignment })
    await peer.close()
    const [code, signal] = await exit
    requireFact(!failed && !busy && code === 0 && signal === null && child.exitCode === code && child.signalCode === signal)
    const status = { exitCode: code, signal }
    owner.control.commit({ kind: 'EXITED', streamId: stream.streamId, worker: stream.process, ...status })
    return run.finish(result, status)
  } finally {
    peer.stop()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
}
