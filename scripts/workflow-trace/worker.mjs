/** Own a single native worker through prompt admission, optional idle time and confirmed exit. */
import { spawn } from 'node:child_process'
import { channel } from './ipc.mjs'
import { workerPath } from './installation.mjs'
import { requireFact } from './wire.mjs'

/**
 * Keep one inherited channel. Commands from an idle or replaced turn poison the worker.
 * @param owner Private supervisor holding the registration and lifecycle signal.
 * @param stream Enrolled session with immutable worker coordinates.
 * @returns Parent interface for exactly this child.
 */
export function workerSession(owner, stream) {
  const { agentId, cwd, home } = stream.agent
  requireFact(!stream.process)
  const child = spawn(process.execPath, [workerPath], {
    cwd, env: { HOME: home, DSH_HOME: home, DSH_AGENT_ID: agentId, DSH_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'], signal: owner.abort.signal, killSignal: 'SIGKILL',
  })
  const exit = new Promise(resolve => {
    child.once('error', () => { if (!child.pid) resolve([]) })
    child.once('close', (code, signal) => resolve([code, signal]))
  })
  let active
  let busy = false
  let failed = false
  const handlers = Object.fromEntries(['ready', 'mint', 'flush', 'model', 'policy', 'enter', 'relay', 'returned'].map(name => [
    name, async value => {
      const run = active
      try {
        requireFact(run && !busy && !failed)
        busy = true
        run.check()
        const result = await run[name](value)
        run.check()
        requireFact(run === active)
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
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  const stop = async () => {
    peer.stop()
    kill()
    await exit
  }
  const assignment = { ...stream.worker, ownerGeneration: owner.ownerGeneration }
  return {
    assignment, stop,
    async request(run, command, payload) {
      requireFact(run.stream === stream && peer.active() && !active && !failed)
      if (command === 'run') {
        requireFact(Number.isSafeInteger(child.pid) && child.pid > 0 && child.pid !== process.pid && !stream.process)
        stream.process = { ...assignment, pid: child.pid, ownerPid: process.pid }
        owner.control.commit({ kind: 'SPAWNED', streamId: stream.streamId, worker: stream.process })
      } else requireFact(command === 'resume' && stream.process.pid === child.pid)
      active = run
      run.signal.addEventListener('abort', kill, { once: true })
      try {
        run.check()
        const output = await peer.call(command, payload)
        requireFact(!failed && !busy && peer.active() && child.exitCode === null && child.signalCode === null)
        run.check()
        return output
      } finally {
        active = undefined
        run.signal.removeEventListener('abort', kill)
      }
    },
    async close() {
      requireFact(!active && !failed && !busy)
      const timer = setTimeout(kill, 10_000)
      try {
        await peer.close()
        const [code, signal] = await exit
        requireFact(!failed && !busy && code === 0 && signal === null && child.exitCode === code && child.signalCode === signal)
        return { exitCode: code, signal }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
