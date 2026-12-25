#!/usr/bin/env node
/**
 * Browser control inside one person's sandbox.
 *
 * The container holds a single Chromium and this small server. It speaks five
 * verbs: open a page, click, type, screenshot, close. The product reaches it
 * over the front network with a shared token; nothing else is exposed, and the
 * process dies with the container.
 */
import { createServer } from 'node:http'
import { chromium } from 'playwright-core'

const PORT = Number(process.env.AGENT_PORT ?? 9223)
const TOKEN = process.env.AGENT_TOKEN ?? ''
const PROXY = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? ''

let browser = null
let page = null

/** A page the way out of this computer refused: its site is not one the owner opened. */
class SiteClosed extends Error {}

/** @returns the live page, launching Chromium on first use. */
async function currentPage() {
  if (page !== null && !page.isClosed()) return page
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-zygote'],
    // A member's computer has no route out but its egress proxy: name it to Chromium.
    ...(PROXY === '' ? {} : { proxy: { server: PROXY } }),
  })
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  return page
}

/**
 * On a member's computer (a proxy is named), each address opens in a context of
 * its own, empty: no cookie, no storage, no worker of the page before. It is never
 * the desktop's browser, whose profile is in the member's files.
 * @returns a blank page in a new, empty context.
 */
async function emptyPage() {
  await currentPage()
  for (const context of browser.contexts()) await context.close()
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', acceptDownloads: false })
  page = await context.newPage()
  return page
}

/** @param selector - CSS selector or text= form. @returns a Playwright locator. */
function locatorOf(target, selector) {
  const raw = String(selector ?? '').trim()
  if (raw === '') throw new Error('selector is required')
  if (raw.startsWith('text=')) return target.getByText(raw.slice(5))
  return target.locator(raw)
}

/**
 * Run one command and return a JSON-safe result.
 * @param body - parsed request body.
 * @returns result object.
 */
async function run(body) {
  const op = String(body.op ?? '')
  if (op === 'close') {
    if (browser !== null) await browser.close()
    browser = null
    page = null
    return { ok: true, closed: true }
  }
  if (op === 'status') return { ok: true, url: page?.url() ?? '', closed: page === null }
  if (op === 'goto') {
    const url = String(body.url ?? '').trim()
    if (!/^https?:\/\//.test(url)) throw new Error('url must start with http:// or https://')
    const opened = PROXY === '' ? await currentPage() : await emptyPage()
    try {
      await opened.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 })
      // Plain http answers the proxy's own refusal as if it were the page.
      if (PROXY !== '' && !opened.url().startsWith('https://')) throw new SiteClosed('the page left https')
    } catch (error) {
      // The proxy refuses the connection (403 to CONNECT): the address itself, or where it redirected.
      const closed = error instanceof SiteClosed || (PROXY !== '' && String(error).includes('ERR_TUNNEL_CONNECTION_FAILED'))
      if (!closed) throw error
      await opened.goto('about:blank').catch(() => undefined)
      throw new SiteClosed('the site is not open to the agents')
    }
    return { ok: true, url: opened.url(), title: await opened.title() }
  }
  const target = await currentPage()
  if (op === 'click') {
    await locatorOf(target, body.selector).first().click({ timeout: 15_000 })
    await target.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => undefined)
    return { ok: true, url: target.url() }
  }
  if (op === 'fill') {
    await locatorOf(target, body.selector).first().fill(String(body.text ?? ''), { timeout: 15_000 })
    return { ok: true }
  }
  if (op === 'press') {
    await locatorOf(target, body.selector).first().press(String(body.key ?? 'Enter'), { timeout: 15_000 })
    return { ok: true }
  }
  if (op === 'text') {
    const text = body.selector === undefined
      ? await target.evaluate(() => document.body.innerText)
      : await locatorOf(target, body.selector).first().innerText({ timeout: 15_000 })
    return { ok: true, text: String(text).slice(0, 4000) }
  }
  if (op === 'screenshot') {
    const buffer = await target.screenshot({ fullPage: body.full === true })
    return { ok: true, png: buffer.toString('base64'), url: target.url() }
  }
  throw new Error(`unknown op ${op}`)
}

const server = createServer((req, res) => {
  const reply = (status, body) => {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
    res.end(payload)
  }
  if (TOKEN !== '' && req.headers['x-agent-token'] !== TOKEN) {
    reply(403, { error: 'an agent token is required' })
    return
  }
  if (req.method === 'GET' && req.url === '/health') {
    reply(200, { ok: true })
    return
  }
  if (req.method !== 'POST') {
    reply(404, { error: 'unknown path' })
    return
  }
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    void (async () => {
      try {
        reply(200, await run(JSON.parse(raw === '' ? '{}' : raw)))
      } catch (error) {
        // Its own words go to stderr; the caller reads one sentence.
        process.stderr.write(`browser-agent: an action failed: ${error instanceof Error ? error.message : String(error)}\n`)
        if (error instanceof SiteClosed) reply(403, { error: 'the site is not open to the agents', code: 'site-closed' })
        else reply(400, { error: 'the action failed' })
      }
    })()
  })
})

// The loopback unless told: a capture session, reached over the front network, says AGENT_HOST=0.0.0.0.
server.listen(PORT, process.env.AGENT_HOST ?? '127.0.0.1', () => {
  console.log(`browser agent: listening on ${PORT}`)
})
