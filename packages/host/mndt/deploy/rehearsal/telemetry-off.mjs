// Run inside the workbench (rehearse.sh engine-telemetry-off), from /app/apps/cli:
//   docker exec -i -w /app/apps/cli <workbench> node --input-type=module - < telemetry-off.mjs
// Composes the « web » profile as the launcher does (profile-boot.ts, profile-context.ts), with
// the workbench's own environment, and prints, for each telemetry row, whether it is disabled.
// Prints no configuration value (no address, no identifier).
import { composeEntries, loadProfile, readProfilePatches } from '@deepseek-ai/dsh-app-boot'

const anchor = '/app/apps/cli/package.json'
const profile = loadProfile('dsh', 'web', anchor, process.env.DSH_HOME, { userLayer: true })
const context = {
  name: 'web',
  dir: profile.dir,
  patchPath: profile.patchPath,
  installAnchor: anchor,
  startedBundles: profile.layers.map(layer => layer.packageName),
  cwd: process.cwd(),
  home: process.env.DSH_HOME,
  overlays: [],
  telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
}
const rows = composeEntries([readProfilePatches('dsh', context, profile)])
const state = id => {
  const row = rows.find(entry => entry.id === id)
  if (row === undefined) return 'absent'
  if (row.disabled === true) return 'disabled'
  // A !!js expression: the product rows load in the desktop profile only; this profile is « web ».
  if (row.disabled !== undefined && row.disabled !== false && JSON.stringify(row.disabled).includes("name !== 'desktop'")) return 'desktop-only'
  return 'enabled'
}
console.log(`session-telemetry-otel=${state('session-telemetry-otel')} desktop-product-telemetry=${state('desktop-product-telemetry')} product-analytics=${state('product-analytics')}`)
