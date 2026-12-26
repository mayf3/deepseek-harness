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
  fields(cfg, configKeys + (cfg.continuation === 'WEC1-004' ? ' continuation' : ''))
  const { root, domainId, agents, context, model, modelKey, baseURL, coreRoot, expiresAt, coreKeys, store } = cfg
  live(expiresAt)
  requireFact(Array.isArray(root) && root.length === 4 && root.every(text) && isId(root[2]) && ordinal(root[3])
    && root[3] !== '0' && text(domainId) && cfg.policyVersion === policy)
  fields(context, grantKeys + (Object.hasOwn(context, 'deliveryId') ? ' deliveryId' : ''))
  requireFact(context.tenantId === root[0] && context.environmentId === root[1] && context.view === 'FULL'
    && Object.keys(context).every(k => text(context[k]) || (k === 'agentId' && context[k] === null)))
  requireFact(Array.isArray(agents) && agents.length === 2 && distinct(agents.map(a => a.agentId))
    && distinct(agents.map(a => a.principalId)))
  for (const item of agents) {
    fields(item, 'agentId principalId cwd home')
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

const owner = { state: 'COLD', used: new Set(), abort: new AbortController(), active: () => peer.active() }
const stop = async () => {
  if (owner.state === 'CLOSED') return
  owner.abort.abort()
  owner.state = 'CLOSED'
  await owner.parked?.session.stop()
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
  const workers = owner.streams.map(stream => stream.worker)
  const ownerGeneration = randomUUID()
  requireFact(distinct(workers.map(worker => worker.workerId)))
  owner.ownerGeneration = ownerGeneration
  const catalog = { version: '1', sourceVersion: buildDigest, policyVersion: policy,
    producers: owner.streams.map(s => s.producer) }
  owner.catalog = catalog
  owner.control.commit({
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
  requireFact(owner.state === 'OPEN' && owner.index < owner.streams.length)
  owner.state = 'RUNNING'
  try {
    const result = await dispatch(owner, input, owner.streams[owner.index])
    if (!owner.parked) owner.index++
    owner.state = 'OPEN'
    return result
  } catch (error) {
    if (!owner.abort.signal.aborted) {
      owner.state = 'FAULT'
      owner.control.commit({ kind: 'UNRESOLVED', streamId: owner.streams[owner.index].streamId })
    }
    throw error
  }
}

function census() {
  const control = owner.control.read()
  requireFact(owner.config.buildDigest === measureBuild(owner.config.coreRoot))
  const [open] = control
  const extra = owner.config.continuation ? 3 : 0
  requireFact(control.length === 1 + 6 * owner.streams.length + extra && open.kind === 'OPEN'
    && open.ownerGeneration === owner.ownerGeneration && open.ownerPid === process.pid
    && equal(open.workers, owner.streams.map(s => s.worker)))
  const streams = owner.streams.map((s, index) => {
    const rows = control.filter(row => row.streamId === s.streamId)
    const snapshot = s.verify()
    const expected = s.continuation
      ? 'RESERVED,SPAWNED,READY,MINT,IDLE,RESERVED,MINT,EXITED,CLOSED'
      : 'RESERVED,SPAWNED,READY,MINT,EXITED,CLOSED'
    const offset = 1 + index * 6 + (index ? extra : 0)
    requireFact(rows.map(row => row.kind).join(',') === expected
      && rows.every((row, i) => row === control[offset + i]) && equal(rows[0].worker, open.workers[index])
      && [rows[1], rows[2], rows.at(-2)].every(row => equal(row.worker, s.process))
      && equal(s.process, { ...rows[0].worker, pid: snapshot.pid, ownerPid: process.pid, ownerGeneration: open.ownerGeneration })
      && rows.at(-2).exitCode === 0 && rows.at(-2).signal === null && rows.at(-1).digest === hash(snapshot))
    const received = s.log.read().filter(e => e.kind === 'TRANSFER' && e.stage === 'RECEIVE')
    requireFact(equal(received.map(e => e.handoff), rows.filter(r => r.kind === 'RESERVED').map(r => r.handoff))
      && equal(received.map(e => e.native.messageId), rows.filter(r => r.kind === 'MINT').map(r => r.messageId)))
    if (s.continuation) requireFact(equal(rows[4].worker, s.process) && equal(rows[5].worker, s.worker)
      && rows[4].messageId === rows[3].messageId && rows[4].messageId !== rows[6].messageId
      && equal(rows[4].prefix, s.idlePrefix))
    return snapshot
  })
  return { streams, checkpointDigest: hash([owner.catalog, control, streams]) }
}

function drain() {
  requireFact(owner.state === 'OPEN' && owner.index === owner.streams.length)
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
