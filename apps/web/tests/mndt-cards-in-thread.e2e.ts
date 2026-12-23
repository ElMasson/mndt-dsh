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
import { chromium, type Browser, type Page } from 'playwright'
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

describe('Mémoire: « Partager avec un canal » in clear under the note, the « … » next to it (23/12)', () => {
  const open = (): string => `${origin}/?view=memory`
  const note = 'Je relis les factures le vendredi.'
  const shareOf = (page: Page) => page.getByTestId('memory-note').filter({ hasText: note }).getByRole('button', { name: 'Partager avec un canal' })

  it.each([
    [1900, 1000, 'memoire-1900.png'],
    [390, 844, 'memoire-mobile.png'],
  ])('at %i px: the note at a reading width, its gestures next to its text, seen without hover', async (width, height, name) => {
    const page = await browser!.newPage({ viewport: { width, height } })
    await page.goto(open(), { waitUntil: 'domcontentloaded' })
    const text = page.getByText(note, { exact: true })
    await text.waitFor({ timeout: 30_000 })
    const card = page.getByTestId('memory-note').filter({ hasText: note })
    const cardBox = await card.boundingBox()
    // As « À traiter »: never the whole of a large window.
    expect(cardBox?.width ?? 9999).toBeLessThanOrEqual(Math.min(768, width))
    const share = shareOf(page)
    const shareBox = await share.boundingBox()
    const textBox = await text.boundingBox()
    // Under the text, starting where the text starts.
    expect((shareBox?.y ?? 0)).toBeGreaterThan((textBox?.y ?? 0))
    expect(Math.abs((shareBox?.x ?? 0) - (textBox?.x ?? 999))).toBeLessThanOrEqual(2)
    expect(await share.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
    // The owner's note: its « … » right after « Partager », in reach, opaque, contrasted.
    const owned = page.getByTestId('memory-note').filter({ hasText: 'Le comité se tient le mardi.' })
    const more = owned.getByLabel('Plus sur cette note')
    const moreBox = await more.boundingBox()
    const ownedShare = await owned.getByRole('button', { name: 'Partager avec un canal' }).boundingBox()
    expect(moreBox?.width ?? 0).toBeGreaterThanOrEqual(24)
    expect((moreBox?.x ?? 9999) - ((ownedShare?.x ?? 0) + (ownedShare?.width ?? 0))).toBeLessThanOrEqual(24)
    expect(await more.evaluate(node => getComputedStyle(node).borderTopColor)).toBe('rgb(90, 100, 117)')
    // Never « Effacer » in clear.
    expect(await page.getByRole('button', { name: /Effacer/u }).count()).toBe(0)
    await page.screenshot(captured(name))
    await more.click()
    await page.screenshot(captured(name.replace('.png', '-menu.png')))
    await page.close()
  })

  it('by keyboard alone: Tab reaches « Partager avec un canal », Enter opens it, the list and « Partager » follow; the « … » too', async () => {
    const page = await browser!.newPage({ viewport: { width: 1900, height: 1000 } })
    await page.goto(open(), { waitUntil: 'domcontentloaded' })
    await page.getByText(note, { exact: true }).waitFor({ timeout: 30_000 })
    const focused = async (): Promise<string> => page.evaluate(() => {
      const el = document.activeElement
      return el === null ? '' : el.getAttribute('aria-label') ?? el.textContent ?? ''
    })
    const reach = async (name: string): Promise<void> => {
      for (let n = 0; n < 30 && await focused() !== name; n += 1) await page.keyboard.press('Tab')
      expect(await focused()).toBe(name)
    }
    await reach('Partager avec un canal')
    await page.keyboard.press('Enter')
    const box = page.getByTestId('memory-share')
    await box.waitFor()
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('SELECT')
    await box.getByRole('combobox').selectOption('chn_c')
    await page.keyboard.press('Tab')
    expect(await focused()).toBe('Partager')
    await page.screenshot(captured('memoire-clavier-partage.png'))
    await page.keyboard.press('Escape')
    // The « … » of the owner's note, by keyboard: Enter opens it, « Effacer définitivement » is next.
    await reach('Plus sur cette note')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    expect(await focused()).toBe('Effacer définitivement')
    await page.screenshot(captured('memoire-clavier-menu.png'))
    await page.close()
  })

  it.each([
    ['chn_c', 'Tout le monde dans # Compta lira cette note : Stéphane, duke, Sophie.', 'memoire-partage-canal.png'],
    ['chn_d', 'Cette note sera lue par Stéphane, Sophie.', 'memoire-partage-direct.png'],
  ])('shared with %s: who will read it, said before « Partager »; the list stands still', async (target, words, name) => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    const errors: string[] = []
    page.on('pageerror', (error) => { errors.push(error.message) })
    await page.goto(open(), { waitUntil: 'domcontentloaded' })
    await page.getByText(note, { exact: true }).waitFor({ timeout: 30_000 })
    const box = page.getByTestId('memory-share')
    await shareOf(page).click()
    const list = box.getByRole('combobox')
    await list.selectOption('chn_c')
    const before = await list.boundingBox()
    const picked: readonly string[] = await list.selectOption(target)
    expect(picked).toHaveLength(1)
    const after = await list.boundingBox()
    expect(Math.abs((after?.x ?? 0) - (before?.x ?? -99))).toBeLessThanOrEqual(1)
    expect(Math.abs((after?.width ?? 0) - (before?.width ?? -99))).toBeLessThanOrEqual(1)
    expect(await page.getByTestId('memory-share-readers').innerText()).toBe(words)
    await page.screenshot(captured(name))
    expect(errors).toEqual([])
    await page.close()
  })

  it('« Partager » confirmed: the note is the channel\'s, said', async () => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    await page.goto(open(), { waitUntil: 'domcontentloaded' })
    await page.getByText(note, { exact: true }).waitFor({ timeout: 30_000 })
    const box = page.getByTestId('memory-share')
    await shareOf(page).click()
    const picked: readonly string[] = await box.getByRole('combobox').selectOption('chn_c')
    expect(picked).toHaveLength(1)
    await box.locator('button', { hasText: /^Partager$/u }).click()
    expect(await page.getByTestId('memory-shared').innerText()).toBe('Note partagée avec # Compta.')
    await page.screenshot(captured('memoire-partagee.png'))
    await page.close()
  })
})

