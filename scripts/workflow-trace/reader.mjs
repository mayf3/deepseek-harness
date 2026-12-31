/** Signed final snapshots over a fenced, single-root census. Every disclosure is single-use. */
import { randomUUID } from 'node:crypto'
import { pageBudget, wireEvent } from './evidence.mjs'
import {
  compare, distinct, encode, equal, fields, fresh, hash, isDigest, isId, issuanceWindow, live,
  ordinal, policy, profile, requireFact, text, verified,
} from './wire.mjs'

const sourceId = 'harness'
const participants = ['core', 'harness', 'svc']
const methods = {
  openInstanceSnapshot: 'workflowInstanceId rootRevision mode upstream',
  readPartition: 'sourceSnapshotId partition cursor',
  seal: 'sourceSnapshotId mode catalogDigest manifestDigest vector barrierVectorDigest closureDigest',
  hold: 'sourceSnapshotId snapshotId manifestDigest range',
  release: 'sourceSnapshotId holdId outcome',
}

function paginate(stream, sourceSnapshotId, pages, previousSealDigest) {
  function register(cursor, partition, index, items, nextCursor) {
    requireFact(!pages.has(cursor))
    const body = {
      sourceSnapshotId, partition, firstOrdinal: String(index), itemCount: String(items.length), items, nextCursor,
    }
    pages.set(cursor, { ...body, pageDigest: hash(body) })
  }
  const events = stream.log.read().map(event => {
    const member = wireEvent(event)
    if (member !== event) {
      for (const { objectId, sourceVersion, chunkMap } of event.objects) {
        const partition = ['object', objectId, sourceVersion]
        let cursor = objectId
        for (const [index, chunk] of chunkMap.entries()) {
          const next = index + 1 < chunkMap.length ? randomUUID() : null
          register(cursor, partition, index, [chunk], next)
          cursor = next
        }
      }
    }
    return member
  })
  const partition = [stream.streamId, '1']
  const first = randomUUID()
  let cursor = first
  for (let i = 0; i < events.length || i === 0;) {
    const items = []
    let size = 0
    while (i + items.length < events.length) {
      const row = events[i + items.length]
      size += encode(row).length + 1
      if (size > pageBudget) break
      items.push(row)
    }
    requireFact(items.length || !events.length, 'RESOURCE_LIMIT')
    const nextCursor = i + items.length < events.length ? randomUUID() : null
    register(cursor, partition, i, items, nextCursor)
    if (!nextCursor) break
    cursor = nextCursor
    i += items.length
  }
  const count = String(events.length)
  return {
    streamId: stream.streamId, writerEpoch: '1', firstSeq: '1', lastSeq: count, count, cursor: first,
    membersDigest: hash(events.map(event => [event.eventKey, hash(event)])), previousSealDigest,
  }
}

function freeze(owner, request, scopeDigest, checkpointDigest, previousSealDigest) {
  const { config, catalog, streams } = owner
  const { args, barrierId } = request
  const { root, domainId } = config
  requireFact(args.workflowInstanceId === root[2] && args.rootRevision === root[3] && args.mode === 'FINAL'
    && Array.isArray(args.upstream) && distinct(args.upstream) && args.upstream.every(isDigest))
  const sourceSnapshotId = randomUUID()
  const pages = new Map()
  const obligations = []
  for (const stream of streams) {
    const events = stream.log.read()
    const transfers = events.filter(e => e.kind === 'TRANSFER')
    let index = 0
    for (const [turn] of stream.visits.entries()) {
      const received = transfers[index++]
      requireFact(received.stage === 'RECEIVE' && args.upstream.includes(hash(received.handoff)))
      if (!stream.continuation || turn !== 0) {
        const sent = transfers[index++]
        const settled = transfers[index++]
        requireFact(sent.stage === 'SEND' && settled.stage === 'SETTLE' && equal(sent.handoff, settled.handoff)
          && equal(sent.handoff.body.senderKey, sent.eventKey))
        obligations.push({ launchId: sent.handoff.body.launchId, from: [root, sent.eventKey], to: null, status: 'SETTLED' })
      }
      const complete = transfers[index++]
      requireFact(complete.stage === 'SETTLE' && equal(complete.handoff, received.handoff))
    }
    requireFact(index === transfers.length)
  }
  const partitions = streams.map(stream => paginate(stream, sourceSnapshotId, pages, previousSealDigest))
  const closure = { protectedFromStart: true, admissionClosed: true, drained: true, fenced: true, checkpointDigest }
  const manifest = { catalog, partitions, obligations, closure, gaps: [] }
  const candidate = owner.signer.issue('CANDIDATE', {
    wireProfile: profile, sourceId, sourceSnapshotId, barrierId, roots: [root], domainId,
    mode: args.mode, view: request.context.view, purpose: request.context.purpose, policyVersion: policy,
    catalogDigest: hash(catalog), manifestDigest: hash(manifest), cutDigest: hash([partitions, obligations, closure]),
    scopeDigest, closed: true, ...issuanceWindow(config.expiresAt),
  })
  const allowed = new Set(partitions.map(p => p.cursor))
  return { candidate, manifest, pages, allowed, read: new Set(), input: hash(args) }
}

