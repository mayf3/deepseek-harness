/** One live main session. Only separately admitted prompts may continue a parked worker. */
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { channel, inherited } from '../../../../scripts/workflow-trace/ipc.mjs'
import { binary, digest, equal, fields, hash, requireFact } from '../../../../scripts/workflow-trace/wire.mjs'

const provider = 'deepseek-official'
const toolName = 'workflow_execute'
let started = false
let finished = false
let continueMain
const control = channel(inherited(), {
  async run(config) {
    requireFact(!started)
    started = true
    const result = await execute(config)
    finished = !continueMain
    return result
  },
  async resume(input) {
    requireFact(started && !finished && continueMain)
    const resume = continueMain
    continueMain = undefined
    const result = await resume(input)
    finished = !continueMain
    return result
  },
}, () => { process.exitCode = finished ? 0 : 1 })
process.umask(0o077)

async function execute(config) {
  const { coreRoot, deps, agentId, visits, model, baseURL, sessionRoot, assignment } = config
  let { params, transition } = config
  let turn = 1
  const deferred = () => config.defer && turn === 1
  requireFact(process.env.DSH_AGENT_ID === agentId && process.cwd() === params.cwd && params.sessionId === 'main')
  requireFact(assignment.agentId === agentId && assignment.processGeneration === '1')
  const worker = { ...assignment, pid: process.pid, ownerPid: process.ppid }
  const { Context } = await import(deps.cordis)
  const { defineTool } = await import(deps['dsh-tools'])
  const { DeepSeekAdapter, resolveAdapterOptions } = await import(deps['dsh-llm-deepseek'])
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-llm' || specifier === '@deepseek-ai/dsh-session') {
        return { shortCircuit: true, url: pathToFileURL(deps[specifier.slice('@deepseek-ai/'.length)]).href }
      }
      return next(specifier, context)
    },
  })
  const core = file => import(pathToFileURL(join(coreRoot, 'packages', file)).href)
  const { createSessionSeam } = await core('demo-server/src/session-seam.js')
  const { workflowExecuteManifest } = await core('broker/src/capabilities/workflow/execute.js')
  const { buildToolDefinition } = await core('broker/src/registry.js')
  const { createRelayHandlers } = await core('broker/src/relay.js')
  hook.deregister()

  const ctx = new Context()
  let session
  let pending
  let receipt
  let minted
  let admittedSession
  let invalid = false
  let ready = false
  let toolUsed = false
  const mounted = []
  const identity = service => service?.[Symbol.for('cordis.original')] ?? service
  let disposing = false
  const expectBound = () => {
    requireFact(!disposing && !invalid && control.active() && process.env.DSH_AGENT_ID === agentId
      && worker.ownerPid === process.ppid)
    if (ready) {
      requireFact(equal(ctx.llm.listProviders().map(route => route.id), [provider])
        && ctx.tools.get(toolName) && ctx.get('codeRuntime') === undefined && ctx.get('subagents') === undefined)
    }
    for (const [key, original] of mounted) requireFact(identity(ctx.get(key)) === original, key)
  }
  const mount = async (name, key, options) => {
    const plugin = await import(deps['dsh-' + name])
    await ctx.plugin(plugin.default ?? plugin, options)
    requireFact(ctx.get(key))
    mounted.push([key, identity(ctx.get(key))])
  }
  const flush = async () => {
    expectBound()
    requireFact(session && receipt && await ctx.sessions.flush(session))
    const artifact = await ctx.sessionPersistence.readRaw(session.id)
    requireFact(artifact && artifact.content.endsWith('\n'))
    const lines = artifact.content.slice(0, -1).split('\n')
    requireFact(session.seq > 0 && session.events.length + 1 === lines.length)
    for (const row of session.events) requireFact(JSON.stringify(row) === lines[row.seq + 1])
    const rowDigest = digest(Buffer.from(artifact.content))
    const ack = await control.call('flush', { rowDigest, count: String(session.seq), messageId: receipt.messageId })
    requireFact(ack.rowDigest === rowDigest)
    expectBound()
  }

  // A single native session, one insertion and claim for each admitted turn.
  // Contained observers poison the generation. Serial gates veto its use.
  let mutations = 0
  ctx.on('session/created', subject => {
    requireFact(ready && !admittedSession && subject.id === 'main')
    admittedSession = subject
  })
  ctx.on('session/event', (subject, event) => {
    if (subject !== admittedSession) invalid = true
    if (event.type !== 'agent/inbox/spliced') return
    const { target, inserted, removedCount, outcome } = event.data
    mutations++
    if (target !== 'next-turn' || !receipt || outcome || mutations > 2
      || (mutations === 1 && (removedCount || inserted.length !== 1 || inserted[0].id !== receipt.messageId))
      || (mutations === 2 && (removedCount !== 1 || inserted.length))) invalid = true
  })
  ctx.on('agent/pre-step', async ({ agent, messages, turn: currentTurn, step }, next) => {
    expectBound()
    requireFact(agent.session === admittedSession && mutations === 2 && currentTurn === turn &&
      ((step === 1 && messages.length === 1 && messages[0].id === minted.id) || (step === 2 && !messages.length)))
    return next()
  })
  ctx.on('agent/pre-request', () => expectBound())
  for (const event of ['llm/adapters-updated', 'tools/change', 'agent/disposed']) {
    ctx.on(event, () => { if (ready && !disposing) invalid = true })
  }
  try {
    await mount('llm', 'llm')
    await mount('session', 'sessions')
    await mount('system-prompt', 'systemPrompt')
    await mount('tools', 'tools')
    await mount('agent', 'agents')
    await mount('agent-loop', 'agentLoop', { agents: [] })
    await mount('session-persistence-jsonl', 'sessionPersistence', {
      root: sessionRoot, compression: 'none', packChunks: false,
    })
    await ctx.plugin(await import(deps['dsh-llm-retry']), {})
    const options = resolveAdapterOptions({
      baseURL, models: [{ id: model }], thinking: 'disabled', reasoningEffort: 'off',
      apiKeyEnv: 'WTI_GATEWAY', maxTokens: 2048,
      retryPolicy: { mode: 'normal', maxRetries: 1, retryableCodes: ['SERVER'] },
    })
    const id = randomUUID()
    const adapter = new DeepSeekAdapter({
      options: () => options,
      resolveApiKey: () => Promise.resolve('owner-transport-only'),
      resolveUserId: () => id,
      transport: async (url, init) => {
        requireFact(url === baseURL + '/chat/completions' && init.method === 'POST' && typeof init.body === 'string')
        await flush()
        init.signal.throwIfAborted()
        const res = await control.call('model', { body: Buffer.from(init.body).toString('base64url') })
        init.signal.throwIfAborted()
        const stream = new ReadableStream({
          start(controller) {
            for (const chunk of res.parts) controller.enqueue(binary(chunk))
            controller.close()
          },
        })
        return new Response(stream, { status: res.status, headers: res.headers })
      },
    })
    const manifest = {
      ...workflowExecuteManifest,
      operations: workflowExecuteManifest.operations.filter(operation => operation.name === 'transition'),
    }
    requireFact(manifest.id === toolName && manifest.operations.length === 1)
    const handlers = createRelayHandlers(manifest, async request => {
      expectBound()
      requireFact(pending && request.operation === 'transition' && equal(request.args, transition))
      return control.call('relay', { callId: pending, params: request })
    })
    const { definition } = buildToolDefinition({ manifest, handlers })
    const actual = defineTool({
      ...definition,
      async execute(args, exec) {
        expectBound()
        requireFact(!deferred() && !pending && !toolUsed && exec.name === toolName && exec.agent?.session === session
          && equal(args, { operation: 'transition', ...transition }))
        pending = exec.callId
        toolUsed = true
        await control.call('enter', { callId: pending, args })
        try {
          const result = await definition.execute(args, exec)
          await control.call('returned', { callId: pending, body: Buffer.from(JSON.stringify(result)).toString('base64url') })
          return result
        } finally {
          pending = undefined
        }
      },
    })
    await ctx.plugin(Object.assign(inner => {
      inner.llm.registerAdapter([provider], adapter)
      inner.tools.register(actual)
      inner.on('tools/pre-execute', async (exec, next) => {
        await flush()
        const decision = await next()
        const allowed = decision.kind === 'allow' && !deferred() && !toolUsed && exec.name === toolName
          && exec.agent?.session === session && equal(exec.arguments, { operation: 'transition', ...transition })
        await control.call('policy', { callId: exec.callId, allowed })
        requireFact(allowed)
        return decision
      })
    }, { inject: ['tools', 'llm'] }))
    const unsigned = { version: 1, agentId, mode: 'native-allowlist', allowedCalls: [
      { toolName, argumentEquals: { operation: 'transition' } },
    ] }
    const ack = ctx.tools.configureTrustedNativeToolPolicy({ ...unsigned, policyDigest: hash(unsigned) })
    fields(ack, 'version agentId policyDigest')
    requireFact(ack.agentId === agentId && ack.policyDigest === hash(unsigned))
    ready = true
    expectBound()
    await control.call('ready', { ack, worker })
    const settings = { cwd: params.cwd, provider, model, maxTokens: 2048 }
    const seam = createSessionSeam({
      ctx, settings,
      async beforeFollowup({ session: target, message }) {
        expectBound()
        requireFact(!minted && target === session && equal(message.source, params.messageOrigin)
          && equal(message.content, params.contentBlocks))
        minted = message
        await control.call('mint', {
          messageId: message.id, messageDigest: digest(Buffer.from(JSON.stringify(message))),
        })
        receipt = { messageId: message.id }
        expectBound()
      },
    })
    const handle = await seam.getOrCreateSession('main', settings.cwd)
    const { agent } = handle
    session = agent.session
    requireFact(admittedSession === session && session.id === 'main' && session.header.cwd === settings.cwd)
    const runTurn = async () => {
      const seq = session.seq
      const actualReceipt = await seam.prompt('main', params.contentBlocks, params.cwd, params.messageOrigin)
      requireFact(minted && actualReceipt.messageId === receipt.messageId)
      await agent.whenIdle()
      await flush()
      const tail = session.events.at(-1)
      requireFact(tail?.type === 'turn/end' && tail.data.reason.kind === 'completed' && tail.data.turn === turn
        && mutations === 2 && !pending && toolUsed === !deferred())
      const last = session.events.findLast(e => e.type === 'assistant/message')
      requireFact(last.seq >= seq && last.data.turn === turn)
      const reply = last.data.message.content.map(block => {
        requireFact(block.type === 'text')
        return block.text
      }).join('')
      requireFact(reply.length > 0)
      return { messageId: receipt.messageId, reply }
    }
    const advance = async () => {
      const result = await runTurn()
      if (turn === visits.length) return result
      const through = session.seq
      continueMain = async next => {
        try {
          expectBound()
          fields(next, 'agentId params transition')
          const before = params.messageOrigin
          const after = next.params.messageOrigin
          requireFact(next.agentId === agentId && !pending && toolUsed === !deferred()
            && session === admittedSession && session.seq === through && next.params.sessionId === 'main'
            && next.params.cwd === settings.cwd && next.params.turnExecutionId !== params.turnExecutionId
            && before.workflowInstanceId === after.workflowInstanceId && before.attemptId !== after.attemptId)
          if (deferred()) {
            requireFact(before.nodeVisitId === after.nodeVisitId && equal(transition, next.transition))
          } else {
            requireFact(before.nodeVisitId !== after.nodeVisitId && transition.expectedWorkflowStateVersion === visits[turn - 1]
              && next.transition.expectedWorkflowStateVersion === visits[turn]
              && next.transition.workflowInstanceId === transition.workflowInstanceId)
          }
          params = next.params
          transition = next.transition
          turn++
          receipt = minted = undefined
          mutations = 0
          toolUsed = false
          return await advance()
        } finally {
          if (!continueMain) {
            disposing = true
            await ctx.fiber.dispose()
          }
        }
      }
      return result
    }
    return await advance()
  } finally {
    if (!continueMain) {
      disposing = true
      await ctx.fiber.dispose()
    }
  }
}
