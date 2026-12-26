/** WTI/1 control records. Native bytes never pass through this encoder. */
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import { TextDecoder } from 'node:util'

export const profile = 'WTI/1'
export const policy = 'wti1-harness-v1'
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const hash = value => digest(encode(value))
export const equal = (a, b) => encode(a).equals(encode(b))
export const compare = (a, b) => Buffer.compare(encode(a), encode(b))
export const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const isId = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value)
export const ordinal = value => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,17})$/.test(value)
export const timestamp = () => String(Date.now())
export const distinct = values => new Set(values).size === values.length
export const text = value => typeof value === 'string' && value.length > 0 && value.isWellFormed()

export function requireFact(ok, reason = 'UNAVAILABLE') {
  if (!ok) throw new Error(reason)
}

export function fields(obj, names) {
  requireFact(obj !== null && typeof obj === 'object' && !Array.isArray(obj))
  const keys = names.split(' ')
  requireFact(Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k)), 'SCHEMA')
  return obj
}

function canonical(v, depth) {
  requireFact(depth <= 72, 'RESOURCE_LIMIT')
  if (v === null || typeof v === 'boolean') return JSON.stringify(v)
  if (typeof v === 'number') {
    requireFact(Number.isSafeInteger(v) && !Object.is(v, -0))
    return String(v)
  }
  if (typeof v === 'string') {
    requireFact(v.isWellFormed())
    return JSON.stringify(v)
  }
  requireFact(typeof v === 'object')
  if (Array.isArray(v)) {
    requireFact(v.length === Object.keys(v).length)
    return '[' + v.map(x => canonical(x, depth + 1)).join(',') + ']'
  }
  requireFact(Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  return '{' + Object.keys(v).sort().map(k => {
    requireFact(text(k))
    return JSON.stringify(k) + ':' + canonical(v[k], depth + 1)
  }).join(',') + '}'
}

export const encode = value => Buffer.from(canonical(value, 0))
export function decode(bytes) {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  requireFact(encode(value).equals(bytes), 'NON_CANONICAL')
  return value
}

export function binary(raw) {
  requireFact(typeof raw === 'string')
  const data = Buffer.from(raw, 'base64url')
  requireFact(data.toString('base64url') === raw)
  return data
}

// Derive the exclusive bound from the exact time carried on the wire.
export function issuanceWindow(until) {
  const issuedAt = timestamp()
  requireFact(ordinal(until) && Number.isSafeInteger(Number(until)) && Number(until) > Number(issuedAt), 'EXPIRED')
  const expiresAt = String(Math.min(Number(issuedAt) + 60000, Number(until)))
  return { issuedAt, expiresAt }
}

export function live(until) {
  requireFact(ordinal(until) && Number.isSafeInteger(Number(until)) && Number(until) > Date.now(), 'EXPIRED')
}

export function fresh(body, until) {
  live(until)
  live(body.expiresAt)
  requireFact(ordinal(body.issuedAt) && Number(body.issuedAt) <= Date.now()
    && Number(body.expiresAt) <= Number(until))
}

export function checkKey(key, forbidden) {
  fields(key, 'id key')
  requireFact(text(key.id) && !forbidden.includes(key.key) && binary(key.key).length === 32)
  return createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key.key } })
}

export function verified(value, kind, key) {
  fields(value, 'kind signerKeyId body signature')
  const { signerKeyId, body, signature } = value
  const bytes = binary(signature)
  requireFact(value.kind === kind && signerKeyId === key.id && bytes.length === 64
    && verify(null, encode({ kind, signerKeyId, body }), key.publicKey, bytes), 'SIGNATURE')
  return body
}

/** Ephemeral independent purpose keys. A fresh owner cannot adopt an old store. */
export function issuer() {
  const keys = {}
  const privateKeys = new Map()
  for (const kind of ['HANDOFF', 'CANDIDATE', 'SEAL', 'RESPONSE']) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    keys[kind] = { id: randomUUID(), key: publicKey.export({ format: 'jwk' }).x }
    privateKeys.set(kind, privateKey)
  }
  return {
    keys,
    issue(kind, body) {
      const record = { kind, signerKeyId: keys[kind].id, body }
      return { ...record, signature: sign(null, encode(record), privateKeys.get(kind)).toString('base64url') }
    },
  }
}
