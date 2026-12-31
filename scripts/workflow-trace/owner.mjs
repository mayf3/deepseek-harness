/** Private Harness authority. No socket listener, inherited environment configuration or public API. */
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { channel, inherited } from './ipc.mjs'
import { Journal, Stream, flushDir, privateDirectory } from './evidence.mjs'
import { fixtures, measureBuild } from './installation.mjs'
import { dispatch } from './execute.mjs'
import { Reader } from './reader.mjs'
import {
  checkKey, digest, distinct, equal, fields, hash, isDigest, isId, issuer, live, ordinal, policy, profile,
  requireFact, text, verified,
} from './wire.mjs'

process.umask(0o077)
const configKeys = 'root domainId coreRoot buildDigest store agents model baseURL modelKey modelCaFile coreKeys context policyVersion expiresAt'
const grantKeys = 'tenantId environmentId actorPrincipalId clientId sourceClientId agentId recipient channelId purpose runId view authEpoch'

function install(cfg) {
  const five = cfg.profile === 'podcast-five'
  const pair = ['author-review', 'author-return'].includes(cfg.profile)
  fields(cfg, configKeys + (five || pair ? ' profile' : cfg.continuation === 'WEC1-004' ? ' continuation' : ''))
  const { root, domainId, agents, context, model, modelKey, baseURL, coreRoot, expiresAt, coreKeys, store } = cfg
  live(expiresAt)
  requireFact(Array.isArray(root) && root.length === 4 && root.every(text) && isId(root[2]) && ordinal(root[3])
    && root[3] !== '0' && text(domainId) && cfg.policyVersion === policy)
  fields(context, grantKeys + (Object.hasOwn(context, 'deliveryId') ? ' deliveryId' : ''))
  requireFact(context.tenantId === root[0] && context.environmentId === root[1] && context.view === 'FULL'
    && Object.keys(context).every(k => text(context[k]) || (k === 'agentId' && context[k] === null)))
  if (five || pair) {
    requireFact(isId(context.runId) && root[0] === 'lab-' + context.runId
      && root[1].startsWith('isolated-') && isId(root[1].slice('isolated-'.length)) && root[3] === '1'
      && context.purpose === 'workflow-debug' && context.recipient === 'managed-reader')
  }
  requireFact(Array.isArray(agents) && agents.length === (five ? 5 : 2) && distinct(agents.map(a => a.agentId))
    && distinct(agents.map(a => a.principalId)))
  for (const item of agents) {
    fields(item, 'agentId principalId cwd home')
    if (five || pair) requireFact(isId(item.principalId) && item.principalId !== context.actorPrincipalId
      && item.agentId !== context.agentId)
    requireFact(/^agt_[A-Za-z0-9_-]+$/.test(item.agentId) && text(item.principalId)
      && realpathSync(item.cwd) === item.cwd && readdirSync(item.cwd).length === 0)
  }
  const paths = [store, ...agents.flatMap(a => [a.home, a.cwd])]
  for (const path of paths) {
    requireFact(isAbsolute(path) && resolve(path) === path && realpathSync(dirname(path)) === dirname(path)
      && paths.filter(p => (p + sep).startsWith(path + sep)).length === 1)
  }
  requireFact(cfg.buildDigest === measureBuild(coreRoot) && text(model) && text(modelKey) && modelKey.length >= 12
    && /^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(baseURL) && new URL(baseURL).origin + '/v1' === baseURL
    && isAbsolute(cfg.modelCaFile))
  const ca = readFileSync(cfg.modelCaFile)
  requireFact(ca.length < 65536 && ca.includes('BEGIN CERTIFICATE') && !ca.includes('PRIVATE KEY'))
  const forbidden = fixtures(coreRoot)
  fields(coreKeys, 'HANDOFF REQUEST')
  const keys = Object.fromEntries(Object.entries(coreKeys).map(([kind, k]) => [
    kind, { id: k.id, publicKey: checkKey(k, forbidden) },
  ]))
  requireFact(coreKeys.REQUEST.id !== coreKeys.HANDOFF.id && coreKeys.REQUEST.key !== coreKeys.HANDOFF.key)
  return { config: { ...cfg, ca }, keys }
}

const owner = { state: 'COLD', parked: new Map(), used: new Set(), abort: new AbortController(), active: () => peer.active() }
const stop = async () => {
  if (owner.state === 'CLOSED') return
  owner.abort.abort()
  owner.state = 'CLOSED'
  await Promise.all([...owner.parked.values()].map(item => item.session.stop()))
  for (const record of [...(owner.streams ?? []).flatMap(s => [s.log, s.transport]), owner.control, owner.custody, owner.audit]) {
    record?.close()
  }
}

