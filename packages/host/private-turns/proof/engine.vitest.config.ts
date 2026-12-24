/**
 * The engine's tests of storage, resume and compaction, with every mount of the
 * jsonl storage replaced by this package's: an ordinary session sees no change.
 * Usage: vitest run --config packages/host/private-turns/proof/engine.vitest.config.ts <specs>
 */
import { fileURLToPath } from 'node:url'
import { mergeConfig } from 'vitest/config'
import base from '../../../../vitest.config.ts'

const replacement = fileURLToPath(new URL('../tests/support/engine-storage.ts', import.meta.url))
export default mergeConfig(base, {
  plugins: [{
    name: 'private-turns-storage',
    enforce: 'pre',
    resolveId: (id: string) => (id === '@deepseek-ai/dsh-session-persistence-jsonl' ? replacement : undefined),
  }],
})
