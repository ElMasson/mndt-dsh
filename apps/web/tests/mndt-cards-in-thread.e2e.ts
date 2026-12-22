// Recette de la onzième (22/12, Stéphane) : dans la lane, une carte est un élément du fil, à sa date, comme
// un message. Trois cartes décidées puis deux messages : le navigateur les affiche dans cet ordre, de haut
// en bas, chaque carte décidée sur une ligne, et rien n'est épinglé sous le dernier message.
// The screen's own thread over its mock face, bundled from source and laid out by a real Chromium.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

// Where the captures for Stéphane go, when asked (MNDT_CAPTURES); none otherwise.
const CAPTURES = process.env.MNDT_CAPTURES
/** @returns where a capture goes, or undefined when none is asked. @param name - its file name. */
const captured = (name: string): { path: string } | undefined => {
  if (CAPTURES === undefined || CAPTURES === '') return undefined
  mkdirSync(CAPTURES, { recursive: true })
  return { path: join(CAPTURES, name) }
}

describe('a channel thread, in the page\'s styles: a pending card, folded ones, one opened', () => {
  it('the reader scrolled up keeps their place when a card opens and folds (C on α, point 5)', async () => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    const errors: string[] = []
    page.on('pageerror', (error) => { errors.push(error.message) })
    await page.goto(`${origin}/?view=mixed`, { waitUntil: 'domcontentloaded' })
    await page.getByText('Merci à toi.', { exact: true }).waitFor({ timeout: 30_000 })
    // At the bottom: the pending card, whole, with its buttons.
    const pending = page.getByTestId('chat-card')
    await pending.scrollIntoViewIfNeeded()
    expect(await pending.getByText('Valider', { exact: true }).count()).toBe(1)
    await page.screenshot(captured('fil-carte-en-attente.png'))
    // Scrolled up: the decided cards, each on its line.
    const feed = page.getByTestId('chat-thread')
    const line = page.getByTestId('card-decided-line').nth(1)
    await line.evaluate((node) => { node.scrollIntoView({ block: 'center' }) })
    expect(await page.getByTestId('card-decided-line').count()).toBe(3)
    await page.screenshot(captured('fil-cartes-repliees.png'))
    const before = page.getByText('On le note ?', { exact: true })
    const topOf = async (): Promise<number> => (await before.boundingBox())?.y ?? Number.NaN
    const bottomGap = async (): Promise<number> =>
      feed.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)
    const y0 = await topOf()
    const gap0 = await bottomGap()
    await line.click()
    await page.getByTestId('chat-card').nth(0).waitFor()
    // Opened at its place: what is above it does not move, and the thread does not jump to its end.
    const y1 = await topOf()
    const gap1 = await bottomGap()
    expect(Math.abs(y1 - y0)).toBeLessThan(2)
    expect(gap1).toBeGreaterThan(200)
    await page.screenshot(captured('fil-carte-depliee.png'))
    await page.getByTestId('card-decided-line').nth(1).click()
    const y2 = await topOf()
    const gap2 = await bottomGap()
    expect(Math.abs(y2 - y0)).toBeLessThan(2)
    expect(gap2).toBeGreaterThan(200)
    // The measure, kept for review: where « On le note ? » stands, and how far the thread is from its end.
    const measure = captured('position-de-lecture.json')
    if (measure !== undefined) writeFileSync(measure.path, `${JSON.stringify({ y0, y1, y2, gap0, gap1, gap2 })}\n`)
    expect(errors).toEqual([])
    await page.close()
  })
})

describe('Mémoire: the note\'s « … » and « Partager avec un canal »', () => {
  const open = (): string => `${origin}/?view=memory`
  const note = 'Je relis les factures le vendredi.'

  it('the note\'s « … » is seen without hover', async () => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    await page.goto(open(), { waitUntil: 'domcontentloaded' })
    await page.getByText(note, { exact: true }).waitFor({ timeout: 30_000 })
    const more = page.getByLabel('Plus sur cette note')
    // On screen, a real size, opaque.
    const box = await more.boundingBox()
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(24)
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(24)
    expect(await more.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
    await page.screenshot(captured('memoire-note.png'))
    await more.click()
    await page.screenshot(captured('memoire-menu.png'))
    await page.close()
  })

  it.each([
    ['chn_c', 'Tout le monde dans # Compta lira cette note : Stéphane, duke, Sophie.', 'memoire-partage-canal.png'],
    ['chn_d', 'Cette note sera lue par Stéphane, Sophie.', 'memoire-partage-direct.png'],
  ])('shared with %s: who will read it, said before « Partager », then shared', async (target, words, name) => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    const errors: string[] = []
    page.on('pageerror', (error) => { errors.push(error.message) })
    await page.goto(open(), { waitUntil: 'domcontentloaded' })
    await page.getByText(note, { exact: true }).waitFor({ timeout: 30_000 })
    const more = page.getByLabel('Plus sur cette note')
    const share = page.getByText('Partager avec un canal', { exact: true })
    const box = page.getByTestId('memory-share')
    const readers = page.getByTestId('memory-share-readers')
    await more.click()
    await share.click()
    const list = box.getByRole('combobox')
    // The list stands still from one target to the other: the panel has one width, whatever the sentence.
    await list.selectOption('chn_c')
    const before = await list.boundingBox()
    const picked: readonly string[] = await list.selectOption(target)
    expect(picked).toHaveLength(1)
    const after = await list.boundingBox()
    expect(Math.abs((after?.x ?? 0) - (before?.x ?? -99))).toBeLessThanOrEqual(1)
    expect(Math.abs((after?.width ?? 0) - (before?.width ?? -99))).toBeLessThanOrEqual(1)
    expect(await readers.innerText()).toBe(words)
    await page.screenshot(captured(name))
    expect(errors).toEqual([])
    await page.close()
  })

  it('« Partager » confirmed: the note is the channel\'s, said', async () => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    await page.goto(open(), { waitUntil: 'domcontentloaded' })
    await page.getByText(note, { exact: true }).waitFor({ timeout: 30_000 })
    const box = page.getByTestId('memory-share')
    await page.getByLabel('Plus sur cette note').click()
    await page.getByText('Partager avec un canal', { exact: true }).click()
    const picked: readonly string[] = await box.getByRole('combobox').selectOption('chn_c')
    expect(picked).toHaveLength(1)
    await box.locator('button', { hasText: /^Partager$/u }).click()
    expect(await page.getByTestId('memory-shared').innerText()).toBe('Note partagée avec # Compta.')
    await page.screenshot(captured('memoire-partagee.png'))
    await page.close()
  })
})