function start(cfg) {
  requireFact(owner.state === 'COLD')
  owner.state = 'STARTING'
  const { config, keys } = install(cfg)
  const { agents, store, buildDigest } = config
  privateDirectory(store)
  for (const agent of agents) {
    privateDirectory(agent.home)
    privateDirectory(join(agent.home, 'sessions'))
  }
  owner.config = config
  owner.keys = keys
  owner.signer = issuer()
  owner.custodyKeys = Object.fromEntries(['SEAL', 'CANDIDATE'].map(kind => {
    const key = owner.signer.keys[kind]
    return [kind, { id: key.id, publicKey: checkKey(key, []) }]
  }))
  owner.control = new Journal(join(store, 'control.ndjson'))
  owner.custody = new Journal(join(store, 'checkpoint.ndjson'))
  owner.audit = new Journal(join(store, 'audit.ndjson'))
  owner.streams = agents.map(a => new Stream(config, a))
  const slots = config.profile === 'author-review' ? [0, 0, 0, 0, 1]
    : config.profile === 'author-return' ? [0, 0, 0, 0, 1, 0]
    : config.continuation ? [0, 0, 1] : owner.streams.map((_, i) => i)
  owner.schedule = slots.map(i => owner.streams[i])
  for (const s of owner.streams) s.visits = owner.schedule.flatMap((v, i) => v === s ? [i + 1] : [])
  const workers = owner.streams.map(stream => stream.worker)
  const ownerGeneration = randomUUID()
  requireFact(distinct(workers.map(worker => worker.workerId)))
  owner.ownerGeneration = ownerGeneration
  const catalog = { version: '1', sourceVersion: buildDigest, policyVersion: policy,
    producers: owner.streams.map(s => s.producer) }
  owner.catalog = catalog
  owner.control.commit({
    ...(config.profile ? { profile: config.profile } : {}),
    kind: 'OPEN', buildDigest, root: config.root, catalog, bind: hash(config.context),
    workers, ownerGeneration, ownerPid: process.pid,
    agents: agents.map((a, i) => [a.agentId, a.principalId, owner.streams[i].epoch]),
    model: config.model, caDigest: digest(config.ca), publicKeys: owner.signer.keys, coreKeys: config.coreKeys,
  })
  flushDir(store)
  flushDir(dirname(store))
  owner.index = 0
  owner.state = 'OPEN'
  owner.broker = input => peer.call('broker', input)
  owner.verify = verify
  owner.reader = new Reader(owner)
  owner.inspection = randomUUID()
  return { keys: owner.signer.keys, catalog, buildDigest, workers, ownerGeneration, inspection: owner.inspection }
}

async function prompt(input) {
  requireFact(owner.state === 'OPEN' && owner.index < owner.schedule.length)
  owner.state = 'RUNNING'
  try {
    const result = await dispatch(owner, input, owner.schedule[owner.index])
    owner.index++
    owner.state = 'OPEN'
    return result
  } catch (error) {
    if (!owner.abort.signal.aborted) {
      owner.state = 'FAULT'
      owner.control.commit({ kind: 'UNRESOLVED', streamId: owner.schedule[owner.index].streamId })
    }
    throw error
  }
}

function census() {
  const control = owner.control.read()
  requireFact(owner.config.buildDigest === measureBuild(owner.config.coreRoot))
  const [open] = control
  requireFact(open.kind === 'OPEN' && open.profile === owner.config.profile
    && open.ownerGeneration === owner.ownerGeneration && open.ownerPid === process.pid
    && equal(open.workers, owner.streams.map(s => s.worker)))
  const streams = owner.streams.map(s => s.verify())
  const deliveries = owner.streams.map(s => s.log.read().filter(e => e.kind === 'TRANSFER' && e.stage === 'RECEIVE'))
  let cursor = 1
  for (const [position, stream] of owner.schedule.entries()) {
    const index = owner.streams.indexOf(stream)
    const turn = stream.visits.indexOf(position + 1)
    const snapshot = streams[index]
    const received = deliveries[index][turn]
    const take = (kind, worker) => {
      const row = control[cursor++]
      requireFact(row.kind === kind && row.streamId === stream.streamId && (!worker || equal(row.worker, worker)))
      return row
    }
    const reservation = take('RESERVED', open.workers[index])
    requireFact(equal(reservation.handoff, received.handoff))
    if (turn === 0) {
      requireFact(equal(stream.process, { ...open.workers[index], pid: snapshot.pid,
        ownerPid: process.pid, ownerGeneration: open.ownerGeneration }))
      take('SPAWNED', stream.process)
      take('READY', stream.process)
    }
    const mint = take('MINT')
    requireFact(mint.messageId === received.native.messageId)
    if (turn + 1 < stream.visits.length) {
      const idle = take('IDLE', stream.process)
      requireFact(idle.messageId === mint.messageId && equal(idle.prefix, stream.idlePrefixes[turn])
        && idle.messageId !== deliveries[index][turn + 1].native.messageId)
    } else {
      const exit = take('EXITED', stream.process)
      requireFact(exit.exitCode === 0 && exit.signal === null && take('CLOSED').digest === hash(snapshot))
    }
  }
  requireFact(control.length === cursor)
  return { streams, checkpointDigest: hash([owner.catalog, control, streams]) }
}

