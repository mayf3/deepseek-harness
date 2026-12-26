/** Private IPC client for a supervised WTI/1 Harness owner. */
import { channel } from './ipc.mjs'
import { requireFact } from './wire.mjs'

export { measureBuild } from './installation.mjs'

export function connectHarness({ child, broker }) {
  requireFact(child.stdio[3]?.writable && typeof broker === 'function')
  const rpc = channel(child.stdio[3], { broker })
  let inspection
  return {
    async start(config) {
      const { inspection: once, ...result } = await rpc.call('start', config)
      inspection = once
      return result
    },
    prompt: input => rpc.call('prompt', input),
    drain: () => rpc.call('drain'),
    verify: () => rpc.call('verify', inspection),
    request: signed => rpc.call('request', signed),
    async close() {
      try {
        if (rpc.active()) await rpc.call('close')
      } finally {
        await rpc.close()
      }
    },
  }
}
