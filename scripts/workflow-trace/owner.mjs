/** Private Harness authority. No socket listener, inherited environment configuration or public API. */
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { channel, inherited } from './ipc.mjs'
import { Journal, Stream, flushDir, privateDirectory } from './evidence.mjs'
import { fixtures, measureBuild } from './installation.mjs'
import { dispatch } from './execute.mjs'
import { Reader } from './reader.mjs'
import {
  checkKey, digest, distinct, fields, hash, isId, issuer, live, ordinal, policy, requireFact, text,
} from './wire.mjs'

process.umask(0o077)
const configKeys = 'root domainId coreRoot buildDigest store agents model baseURL modelKey modelCaFile coreKeys context policyVersion expiresAt'
const grantKeys = 'tenantId environmentId actorPrincipalId clientId sourceClientId agentId recipient channelId purpose runId view authEpoch'

function install(cfg) {
  fields(cfg, configKeys)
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
const stop = () => {
  if (owner.state === 'CLOSED') return
  owner.abort.abort()
  owner.state = 'CLOSED'
  for (const record of [...(owner.streams ?? []).map(s => s.log), owner.control, owner.custody, owner.audit]) {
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
  owner.control = new Journal(join(store, 'control.ndjson'))
  owner.custody = new Journal(join(store, 'checkpoint.ndjson'))
  owner.audit = new Journal(join(store, 'audit.ndjson'))
  owner.streams = agents.map(a => new Stream(config, a))
  const catalog = { version: '1', sourceVersion: buildDigest, policyVersion: policy,
    producers: owner.streams.map(s => s.producer) }
  owner.catalog = catalog
  owner.control.commit({
    kind: 'OPEN', buildDigest, root: config.root, catalog, bind: hash(config.context),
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
  return { keys: owner.signer.keys, catalog, buildDigest }
}

async function prompt(input) {
  requireFact(owner.state === 'OPEN' && owner.index < owner.streams.length)
  owner.state = 'RUNNING'
  try {
    const result = await dispatch(owner, input, owner.streams[owner.index])
    owner.index++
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
  const streams = owner.streams.map(s => {
    const rows = control.filter(row => row.streamId === s.streamId)
    const snapshot = s.verify()
    requireFact(rows.map(row => row.kind).join(',') === 'RESERVED,READY,MINT,CLOSED'
      && rows.at(-1).digest === hash(snapshot))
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

function verify() {
  requireFact(owner.state === 'FENCED')
  live(owner.config.expiresAt)
  const result = census()
  const checkpoints = owner.custody.read()
  requireFact(checkpoints.length === 1 && checkpoints[0].checkpointDigest === result.checkpointDigest)
  return result
}

const peer = channel(inherited(), {
  start, prompt, drain, verify,
  request: (input, guard) => owner.reader.request(input, guard),
  close() {
    requireFact(owner.state !== 'RUNNING')
    owner.reader?.shutdown()
    stop()
    return true
  },
}, () => {
  owner.reader?.shutdown()
  stop()
})
