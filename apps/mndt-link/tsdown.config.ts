import { defineConfig } from 'tsdown'

/** One file each, `ws` and the host's protocol inside: the package ships no dependency. */
const shared = {
  outDir: 'lib', platform: 'node' as const, target: 'node22', dts: false, clean: false, sourcemap: false, minify: true,
  // ws takes these two when they are there; they are not.
  deps: { neverBundle: ['electron', 'bufferutil', 'utf-8-validate'], alwaysBundle: ['ws', /^@deepseek-ai\//], onlyBundle: false as const },
}

export default defineConfig([
  { ...shared, entry: { main: 'src/main.ts' }, format: 'esm', outExtensions: () => ({ js: '.mjs' }) },
  // A sandboxed preload is CommonJS.
  { ...shared, entry: { preload: 'src/preload.ts' }, format: 'cjs', outExtensions: () => ({ js: '.cjs' }) },
])