function seal(owner, cut, args, history) {
  const { candidate } = cut
  const c = candidate.body
  const { vector, barrierVectorDigest, closureDigest } = args
  requireFact(args.mode === c.mode && args.catalogDigest === c.catalogDigest && args.manifestDigest === c.manifestDigest
    && hash(vector) === barrierVectorDigest && isDigest(closureDigest) && cut.read.size === cut.pages.size)
  const member = [sourceId, c.sourceSnapshotId, hash(candidate)]
  requireFact(Array.isArray(vector) && vector.length === 4 && vector[0] === profile && vector[1] === c.barrierId
    && equal(vector[2], c.roots) && Array.isArray(vector[3]) && vector[3].length === 3)
  const rows = vector[3]
  requireFact(rows.every((r, i) => Array.isArray(r) && r.length === 3 && r[0] === participants[i] && text(r[1]) && isDigest(r[2]))
    && equal(rows, [...rows].sort(compare)) && distinct(rows.map(r => r[1])) && equal(rows[1], member))
  const proof = { candidate, localProofDigest: hash(candidate), barrierVectorDigest, closureDigest }
  const prior = history.seals.get(c.barrierId)
  if (prior) {
    requireFact(equal(prior.body, proof) && equal(cut.seal, prior))
    return { seal: prior }
  }
  const { manifest } = cut
  requireFact(!cut.seal && manifest.partitions.length === owner.streams.length
    && manifest.partitions.every(p => p.previousSealDigest === history.head), 'STALE_PREDECESSOR')
  // One synchronous writer. Do not publish a signature until its durable
  // predecessor and every partition have been checked again from custody.
  try {
    const value = owner.signer.issue('SEAL', proof)
    const sealDigest = hash(value)
    owner.custody.commit({ seal: value, sealDigest, manifest })
    requireFact(owner.verify().history.head === sealDigest)
    owner.audit.commit({ kind: 'SEAL', sourceSnapshotId: c.sourceSnapshotId, barrierVectorDigest,
      closureDigest, previousSealDigest: history.head, sealDigest })
    cut.seal = value
  } catch (error) {
    owner.state = 'FAULT'
    throw error
  }
  return { seal: cut.seal }
}

function hold(owner, cut, args, request) {
  const { range, snapshotId, manifestDigest } = args
  requireFact(cut.seal && !cut.hold && isDigest(snapshotId) && isDigest(manifestDigest))
  fields(range, 'partition firstOrdinal itemCount pageDigest')
  requireFact(ordinal(range.firstOrdinal) && ordinal(range.itemCount) && isDigest(range.pageDigest))
  const p = range.partition
  if (typeof p === 'string') {
    requireFact(['manifest', 'finished'].includes(p) && range.firstOrdinal === '0' && range.itemCount === '1')
  } else {
    requireFact(Array.isArray(p) && p[0] === 'source' && participants.includes(p[1]) &&
      ((p.length === 4 && text(p[2]) && ordinal(p[3]) && p[3] !== '0') ||
        (p.length === 5 && p[2] === 'object' && text(p[3]) && text(p[4]))))
    if (p[1] === sourceId) {
      const page = [...cut.pages.values()].find(v => v.pageDigest === range.pageDigest)
      requireFact(page && page.firstOrdinal === range.firstOrdinal && page.itemCount === range.itemCount
        && equal(page.partition, p.slice(2)))
    }
  }
  if (!cut.global) cut.global = hash([snapshotId, manifestDigest])
  requireFact(cut.global === hash([snapshotId, manifestDigest]))
  const result = { holdId: randomUUID(), expiresAt: String(Math.min(Number(request.expiresAt), Number(cut.candidate.body.expiresAt))) }
  owner.audit.commit({ kind: 'HELD', ...result, ...args, context: request.context })
  cut.hold = result
  return result
}

export class Reader {
  #cuts = new Map()
  #uncertain = false
  #busy = false
  constructor(owner) {
    this.owner = owner
  }

