// Recette de la onzième (22/12, Stéphane) : dans la lane, une carte est un élément du fil, à sa date, comme
// un message. Trois cartes décidées puis deux messages : le navigateur les affiche dans cet ordre, de haut
// en bas, chaque carte décidée sur une ligne, et rien n'est épinglé sous le dernier message.
// The screen's own thread over its mock face, bundled from source and laid out by a real Chromium.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const FIXTURE = fileURLToPath(
  new URL('../../../packages/client/ui-mndt/tests/fixtures-cards-in-thread', import.meta.url),
)
const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
}

let out = ''
let server: Server | undefined
let browser: Browser | undefined
let origin = ''

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'mndt-cards-in-thread-'))
  await build({
    root: FIXTURE,
    configFile: false,
    logLevel: 'warn',
    base: './',
    resolve: { dedupe: ['react', 'react-dom'] },
    build: { outDir: out, emptyOutDir: true, minify: false, sourcemap: false },
  })
  server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0] ?? '/'
    const file = join(out, path === '/' ? 'index.html' : path)
    try {
      const body = readFileSync(file)
      response.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      })
      response.end(body)
    } catch {
      response.writeHead(404)
      response.end()
    }
  })
  await new Promise<void>((resolve) => {
    server?.listen(0, '127.0.0.1', resolve)
  })
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  browser = await chromium.launch({ headless: true })
})

afterAll(async () => {
  await browser?.close()
  await new Promise<void>((resolve) => {
    if (server === undefined) resolve()
    else
      server.close(() => {
        resolve()
      })
  })
  if (out !== '') rmSync(out, { recursive: true, force: true })
})

describe('the lane: decided cards are items of the thread, at their date', () => {
  it('3 decided cards then 2 messages: shown in that order, top to bottom, each card on one line', async () => {
    const page = await browser!.newPage({
      viewport: { width: 1200, height: 900 },
    })
    const errors: string[] = []
    page.on('pageerror', (error) => {
      errors.push(error.message)
    })
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    await page.getByText('Merci', { exact: true }).waitFor({ timeout: 30_000 })
    const items = page.locator('[data-testid="chat-thread"] .mw-feed-item')
    const words = [
      'relit les factures',
      'paie à 60 jours',
      'comité se tient',
      'relance Orange',
      'Merci',
    ]
    const laid: { readonly word: string; readonly top: number }[] = []
    for (let index = 0; index < (await items.count()); index += 1) {
      const item = items.nth(index)
      const text = await item.innerText()
      const word = words.find(candidate => text.includes(candidate))
      const box = await item.boundingBox()
      if (word !== undefined && box !== null) laid.push({ word, top: box.y })
    }
    // The DOM order and the order on screen are both the order of time.
    expect(laid.map(entry => entry.word)).toEqual(words)
    for (let index = 1; index < laid.length; index += 1)
      expect(laid[index]!.top).toBeGreaterThan(laid[index - 1]!.top)
    // Each decided card is one line, closed; the last thing in the thread is the last message.
    const lines = page.getByTestId('card-decided-line')
    expect(await lines.count()).toBe(3)
    expect(await lines.first().innerText()).toMatch(
      /^Validée par duke · .+ — Stéphane relit les factures le vendredi\.$/u,
    )
    expect(await lines.nth(2).innerText()).toMatch(/^Refusée par duke · /u)
    expect(await page.getByTestId('chat-card').count()).toBe(0)
    expect(await items.last().innerText()).toContain('Merci')
    // Opened on a click, at its place.
    await lines.first().click()
    expect(await page.getByTestId('chat-card').count()).toBe(1)
    expect(await items.last().innerText()).toContain('Merci')
    expect(errors).toEqual([])
    await page.close()
  })
})
