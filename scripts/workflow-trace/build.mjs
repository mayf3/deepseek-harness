/** Build the private CLI entry without changing published bin or profile resolution. */
import { build } from 'tsdown'
import { fileURLToPath } from 'node:url'

await build({
  cwd: fileURLToPath(new URL('../../apps/cli/', import.meta.url)),
  entry: ['private/workflow-trace/cli.mjs'],
  outDir: 'lib/workflow-trace',
  config: false,
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: true,
})
