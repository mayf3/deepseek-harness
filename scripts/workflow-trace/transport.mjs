/** One TLS request per adapter dispatch. The short-lived gateway credential stays in the owner. */
import { randomUUID } from 'node:crypto'
import { request } from 'node:https'
import { TextDecoder } from 'node:util'
import { binary, encode, equal, fields, requireFact, text } from './wire.mjs'

export function inspect(bytes, secret) {
  const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  requireFact(!content.includes(secret) && !/(?:bearer[ \t]+|-----BEGIN [^"]*PRIVATE KEY-----|"(?:(?:access|refresh|id)_token|api_key|authorization|reasoning_content|private_reasoning|thinking_content)"\s*:)/iu.test(content), 'PROHIBITED')
  return content
}

function disclosureCheck(received, status, secret) {
  const content = inspect(Buffer.concat(received), secret)
  const decoded = content.replace(/\\u([a-f0-9]{4})/giu, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
  inspect(Buffer.from(decoded), secret)
  if (status === 200) {
    const visible = []
    const args = []
    for (const line of content.split(/\r?\n/)) {
      if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue
      const data = JSON.parse(line.slice(5))
      inspect(Buffer.from(JSON.stringify(data)), secret)
      for (const choice of data.choices ?? []) {
        const { delta } = choice
        if (!delta) continue
        requireFact(Object.keys(delta).every(field => ['role', 'content', 'tool_calls'].includes(field)))
        visible.push(delta.content ?? '')
        for (const entry of delta.tool_calls ?? []) args.push(entry.function?.arguments ?? '')
      }
    }
    inspect(Buffer.from(visible.join('')), secret)
    inspect(Buffer.from(args.join('')), secret)
  }
  return content
}

function checkReply(raw, status, secret) {
  if (status !== 200) {
    const body = JSON.parse(raw)
    requireFact(text(body.error?.message))
    return { done: false, finish: null }
  }
  let finish = null
  const call = { id: null, name: null, args: '' }
  let done = false
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    requireFact(!done && line.startsWith('data:'))
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') {
      done = true
      continue
    }
    const data = JSON.parse(payload)
    inspect(Buffer.from(JSON.stringify(data)), secret)
    requireFact(Array.isArray(data.choices) && data.choices.length <= 1)
    const choice = data.choices[0]
    if (!choice) continue
    requireFact(!finish && !choice.delta?.reasoning_content)
    for (const delta of choice.delta?.tool_calls ?? []) {
      requireFact(delta.index === 0)
      if (delta.id) {
        requireFact(!call.id || call.id === delta.id)
        call.id = delta.id
      }
      if (delta.function?.name) {
        requireFact(!call.name || call.name === delta.function.name)
        call.name = delta.function.name
      }
      const args = delta.function?.arguments ?? ''
      requireFact(typeof args === 'string')
      call.args += args
    }
    if (choice.finish_reason) finish = choice.finish_reason
  }
  requireFact(done && (finish === 'stop' || finish === 'tool_calls'), 'TRUNCATED')
  if (finish === 'tool_calls') return { done, finish, call }
  requireFact(!call.id && !call.name && !call.args)
  return { done, finish }
}

function post(config, payload, signal) {
  return new Promise((resolve, reject) => {
    const req = request(config.baseURL + '/chat/completions', {
      method: 'POST', agent: false, ca: config.ca, signal, rejectUnauthorized: true,
      headers: {
        authorization: 'Bearer ' + config.modelKey,
        'content-type': 'application/json', 'content-length': payload.length, accept: 'text/event-stream',
        'accept-encoding': 'identity', connection: 'close',
      },
    }, resolve)
    req.once('error', reject)
    req.end(payload)
  })
}

// Reconstruct only the admitted text and transition vocabulary from the independently flushed native rows.
function history(events) {
  const header = events.find(e => e.type === 'request/header').data.header
  const messages = [{ role: 'system', content: header.system }]
  for (const { type, data } of events) {
    if (type === 'user/message') {
      requireFact(data.content.length === 1 && data.content[0].type === 'text')
      messages.push({ role: 'user', content: data.content[0].text })
    }
    if (type === 'assistant/message') {
      const { content } = data.message
      requireFact(content.every(b => b.type === 'text' || b.type === 'tool-call'))
      const calls = content.filter(b => b.type === 'tool-call')
      const value = { role: 'assistant', content: content.filter(b => b.type === 'text').map(b => b.text).join('') }
      if (calls.length) value.tool_calls = calls.map(b => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: b.arguments },
      }))
      messages.push(value)
    }
    if (type === 'tool/result') {
      const [block] = data.message.content
      requireFact(data.message.content.length === 1 && block.type === 'tool-result' && !block.isError
        && block.content.every(b => b.type === 'text'))
      messages.push({ role: 'tool', tool_call_id: block.toolCallId, content: block.content.map(b => b.text).join('') })
    }
  }
  return messages
}

