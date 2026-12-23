/** What the program is made of: the words a member may read, and what it does not hold in this lot. */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
const filesOf = (folder: string): string[] => readdirSync(join(root, folder)).map(name => join(root, folder, name))
const read = (path: string): string => readFileSync(path, 'utf8')
/** What a build left, when there is one: `pnpm run bundle`. */
const built = ((): string[] => {
  try {
    return filesOf('lib').filter(path => /\.(mjs|cjs)$/.test(path))
  } catch {
    return []
  }
})()

it('names mndt alone in everything delivered', () => {
  for (const path of [...filesOf('renderer'), ...built, join(root, 'electron-builder.config.mjs')]) expect(read(path), path).not.toMatch(/deepseek|\bdsh\b|harness/i)
  const { name, productName, description, author } = JSON.parse(read(join(root, 'package.json'))) as Record<string, string>
  expect([name, productName, description, author].join(' ')).not.toMatch(/deepseek|\bdsh\b/i)
})

it('touches files only in its own two modules, and starts no other program', () => {
  for (const path of filesOf('src')) {
    const text = read(path)
    if (!/(vault|activity)\.ts$/.test(path)) expect(text, path).not.toMatch(/node:fs/)
    expect(text, path).not.toMatch(/child_process|shell\.open|net\.request|autoUpdater|executeJavaScript/)
  }
})

it('the window runs its own files only, without markup made from data', () => {
  const page = read(join(root, 'renderer/index.html'))
  expect(page).toContain("default-src 'none'; script-src 'self'; style-src 'self'")
  expect(page).not.toMatch(/https?:|\son\w+=|<script>/)
  expect(read(join(root, 'renderer/window.js'))).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b/)
  const main = read(join(root, 'src/main.ts'))
  for (const setting of ['contextIsolation: true', 'sandbox: true', 'nodeIntegration: false']) expect(main).toContain(setting)
})
