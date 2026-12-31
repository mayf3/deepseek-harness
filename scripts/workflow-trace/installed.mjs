/** Resolve the private worker's installed dependencies without loading plugin code. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requireFact } from './wire.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))

/**
 * Walk the actual pnpm links, including optional native binaries on this host.
 * @param entries Absolute entry points selected by the private worker.
 * @returns Package directories grouped by origin, relative to this checkout.
 */
export function installedPackages(entries) {
  const local = new Set()
  const external = new Set()
  const visit = (directory, name) => {
    const dir = realpathSync(directory)
    requireFact(dir.startsWith(root), 'UNBOUND_DEPENDENCY')
    const path = relative(root, dir)
    const workspace = name.startsWith('@deepseek-ai/')
    requireFact(workspace ? /^(?:packages\/[^/]+|vendor)\/[^/]+$/.test(path)
      : path.startsWith('node_modules/.pnpm/'), 'UNBOUND_DEPENDENCY')
    const file = join(dir, 'package.json')
    const pkg = JSON.parse(readFileSync(file))
    requireFact(pkg.name === name && realpathSync(file) === file, 'UNBOUND_PACKAGE')
    const seen = workspace ? local : external
    if (seen.has(path)) return
    seen.add(path)
    const { resolve: lookup } = createRequire(file)
    for (const dependency of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies })) {
      requireFact(/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(dependency))
      const installed = lookup.paths(dependency)?.filter(p => p.startsWith(root))
        .map(base => join(base, dependency)).find(p => existsSync(p))
      if (installed) visit(installed, dependency)
      else requireFact(Object.hasOwn(pkg.optionalDependencies ?? {}, dependency), 'MISSING_DEPENDENCY')
    }
  }
  for (const [name, entry] of Object.entries(entries)) visit(dirname(dirname(entry)), '@deepseek-ai/' + name)
  return { local: [...local].sort(), external: [...external].sort() }
}

/**
 * Gather files without following links in source or generated subtrees.
 * @param directory Absolute directory to inspect.
 * @returns Sorted files relative to the given directory.
 */
export function ordinaryFiles(directory) {
  requireFact(realpathSync(directory) === resolve(directory), 'INDIRECT_DIRECTORY')
  const files = []
  for (const item of readdirSync(directory, { recursive: true })) {
    const stat = lstatSync(join(directory, item))
    requireFact(stat.isFile() || stat.isDirectory(), 'INDIRECT_FILE')
    if (stat.isFile()) files.push(item)
  }
  return files.sort()
}
