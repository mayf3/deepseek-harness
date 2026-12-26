/** Content identities for the private agent composition and installed source. */
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest, hash, requireFact } from './wire.mjs'

const harnessRoot = fileURLToPath(new URL('../../', import.meta.url))
export const workerPath = join(harnessRoot, 'apps/cli/lib/workflow-trace/cli.js')
export const contract = 'd48babd9e40622c31eb86d28b7a73da7ab6a9ec14007e868c36cdab62ccf5329'
const fixture = '2aefe91e8b27d9141d9fcaa95b9679317eddd38031080a71442088b315bfe9df'
const resolveBase = createRequire(join(harnessRoot, 'packages/bundle/base/package.json')).resolve
const modules = [
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-agent-loop',
  '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-persistence-jsonl', '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm-deepseek', '@deepseek-ai/dsh-llm-retry',
]
export function dependencies() {
  return Object.fromEntries(modules.map(name => {
    const entry = realpathSync(resolveBase(name))
    requireFact(entry.startsWith(harnessRoot) && entry.endsWith('/lib/index.js'))
    return [name.slice('@deepseek-ai/'.length), entry]
  }))
}

export function fixtures(root) {
  const contractDir = join(root, 'docs/contracts/workflow-trace-v1')
  const vectors = readFileSync(join(contractDir, 'vectors.json'))
  requireFact(digest(readFileSync(join(contractDir, 'WIRE.md'))) === contract && digest(vectors) === fixture)
  return Object.values(JSON.parse(vectors).publicKeys)
}

export function measureBuild(coreRoot) {
  requireFact(isAbsolute(coreRoot) && realpathSync(coreRoot) === resolve(coreRoot))
  fixtures(coreRoot)
  const rows = []
  const add = (file, base) => {
    const absolute = realpathSync(file)
    requireFact(absolute === resolve(file))
    rows.push([relative(base, absolute), digest(readFileSync(absolute))])
  }
  const tree = (dir, root) => {
    for (const name of readdirSync(dir, { recursive: true }).sort()) {
      if (/\.(?:m?js|cjs)$/.test(name) && !name.endsWith('.test.mjs')) add(join(dir, name), root)
    }
  }
  for (const path of ['packages/demo-server/src', 'packages/broker/src', 'packages/agent-router/src/conversation']) {
    tree(join(coreRoot, path), coreRoot)
  }
  for (const entry of Object.values(dependencies())) tree(dirname(entry), harnessRoot)
  for (const entry of [workerPath, 'pnpm-lock.yaml', 'packages/bundle/base/package.json']) {
    add(resolve(harnessRoot, entry), harnessRoot)
  }
  tree(join(harnessRoot, 'scripts/workflow-trace'), harnessRoot)
  return hash([contract, fixture, process.versions.node, rows])
}
