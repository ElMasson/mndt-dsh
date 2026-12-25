import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** @param lines - the owner's entries. @returns a file holding them, as the workbench mounts it. */
export function sitesFile(...lines: string[]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'sites-')), 'sites.txt')
  writeFileSync(file, `# sites\n${lines.join('\n')}\n`)
  return file
}
