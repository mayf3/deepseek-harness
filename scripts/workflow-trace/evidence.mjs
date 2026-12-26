/** Append-only native observations. Partition enumeration and custody use separate durable files. */
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { binary, decode, digest, encode, equal, hash, live, requireFact, text, timestamp } from './wire.mjs'

const maxSession = 6 * 1024 * 1024
const maxJournal = 64 * 1024 * 1024
export const pageBudget = 960 * 1024
const mask = constants.O_NOFOLLOW
const traceKinds = ['SESSION', 'TRANSFER', 'MODEL', 'TOOL']
const nullCoord = { seq: null, turn: null, step: null }

export function privateDirectory(path) {
  mkdirSync(path, { mode: 0o700 })
  requireFact(lstatSync(path).isDirectory() && (lstatSync(path).mode & 0o077) === 0)
}

export function flushDir(path) {
  const fd = openSync(path, constants.O_RDONLY | mask)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function readBound(path, max) {
  const fd = openSync(path, constants.O_RDONLY | mask)
  try {
    const file = fstatSync(fd)
    requireFact(file.isFile() && file.nlink === 1 && file.size <= max, 'RESOURCE_LIMIT')
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function lines(bytes) {
  requireFact(bytes.length && bytes.at(-1) === 10)
  const rows = []
  for (let offset = 0; offset < bytes.length;) {
    const end = bytes.indexOf(10, offset)
    requireFact(end > offset)
    rows.push(bytes.subarray(offset, end + 1))
    offset = end + 1
  }
  return rows
}

export class Journal {
  #length = 0
  #latest = null
  #fd
  constructor(path) {
    this.path = path
    this.#fd = openSync(path, 'wx', 0o600)
  }

  commit(record) {
    const row = { previous: this.#latest, at: timestamp(), record }
    const bytes = encode(row)
    requireFact(bytes.length + this.#length < maxJournal, 'RESOURCE_LIMIT')
    const current = fstatSync(this.#fd)
    const path = lstatSync(this.path)
    requireFact(current.size === this.#length && current.ino === path.ino && current.nlink === 1
      && path.isFile() && (path.mode & 0o077) === 0)
    writeFileSync(this.#fd, Buffer.concat([bytes, Buffer.from('\n')]))
    fsyncSync(this.#fd)
    this.#length += bytes.length + 1
    this.#latest = digest(bytes)
  }

  read() {
    const raw = readBound(this.path, maxJournal)
    requireFact(raw.length === this.#length && fstatSync(this.#fd).ino === lstatSync(this.path).ino)
    let previous = null
    const records = raw.length ? lines(raw).map(line => {
      const bytes = line.subarray(0, -1)
      const row = decode(bytes)
      requireFact(row.previous === previous, 'BROKEN_CHAIN')
      previous = digest(bytes)
      return row.record
    }) : []
    requireFact(previous === this.#latest, 'ROLLBACK')
    return records
  }

  close() { closeSync(this.#fd) }
}

export function rawObject(record) {
  let offset = 0
  const bytes = Buffer.concat(record.chunkMap.map(chunk => {
    requireFact(chunk.offset === String(offset))
    const part = binary(chunk.data)
    requireFact(String(part.length) === chunk.byteLength && digest(part) === chunk.sha256)
    offset += part.length
    return part
  }))
  requireFact(String(bytes.length) === record.byteLength && digest(bytes) === record.sha256)
  return bytes
}

/** WTI/1 hashes the transmitted member, never a rehydrated version of it. */
export function wireEvent(event) {
  if (encode(event).length + 1 <= pageBudget) return event
  const objects = event.objects.map(object => ({
    ...object, chunkMap: object.chunkMap.map(piece => ({ ...piece, data: null })),
  }))
  const row = { ...event, objects }
  requireFact(encode(row).length + 1 <= pageBudget, 'RESOURCE_LIMIT')
  return row
}

function object(stage, bytes, expiresAt, mediaType) {
  const chunkMap = []
  for (let offset = 0; offset < bytes.length; offset += 262144) {
    const part = bytes.subarray(offset, offset + 262144)
    chunkMap.push({ offset: String(offset), byteLength: String(part.length),
      sha256: digest(part), data: part.toString('base64url') })
  }
  const byteLength = String(bytes.length)
  const sha256 = digest(bytes)
  return {
    objectId: randomUUID(), sourceVersion: '1', stage, mediaType, encoding: 'base64url',
    byteLength, sha256, classification: 'CONTROLLED', expiresAt,
    chunkMap,
  }
}

function messageIds(event) {
  const { type, data } = event
  if (type === 'agent/inbox/spliced') return data.inserted.map(message => message.id)
  if (type === 'user/message') return [data.id]
  return data.message?.id ? [data.message.id] : []
}

export function sessionBytes(root) {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true })
  requireFact(entries.every(entry => entry.isDirectory() || entry.isFile()))
  const files = entries.filter(entry => entry.isFile())
  requireFact(files.length === 1 && files[0].name === 'session.jsonl', 'SESSION_LAYOUT')
  const path = join(files[0].parentPath, files[0].name)
  return readBound(path, maxSession)
}

export class Stream {
  #index = 0
  #prefix = Buffer.alloc(0)
  #rows = []
  #coordinates = nullCoord
  #last = null
  constructor(config, agent) {
    this.config = config
    this.agent = agent
    this.continuation = config.continuation === 'WEC1-004' && config.agents[0] === agent
    this.turn = 1
    this.epoch = randomUUID()
    this.streamId = randomUUID()
    this.worker = {
      agentId: agent.agentId, streamId: this.streamId, trajectoryEpoch: this.epoch,
      processGeneration: '1', workerId: randomUUID(),
    }
    this.sessionRoot = join(agent.home, 'sessions')
    this.producer = {
      routeId: 'session/prompt', streamId: this.streamId, writerEpoch: '1', allowedFactKinds: traceKinds,
    }
    this.log = new Journal(join(config.store, this.streamId + '.ndjson'))
    this.transport = new Journal(join(config.store, this.streamId + '.transport.ndjson'))
  }

  observe(kind, invocationId, stage, bytes) {
    this.transport.commit({ kind, invocationId, stage, byteLength: String(bytes.length), sha256: digest(bytes) })
  }

  get nextKey() {
    return ['harness', this.streamId, '1', String(this.#index + 1), '0']
  }

  write(kind, stage, extra, bytes, outcome, options = {}) {
    live(this.config.expiresAt)
    requireFact(traceKinds.includes(kind) && bytes.length <= maxSession)
    const { handoff = null, mediaType = 'application/json' } = options
    const root = this.config.root
    const eventKey = this.nextKey
    const native = {
      version: '1', agentId: this.agent.agentId, sessionId: 'main', trajectoryEpoch: this.epoch,
      ...this.#coordinates, invocationId: null, outcome, ...extra,
    }
    const parents = []
    if (kind === 'TRANSFER' && stage === 'RECEIVE') {
      const { senderKey, launchId, invocationId } = handoff.body
      parents.push([root, senderKey, root, eventKey, 'HANDOFF', launchId, invocationId, '0'])
    } else if (this.#last) {
      parents.push([root, this.#last, root, eventKey, 'NEXT', null, null, '0'])
    }
    const objects = [object(stage, bytes, this.config.expiresAt, mediaType)]
    this.log.commit({ eventKey, root, kind, stage, native, parents, handoff, objects })
    this.#index++
    this.#last = eventKey
    return eventKey
  }

  get last() { return this.#last }
  get events() { return this.#rows }
  get step() { return this.#coordinates.step }

  prefix() {
    requireFact(this.continuation && this.turn === 1 && !this.idlePrefix
      && this.#prefix.equals(sessionBytes(this.sessionRoot)))
    this.idlePrefix = { count: this.#rows.length, digest: digest(this.#prefix) }
    return this.idlePrefix
  }

  nextTurn() {
    requireFact(this.continuation && this.turn === 1 && this.idlePrefix.count === this.#rows.length
      && this.#prefix.equals(sessionBytes(this.sessionRoot)) && this.idlePrefix.digest === digest(this.#prefix))
    this.turn++
    this.#coordinates = { ...this.#coordinates, turn: null, step: null }
  }

  flush(ack) {
    const raw = sessionBytes(this.sessionRoot)
    requireFact(raw.subarray(0, this.#prefix.length).equals(this.#prefix) && digest(raw) === ack.rowDigest)
    const [header, ...rows] = lines(raw)
    const native = JSON.parse(header)
    requireFact(native.id === 'main' && native.type === 'session' && native.version === 0
      && native.cwd === this.agent.cwd && !native.parentSession && !native.seedLength)
    requireFact(String(rows.length) === ack.count && rows.length > this.#rows.length, 'STALE_FLUSH')
    if (!this.#prefix.length) {
      this.write('SESSION', 'OPEN', { eventType: 'session', messageIds: [] }, header, 'OK')
    }
    for (const line of rows.slice(this.#rows.length)) {
      const event = JSON.parse(line)
      const { type, data, seq } = event
      requireFact(seq === this.#rows.length && text(type) && !type.startsWith('subagent/'))
      const turn = data.turn ?? null
      const step = data.step ?? null
      if (turn !== null) requireFact(turn === this.turn)
      if (step !== null) requireFact(step === 1 || step === 2)
      this.#coordinates = {
        seq: String(seq),
        turn: turn === null ? this.#coordinates.turn : String(turn),
        step: step === null ? this.#coordinates.step : String(step),
      }
      this.write('SESSION', 'EVENT', { eventType: type, messageIds: messageIds(event) }, line, 'OK')
      this.#rows.push(event)
    }
    this.#prefix = raw
    this.write('SESSION', 'FLUSH', { eventType: null, messageIds: [] }, encode(ack), 'OK')
  }

  verify() {
    const raw = sessionBytes(this.sessionRoot)
    const [header, ...body] = lines(raw)
    const events = this.log.read()
    const native = events.filter(e => e.kind === 'SESSION' && e.stage === 'EVENT')
    requireFact(native.length === body.length && body.length === this.#rows.length && raw.equals(this.#prefix))
    const open = events.filter(e => e.kind === 'SESSION' && e.stage === 'OPEN')
    requireFact(open.length === 1 && rawObject(open[0].objects[0]).equals(header))
    const rows = body.map((bytes, i) => {
      const parsed = JSON.parse(bytes)
      const item = native[i]
      requireFact(parsed.seq === i && item.native.seq === String(i) && item.native.eventType === parsed.type
        && equal(item.native.messageIds, messageIds(parsed)) && rawObject(item.objects[0]).equals(bytes))
      return { seq: String(i), eventType: parsed.type, sha256: digest(bytes) }
    })
    requireFact(events.length === this.#index)
    const objects = events.flatMap(({ kind, stage, native, objects }, i) => {
      requireFact(equal(events[i].eventKey, ['harness', this.streamId, '1', String(i + 1), '0']))
      return objects.map(obj => {
        rawObject(obj)
        return { kind, stage, invocationId: native.invocationId, byteLength: obj.byteLength, sha256: obj.sha256 }
      })
    })
    const observations = this.transport.read()
    const actual = objects.filter(row =>
      (row.kind === 'MODEL' && ['SEND', 'CHUNK'].includes(row.stage)) ||
      (row.kind === 'TOOL' && ['INPUT', 'OUTPUT'].includes(row.stage)))
    requireFact(equal(actual, observations), 'TRANSPORT_MISMATCH')
    const deliveries = events.filter(e => e.kind === 'TRANSFER' && e.stage === 'RECEIVE')
    requireFact(deliveries.length === (this.continuation ? 2 : 1) && deliveries[0] === events[0])
    if (this.continuation) {
      const { count, digest: checksum } = this.idlePrefix
      const cut = events.indexOf(deliveries[1])
      requireFact(count > 0 && count < body.length && checksum === digest(Buffer.concat([header, ...body.slice(0, count)])))
      verifyNative(this.#rows.slice(0, count), events.slice(0, cut), 1, true)
      verifyNative(this.#rows.slice(count), events.slice(cut), 2, false)
    } else verifyNative(this.#rows, events, 1, false)
    const closed = events.filter(e => e.kind === 'SESSION' && e.stage === 'CLOSE')
    const reply = this.#rows.findLast(e => e.type === 'assistant/message').data.message.content.map(b => b.text).join('')
    requireFact(closed.length === 1 && this.process && equal(decode(rawObject(closed[0].objects[0])), {
      exitCode: 0, signal: null, process: this.process, replyDigest: digest(Buffer.from(reply)),
    }))
    return {
      ...this.process, sessionSha256: digest(raw), rows, objects,
      ledgerDigest: hash(events.map(event => [event.eventKey, hash(event)])),
      censusDigest: hash(events.map(event => [event.eventKey, hash(wireEvent(event))])),
    }
  }
}

/** Reconcile independent native sequences with physical attempts before naming a final cut. */
function verifyNative(rows, events, turn, defer) {
  const of = type => rows.filter(row => row.type === type)
  const order = rows.filter(e => !['assistant/chunk', 'llm/retry', 'llm/retry-started'].includes(e.type)).map(e => e.type)
  const initial = turn === 1 ? ['request/header', 'request/context'] : []
  const withTool = ['tool/call', 'tool/result', 'step/end', 'step/start', 'assistant/message']
  requireFact(equal(order, [
    'agent/inbox/spliced', 'turn/start', 'agent/inbox/spliced', 'step/start', 'user/message',
    ...initial, 'assistant/message', ...(defer ? [] : withTool), 'step/end', 'turn/end',
  ]), 'NATIVE_ORDER')
  const [received, response] = events.filter(e => e.kind === 'TRANSFER' && e.handoff?.body.sender === 'core')
  requireFact(received === events[0] && response === events.at(-1) && response.stage === 'SETTLE'
    && equal(received.handoff, response.handoff) && received.native.messageId === of('user/message')[0].data.id
    && rows.every(row => row.data.turn === undefined || row.data.turn === turn))
  const [inbox, claim] = of('agent/inbox/spliced').map(row => row.data)
  requireFact(inbox.target === 'next-turn' && inbox.inserted.length === 1 && !inbox.removedCount
    && claim.target === 'next-turn' && claim.removedCount === 1 && !claim.outcome && !claim.inserted.length)
  requireFact(of('step/start').every((row, i) => row.data.step === i + 1))
  const models = events.filter(e => e.kind === 'MODEL')
  const sends = models.filter(e => e.stage === 'SEND')
  requireFact(sends.length === of('assistant/chunk').filter(e => e.data.chunk.type === 'finish').length
    && sends.every(e => e.native.turn === String(turn)))
  const retries = of('llm/retry')
  const started = of('llm/retry-started')
  const retried = sends.filter(e => e.native.retryOf !== null)
  requireFact(retries.length === started.length && retries.length === retried.length)
  for (const [i, retry] of retries.entries()) {
    const id = retry.data.retryId
    requireFact(text(id) && started[i].data.retryId === id && retry.seq < started[i].seq
      && retried[i].native.step === String(retry.data.step) && Number(retried[i].native.seq) >= started[i].seq)
  }
  for (const [i, send] of sends.entries()) {
    const n = send.native
    const group = models.filter(e => e.native.invocationId === n.invocationId)
    requireFact(group[0].stage === 'PREPARE' && group[1] === send && group[2].stage === 'RECEIVE'
      && group.length > 4 && group.slice(3, -1).every(row => row.stage === 'CHUNK')
      && group.at(-1).stage === 'SETTLE')
    const ok = group.at(-1).native.outcome === 'OK'
    requireFact(group.at(-1).native.statusCode === (ok ? '200' : '503'))
    if (!ok) requireFact(sends[i + 1]?.native.retryOf === n.invocationId)
    if (n.retryOf) requireFact(sends[i - 1]?.native.invocationId === n.retryOf)
  }
  const tools = events.filter(e => e.kind === 'TOOL')
  if (defer) {
    requireFact(!tools.length && events.filter(e => e.kind === 'TRANSFER').length === 2
      && of('assistant/message')[0].data.message.content.every(b => b.type === 'text'))
    return
  }
  requireFact(tools.map(e => e.stage).join(',') === 'ARGUMENTS,POLICY,ENTER,INPUT,OUTPUT,RETURN,PRESENT,SETTLE')
  const call = of('tool/call')[0].data
  const planned = of('assistant/message')[0].data.message.content.filter(b => b.type === 'tool-call')
  requireFact(planned.length === 1 && planned[0].id === call.callId && planned[0].arguments === call.arguments
    && Buffer.from(call.arguments).equals(rawObject(tools[0].objects[0]))
    && tools.every(item => item.native.callId === call.callId && item.native.invocationId === tools[0].native.invocationId))
}
