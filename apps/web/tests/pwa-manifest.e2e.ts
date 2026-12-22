import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const DIST_ROOT = fileURLToPath(new URL('../dist', import.meta.url))
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

const isPng = (bytes: Buffer): boolean => bytes.subarray(0, 8).equals(PNG_SIGNATURE)

it('ships install metadata with the built web application', async () => {
  const index = await readFile(join(DIST_ROOT, 'index.html'), 'utf8')
  expect(index).toContain('<link rel="manifest" href="./manifest.webmanifest" />')

  const manifest: unknown = JSON.parse(await readFile(join(DIST_ROOT, 'manifest.webmanifest'), 'utf8'))
  // No `id`: a browser resolves an explicit `id` against the start URL's origin,
  // so only an absent `id`, which defaults to the resolved `start_url`, gives
  // each mount its own identity. `public-mount.e2e.ts` reads the resolved form.
  expect(manifest).toEqual({
    name: 'Enterprise Action OS',
    short_name: 'mndt',
    start_url: './',
    scope: './',
    display: 'fullscreen',
    background_color: '#F6F4F1',
    theme_color: '#0C0F17',
    icons: [
      { src: 'favicon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'favicon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'favicon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  })
  for (const icon of ['favicon-192.png', 'favicon-512.png', 'favicon-512-maskable.png'])
    expect(isPng(await readFile(join(DIST_ROOT, icon)))).toBe(true)
})

it('ships the mndt PNG favicons and the apple touch icon', async () => {
  const index = await readFile(join(DIST_ROOT, 'index.html'), 'utf8')
  expect(index).toContain('<link rel="icon" type="image/png" sizes="32x32" href="./favicon-32.png" />')
  expect(index).toContain('<link rel="icon" type="image/png" sizes="16x16" href="./favicon-16.png" />')
  expect(index).toContain('<link rel="icon" type="image/png" sizes="48x48" href="./favicon-48.png" />')
  expect(index).toContain('<link rel="apple-touch-icon" href="./favicon-180.png" />')
  expect(index).not.toContain('.svg')
  for (const icon of ['favicon-16.png', 'favicon-32.png', 'favicon-48.png', 'favicon-180.png'])
    expect(isPng(await readFile(join(DIST_ROOT, icon)))).toBe(true)
})