describe('a message\'s « Supprimer », where it shows (23/12)', () => {
  it('on a phone (no hover): under its own message\'s corner, discreet; on a computer: on hover or focus only', async () => {
    const phone = await browser!.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    const page = await phone.newPage()
    await page.goto(`${origin}/?view=mixed`, { waitUntil: 'domcontentloaded' })
    await page.getByText('Non, merci.', { exact: true }).waitFor({ timeout: 30_000 })
    const mine = page.getByTestId('chat-message').filter({ hasText: 'Non, merci.' })
    const remove = mine.getByRole('button', { name: 'Supprimer' })
    expect(await remove.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
    // Only on one's own messages; never in Mémoire (no message there).
    const theirs = page.getByTestId('chat-message').filter({ hasText: 'Autre chose ?' })
    expect(await theirs.getByRole('button', { name: 'Supprimer' }).count()).toBe(0)
    await mine.scrollIntoViewIfNeeded()
    await page.screenshot(captured('fil-supprimer-telephone.png'))
    await phone.close()
    const desk = await browser!.newPage({ viewport: { width: 1900, height: 1000 } })
    await desk.goto(`${origin}/?view=mixed`, { waitUntil: 'domcontentloaded' })
    await desk.getByText('Non, merci.', { exact: true }).waitFor({ timeout: 30_000 })
    const deskMine = desk.getByTestId('chat-message').filter({ hasText: 'Non, merci.' })
    const deskRemove = deskMine.getByRole('button', { name: 'Supprimer' })
    expect(await deskRemove.evaluate(node => getComputedStyle(node).opacity)).toBe('0')
    await deskMine.hover()
    await desk.waitForTimeout(300)
    expect(await deskRemove.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
    await desk.close()
  })
})

describe('a turn\'s trace under its answer (23/12): folded, unfolded, in course; the lane, a channel, a direct', () => {
  const traceAt = (kind: string): string => `${origin}/?view=trace&kind=${kind}`

  it.each(['solo', 'team', 'direct'])('%s: « Réflexion · 41 s · 5 étapes » under the answer, the same way', async (kind) => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    const errors: string[] = []
    page.on('pageerror', (error) => { errors.push(error.message) })
    await page.goto(traceAt(kind), { waitUntil: 'domcontentloaded' })
    const answer = page.locator('[data-testid="chat-message"][data-id="ans_1"]')
    await answer.waitFor({ timeout: 30_000 })
    const line = answer.getByTestId('turn-trace-line')
    expect(await line.innerText()).toContain('Réflexion · 41 s · 5 étapes')
    await answer.evaluate((node) => { node.scrollIntoView({ block: 'center' }) })
    await page.screenshot(captured(`trace-repliee-${kind}.png`))
    expect(errors).toEqual([])
    await page.close()
  })

  it('unfolded from the keyboard: the steps in order, the reader\'s place kept; a long text scrolls in its own box', async () => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    await page.goto(traceAt('team'), { waitUntil: 'domcontentloaded' })
    const answer = page.locator('[data-testid="chat-message"][data-id="ans_1"]')
    await answer.waitFor({ timeout: 30_000 })
    await answer.evaluate((node) => { node.scrollIntoView({ block: 'center' }) })
    const asked = page.getByText('@assistant quels virements en décembre ?', { exact: true })
    const yOf = async (): Promise<number> => (await asked.boundingBox())?.y ?? Number.NaN
    const feed = page.getByTestId('chat-thread')
    const gap = async (): Promise<number> => feed.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)
    const y0 = await yOf()
    const head = answer.getByRole('button', { name: /Réflexion · 41 s/u })
    await head.focus()
    await page.keyboard.press('Enter')
    await answer.getByTestId('trace-step').first().waitFor()
    const y1 = await yOf()
    expect(Math.abs(y1 - y0)).toBeLessThan(2)
    expect(await head.getAttribute('aria-expanded')).toBe('true')
    const steps = await answer.getByTestId('trace-step').allInnerTexts()
    expect(steps.map(s => s.replace(/^[▸▾]\s*/u, ''))).toEqual([
      'Note de mémoire lue · < 1 s',
      'Réflexion · 12 s',
      'Qonto : list_transactions · < 1 s',
      'Contexte résumé · 10 s',
      'Étape masquée (accès restreint)',
    ])
    await page.screenshot(captured('trace-depliee.png'))
    // The thinking, unfolded on its own: 40 lines in a box that scrolls inside; the thread does not grow with it.
    await answer.getByRole('button', { name: /^Réflexion · 12 s$/u }).click()
    const box = answer.locator('pre.mw-trace-text')
    const sizes = await box.evaluate(node => ({ client: node.clientHeight, scroll: node.scrollHeight }))
    expect(sizes.client).toBeLessThanOrEqual(260)
    expect(sizes.scroll).toBeGreaterThan(sizes.client)
    expect(await answer.getByTestId('trace-cut').innerText()).toBe('Contenu coupé, trop long.')
    const y2 = await yOf()
    expect(Math.abs(y2 - y0)).toBeLessThan(2)
    expect(await gap()).toBeGreaterThan(0)
    await page.screenshot(captured('trace-etape-longue.png'))
    const measure = captured('trace-position-de-lecture.json')
    if (measure !== undefined) writeFileSync(measure.path, `${JSON.stringify({ y0, y1, y2 })}\n`)
    await page.close()
  })

  it('while the turn runs: the step in course is said, and moves on every 2 s', async () => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    await page.goto(traceAt('team'), { waitUntil: 'domcontentloaded' })
    const asking = page.locator('[data-testid="chat-message"][data-id="ask_2"]')
    await asking.waitFor({ timeout: 30_000 })
    const line = asking.getByTestId('turn-trace-line')
    expect(await line.innerText()).toContain('Réflexion en cours · 2 étapes')
    await line.getByRole('button').first().click()
    const now = asking.getByTestId('trace-current')
    await now.waitFor()
    const first = await now.innerText()
    expect(first).toMatch(/^En cours : Qonto : list_transactions · \d+ s$/u)
    await page.waitForTimeout(2600)
    expect(await now.innerText()).not.toBe(first)
    await asking.evaluate((node) => { node.scrollIntoView({ block: 'end' }) })
    await page.screenshot(captured('trace-en-cours.png'))
    await page.close()
  })
})

