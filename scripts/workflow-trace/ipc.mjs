/** A single inherited full-duplex descriptor. Reject malformed frames before dispatch. */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Socket } from 'node:net'
import { decode, encode, fields, isId, requireFact, text } from './wire.mjs'

const limit = 16 * 1024 * 1024
export const inherited = () => new Socket({ fd: 3, readable: true, writable: true })

export function channel(socket, handlers, disconnected = () => {}) {
  const pending = new Map()
  const received = new Set()
  let queued = Buffer.alloc(0)
  let open = true
  const lost = () => {
    if (!open) return
    open = false
    for (const call of pending.values()) call.reject(new Error('CHANNEL_LOST'))
    pending.clear()
    socket.destroy()
    disconnected()
  }
  socket.once('error', lost)
  socket.once('close', lost)
  socket.once('end', lost)

  async function send(value, guard = () => {}) {
    const frame = Buffer.concat([encode(value), Buffer.from('\n')])
    requireFact(frame.length <= limit && open && socket.writable, 'RESOURCE_LIMIT')
    guard()
    await new Promise((resolve, reject) => socket.write(frame, err => err ? reject(err) : resolve()))
  }

  async function handle(frame) {
    const message = decode(frame)
    const { id } = message
    requireFact(isId(id))
    if (Object.hasOwn(message, 'ok')) {
      fields(message, 'id ok result')
      const call = pending.get(id)
      requireFact(call && typeof message.ok === 'boolean')
      pending.delete(id)
      if (message.ok) call.resolve(message.result)
      else call.reject(new Error('UNAVAILABLE'))
      return
    }
    const { method, args } = fields(message, 'id method args')
    requireFact(text(method) && Object.hasOwn(handlers, method) && !received.has(id) && received.size < 100000)
    received.add(id)
    let guard
    let after
    try {
      const result = await handlers[method](args, (before, done) => {
        guard = before
        after = done
      })
      await send({ id, ok: true, result }, guard)
    } catch {
      after?.(false)
      await send({ id, ok: false, result: null })
      return
    }
    // A failed post-write audit closes the channel. A refusal cannot undo
    // bytes already handed to the peer, and a second response is ambiguous.
    after?.(true)
  }

  socket.on('data', bytes => {
    queued = Buffer.concat([queued, bytes])
    for (let pos = queued.indexOf(10); pos >= 0; pos = queued.indexOf(10)) {
      if (!pos || pos >= limit) return lost()
      const next = queued.subarray(0, pos)
      queued = queued.subarray(pos + 1)
      void handle(next).catch(lost)
    }
    if (queued.length >= limit) lost()
  })

  return {
    async call(method, args = null) {
      requireFact(open && pending.size < 8)
      const id = randomUUID()
      const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
      const timeout = setTimeout(lost, 180000)
      try {
        const [, response] = await Promise.all([send({ id, method, args }), reply])
        return response
      } finally {
        clearTimeout(timeout)
        pending.delete(id)
      }
    },
    async close() {
      if (open) {
        const closed = once(socket, 'close')
        socket.end()
        await closed
      }
    },
    stop: lost,
    active: () => open && !socket.destroyed && socket.writable,
  }
}
