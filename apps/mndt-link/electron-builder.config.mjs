/**
 * The Windows installer: for one account, no administrator's right asked.
 * Unsigned until a certificate is chosen, so nothing is published and the
 * program never updates itself.
 */
export default {
  appId: 'com.mndt.link',
  productName: 'mndt',
  copyright: 'mndt',
  directories: { output: 'dist' },
  // Everything is bundled in lib/: no dependency's folder is shipped.
  files: ['lib/**', 'renderer/**', 'package.json', '!node_modules/**'],
  npmRebuild: false,
  publish: null,
  electronLanguages: ['fr'],
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
  },
  win: { target: ['nsis'], artifactName: 'mndt-${version}-${arch}.${ext}', requestedExecutionLevel: 'asInvoker' },
  nsis: { oneClick: false, perMachine: false, allowElevation: false, allowToChangeInstallationDirectory: false, runAfterFinish: true, deleteAppDataOnUninstall: true, language: '1036' },
}
