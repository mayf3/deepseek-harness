/** CI source census for the isolated assembly and its installed dependency closure. */
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dependencies } from './installation.mjs'
import { installedPackages, ordinaryFiles } from './installed.mjs'
import { digest, hash, requireFact } from './wire.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))

/**
 * Bind a sorted path list and each file's bytes. Include new files regardless of their name.
 * @param directory Absolute source directory.
 * @param files Paths relative to the source directory.
 * @returns File count and digest for this review unit.
 */
export function census(directory, files = ordinaryFiles(directory)) {
  const members = [...files].sort().map(name => {
    const path = join(directory, name)
    requireFact(realpathSync(path) === path, 'INDIRECT_SOURCE')
    return [name, digest(readFileSync(path))]
  })
  return { files: members.length, sha256: hash(members) }
}

/**
 * Enumerate the installed workspaces, private application, build and check sources.
 * @returns A review record grouped by source owner.
 */
export function sourceInventory() {
  const { local } = installedPackages(dependencies())
  const scripts = join(root, 'scripts/workflow-trace')
  const groups = {
    build: census(root, [
      'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'tsconfig.base.json',
      'tsconfig.json', 'tsconfig.host.json', 'tsdown.config.ts', 'scripts/build.ts',
      'apps/cli/package.json', 'packages/bundle/base/package.json',
    ]),
    review: census(root, [
      '.github/workflows/ci.yml', 'scripts/ci-workflow.spec.ts', 'scripts/run-gates.ts',
      '.agents/notes/proposed/architecture/2026-12-26-workflow-trace-capture.md',
    ]),
    worker: census(join(root, 'apps/cli/private/workflow-trace')),
    supervisor: census(scripts, ordinaryFiles(scripts).filter(name => name !== 'surface.json')),
  }
  for (const pkg of [...new Set([...local, 'packages/typert/generator'])].sort()) {
    const directory = join(root, pkg)
    const names = readdirSync(directory).filter(name =>
      !['node_modules', 'lib', 'tests', 'LICENSE'].includes(name) && !name.startsWith('README.'))
    const files = names.flatMap(name => {
      const path = join(directory, name)
      requireFact(realpathSync(path) === path, 'INDIRECT_SOURCE')
      return statSync(path).isDirectory()
        ? ordinaryFiles(path).map(child => join(name, child)) : [name]
    })
    groups[pkg] = census(directory, files)
  }
  return groups
}