  shutdown() {
    for (const cut of this.#cuts.values()) {
      if (!cut.hold) continue
      this.owner.audit.commit({ kind: 'UNKNOWN', holdId: cut.hold.holdId })
      cut.hold = null
      this.#uncertain = true
    }
  }

  request(input, onSend) {
    const owner = this.owner
    requireFact(owner.state === 'FENCED' && !this.#busy && !this.#uncertain && owner.active())
    const body = verified(input, 'REQUEST', owner.keys.REQUEST)
    fields(body, 'wireProfile action sourceId barrierId requestId context issuedAt expiresAt args')
    const { action, barrierId, requestId, context, args } = body
    fresh(body, owner.config.expiresAt)
    requireFact(Number(body.expiresAt) - Number(body.issuedAt) <= 60000
      && body.wireProfile === profile && body.sourceId === sourceId && Object.hasOwn(methods, action))
    fields(args, methods[action])
    const { releaseId, ...scope } = context
    const expected = { ...owner.config.context }
    if (!expected.deliveryId) expected.deliveryId = scope.deliveryId
    const ids = [barrierId, requestId, scope.deliveryId, releaseId]
    requireFact(ids.every(isId) && distinct(ids) && equal(expected, scope)
      && !owner.used.has(requestId) && !owner.used.has(releaseId))
    owner.used.add(requestId)
    owner.used.add(releaseId)
    const held = [...this.#cuts.values()].find(snapshot => snapshot.hold)
    if (held) {
      live(held.hold.expiresAt)
      requireFact(action === 'release' && held.candidate.body.barrierId === barrierId)
    }
    const scopeDigest = hash(scope)
    const { result: census, history } = owner.verify()
    let cut = this.#cuts.get(barrierId)
    if (!cut) {
      requireFact(action === 'openInstanceSnapshot' && this.#cuts.size < 16)
      cut = freeze(owner, body, scopeDigest, census.checkpointDigest, history.head)
      this.#cuts.set(barrierId, cut)
    }
    const { candidate, manifest } = cut
    const { sourceSnapshotId, expiresAt } = candidate.body
    live(expiresAt)
    requireFact(candidate.body.scopeDigest === scopeDigest)
    if (action !== 'openInstanceSnapshot') requireFact(args.sourceSnapshotId === sourceSnapshotId)
    requireFact(manifest.closure.checkpointDigest === census.checkpointDigest)
    if (cut.seal) requireFact(equal(cut.seal, history.seals.get(barrierId)))
    owner.audit.read()
    const audit = { action, requestId, sourceSnapshotId, releaseId, scopeDigest, requestDigest: hash(input) }
    owner.audit.commit({ ...audit, kind: 'ADMIT', argsDigest: hash(args) })
    let result
    if (action === 'openInstanceSnapshot') {
      requireFact(cut.input === hash(args))
      result = { candidate, manifest }
    } else if (action === 'readPartition') {
      const page = cut.pages.get(args.cursor)
      requireFact(page && cut.allowed.has(args.cursor) && equal(page.partition, args.partition))
      if (page.nextCursor) cut.allowed.add(page.nextCursor)
      if (page.partition.length === 2) {
        for (const event of page.items) for (const object of event.objects) {
          if (object.chunkMap[0]?.data === null) cut.allowed.add(object.objectId)
        }
      }
      cut.read.add(args.cursor)
      result = page
    } else if (action === 'seal') result = seal(owner, cut, args, history)
    else if (action === 'hold') result = hold(owner, cut, args, body)
    else {
      const { holdId, outcome } = args
      requireFact(cut.hold && cut.hold.holdId === holdId && ['DELIVERED', 'ABORTED', 'UNKNOWN'].includes(outcome))
      live(cut.hold.expiresAt)
      owner.audit.commit({ kind: 'RELEASE', holdId, outcome })
      cut.hold = null
      if (outcome === 'UNKNOWN') this.#uncertain = true
      result = { released: true }
    }
    const response = owner.signer.issue('RESPONSE', {
      wireProfile: profile, action, sourceId, requestId, barrierId, requestDigest: audit.requestDigest, result,
    })
    requireFact(encode(response).length <= 1024 * 1024, 'RESOURCE_LIMIT')
    this.#busy = true
    onSend(() => {
      live(expiresAt)
      fresh(body, owner.config.expiresAt)
      requireFact(owner.active() && owner.state === 'FENCED')
    }, delivered => {
      this.#busy = false
      if (!delivered) this.#uncertain = true
      owner.audit.commit({ ...audit, kind: delivered ? 'SENT' : 'UNKNOWN' })
    })
    return response
  }
}