export async function model(run, requestBody) {
  const { stream, config, params } = run
  const { step } = stream
  const payload = binary(fields(requestBody, 'body').body)
  const doc = JSON.parse(inspect(payload, config.modelKey))
  requireFact(doc.model === config.model && doc.stream === true && doc.thinking?.type === 'disabled'
    && Array.isArray(doc.tools) && doc.tools.length === 1 && doc.tools[0].function?.name === 'workflow_execute'
    && doc.messages.some(m => m.role === 'user' && m.content === params.contentBlocks[0].text), 'ROUTE')
  const earlier = run.attempts.filter(attempt => attempt.step === step)
  requireFact(earlier.length < 2 && (!earlier.length || earlier.at(-1).status === 503))
  requireFact((step === '1' || step === '2') && equal(doc.messages, history(stream.events))
    && doc.messages.at(-1).role === (step === '1' ? 'user' : 'tool')
    && doc.messages.findLast(m => m.role === 'user').content === params.contentBlocks[0].text
    && (!earlier.length || earlier[0].bytes.equals(payload)), 'HISTORY')
  const attempt = { step, bytes: payload, invocationId: randomUUID(), status: null }
  run.attempts.push(attempt)
  const facts = {
    provider: 'deepseek-official', model: config.model, attemptOrdinal: String(earlier.length + 1),
    retryOf: earlier.at(-1)?.invocationId ?? null, statusCode: null, offset: null, invocationId: attempt.invocationId,
  }
  stream.write('MODEL', 'PREPARE', facts, encode({ route: config.baseURL, model: config.model, step }), 'OPEN')
  run.beforeEffect()
  stream.write('MODEL', 'SEND', facts, payload, 'OPEN')
  stream.observe('MODEL', attempt.invocationId, 'SEND', payload)
  let res
  const received = []
  let total = 0
  try {
    res = await post(config, payload, run.signal)
    const status = res.statusCode
    const headers = Object.fromEntries(['content-type', 'x-request-id', 'retry-after'].flatMap(k =>
      text(res.headers[k]) ? [[k, res.headers[k]]] : []))
    inspect(encode(headers), config.modelKey)
    facts.statusCode = String(status)
    stream.write('MODEL', 'RECEIVE', facts, encode({ status, headers }), 'OPEN')
    requireFact(!res.headers['content-encoding'] || res.headers['content-encoding'] === 'identity')
    let broken = false
    try {
      for await (const bytes of res) {
        total += bytes.length
        requireFact(total <= 2 * 1024 * 1024 && received.length < 8192, 'RESOURCE_LIMIT')
        received.push(bytes)
      }
    } catch {
      // Retain safely classifiable complete frames, but a premature EOF or
      // resource limit cannot be repaired by a syntactically complete tail.
      broken = true
    }
    const content = disclosureCheck(received, status, config.modelKey)
    let offset = 0
    for (const bytes of received) {
      stream.observe('MODEL', attempt.invocationId, 'CHUNK', bytes)
      stream.write('MODEL', 'CHUNK', { ...facts, offset: String(offset) }, bytes, 'OPEN',
        { mediaType: status === 200 ? 'text/event-stream' : 'application/json' })
      offset += bytes.length
    }
    requireFact(!broken && res.complete && (status === 200 || status === 503))
    const { call, ...result } = checkReply(content, status, config.modelKey)
    requireFact(status !== 200 || equal(result.finish, step === '1' && !run.defer ? 'tool_calls' : 'stop'))
    stream.write('MODEL', 'SETTLE', facts, encode({ ...result, eof: true, byteLength: String(total) }), status === 200 ? 'OK' : 'ERROR')
    if (call) {
      requireFact(text(call.id) && text(call.args) && call.name === 'workflow_execute' && !run.callId)
      if (stream.visits.length > 2) requireFact(!stream.events.some(e => e.type === 'tool/call' && e.data.callId === call.id))
      run.callId = call.id
      run.arguments = call.args
      run.toolInvocationId = randomUUID()
      run.tool('ARGUMENTS', Buffer.from(call.args), 'OPEN')
    }
    attempt.status = status
    return { status, headers, parts: received.map(chunk => chunk.toString('base64url')) }
  } catch (error) {
    stream.write('MODEL', 'SETTLE', facts, encode({ eof: Boolean(res?.complete), receivedBytes: String(total), loss: true }), 'UNKNOWN')
    throw error
  } finally {
    res?.destroy()
  }
}