function drain() {
  requireFact(owner.state === 'OPEN' && owner.index === owner.schedule.length && !owner.parked.size)
  owner.state = 'DRAINING'
  const { checkpointDigest } = census()
  owner.custody.commit({ checkpointDigest })
  owner.state = 'FENCED'
  return { checkpointDigest }
}

// The first record fixes execution. Later records prove releases of that same
// immutable prefix without adding reader activity to the execution digest.
function historyOf({ checkpointDigest, streams }) {
  const [checkpoint, ...records] = owner.custody.read()
  requireFact(equal(checkpoint, { checkpointDigest }))
  const seals = new Map()
  let head = null
  for (const record of records) {
    const { seal, sealDigest, manifest } = fields(record, 'seal sealDigest manifest')
    const proof = verified(seal, 'SEAL', owner.custodyKeys.SEAL)
    const cut = verified(proof.candidate, 'CANDIDATE', owner.custodyKeys.CANDIDATE)
    const { partitions, obligations, closure } = manifest
    requireFact(hash(seal) === sealDigest && proof.localProofDigest === hash(proof.candidate)
      && isDigest(proof.barrierVectorDigest) && isDigest(proof.closureDigest)
      && cut.wireProfile === profile && cut.sourceId === 'harness' && cut.domainId === owner.config.domainId
      && equal(cut.roots, [owner.config.root]) && cut.closed && cut.mode === 'FINAL' && !seals.has(cut.barrierId)
      && cut.catalogDigest === hash(owner.catalog) && equal(manifest.catalog, owner.catalog)
      && cut.manifestDigest === hash(manifest) && cut.cutDigest === hash([partitions, obligations, closure])
      && closure.checkpointDigest === checkpointDigest && !manifest.gaps.length && partitions.length === streams.length)
    for (const [i, part] of partitions.entries()) {
      const { streamId, writerEpoch } = owner.catalog.producers[i]
      requireFact(part.streamId === streamId && part.writerEpoch === writerEpoch && streams[i].streamId === streamId
        && part.firstSeq === '1' && part.lastSeq === part.count && part.count === String(streams[i].objects.length)
        && part.membersDigest === streams[i].censusDigest && part.previousSealDigest === head)
    }
    seals.set(cut.barrierId, seal)
    head = sealDigest
  }
  return { seals, head }
}

function verify() {
  requireFact(owner.state === 'FENCED')
  live(owner.config.expiresAt)
  try {
    const result = census()
    return { result, history: historyOf(result) }
  } catch (error) {
    owner.state = 'FAULT'
    throw error
  }
}

const peer = channel(inherited(), {
  start, prompt, drain,
  // Installer-only, single-use census before any source read. The reader's
  // internal custody checks continue on every subsequent signed operation.
  verify(inspection, onSend) {
    requireFact(owner.state === 'FENCED' && isId(inspection) && owner.inspection === inspection)
    owner.inspection = null
    const { result } = verify()
    const record = { releaseId: randomUUID(), bind: hash(owner.config.context), digest: hash(result) }
    owner.audit.commit({ ...record, kind: 'INSPECTION_ADMIT' })
    owner.inspecting = true
    onSend(() => {
      requireFact(owner.state === 'FENCED' && owner.active())
      live(owner.config.expiresAt)
    }, delivered => {
      owner.inspecting = false
      if (!delivered) owner.state = 'FAULT'
      owner.audit.commit({ ...record, kind: delivered ? 'INSPECTION_SENT' : 'UNKNOWN' })
    })
    return result
  },
  request(input, guard) {
    owner.inspection = null
    requireFact(!owner.inspecting)
    return owner.reader.request(input, guard)
  },
  async close() {
    requireFact(owner.state !== 'RUNNING')
    owner.reader?.shutdown()
    await stop()
    return true
  },
}, () => {
  owner.reader?.shutdown()
  void stop()
})