describe('« Messages plus anciens » (23/12): above the thread, the reader\'s place kept, a decided card joins its message', () => {
  it('reads the older messages without moving what is read; the card of an older message comes under it', async () => {
    const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } })
    const errors: string[] = []
    page.on('pageerror', (error) => { errors.push(error.message) })
    await page.goto(`${origin}/?view=older`, { waitUntil: 'domcontentloaded' })
    const first = page.locator('[data-testid="chat-message"][data-id="msg_19"]')
    await first.waitFor({ timeout: 30_000 })
    const feed = page.getByTestId('chat-thread')
    await feed.evaluate((node) => { node.scrollTop = 0 })
    expect(await page.getByTestId('card-decided-line').count()).toBe(0)
    await page.screenshot(captured('historique-avant.png'))
    const y0 = (await first.boundingBox())?.y ?? Number.NaN
    await page.getByRole('button', { name: 'Messages plus anciens' }).click()
    await page.locator('[data-testid="chat-message"][data-id="msg_01"]').waitFor()
    const y1 = (await first.boundingBox())?.y ?? Number.NaN
    expect(Math.abs(y1 - y0)).toBeLessThan(2)
    expect(await page.getByRole('button', { name: 'Messages plus anciens' }).count()).toBe(0)
    await page.screenshot(captured('historique-apres.png'))
    // The decided card of msg_02, older than the first page: now under its message, once.
    const lines = page.getByTestId('card-decided-line')
    expect(await lines.count()).toBe(1)
    const under = page.locator('[data-testid="chat-message"][data-id="msg_02"]').getByTestId('card-decided-line')
    expect(await under.count()).toBe(1)
    await feed.evaluate((node) => { node.scrollTop = 0 })
    await page.screenshot(captured('historique-carte.png'))
    const measure = captured('historique-position-de-lecture.json')
    if (measure !== undefined) writeFileSync(measure.path, `${JSON.stringify({ y0, y1 })}\n`)
    expect(errors).toEqual([])
    await page.close()
  })
})
