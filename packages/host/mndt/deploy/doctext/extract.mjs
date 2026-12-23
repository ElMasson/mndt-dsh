/**
 * Reads the text of one document nobody vetted: PDF, Word (.docx) or Excel
 * (.xlsx), from the standard input; answers one JSON object on the standard
 * output. Started by src/doctext.ts through isolate.py: no network, no file but
 * this code. It reads parts and text; a macro, a formula, a link, an embedded
 * object or a remote template is data it never opens.
 */
import { SaxesParser } from 'saxes'
import { fromBuffer } from 'yauzl'

/** What one document may unfold to: bytes read out of its archive, parts, depth of its XML, pages, characters given back. */
const MAX_UNZIPPED = 160 * 1024 * 1024
const MAX_PARTS = 10_000
const MAX_DEPTH = 256
const MAX_PAGES = 1000
const MAX_CHARS = 2_000_000
const MAX_COLUMNS = 256

/** A reason to stop, told by its code. */
class Stop extends Error {
  constructor(code) { super(code); this.code = code }
}

/** The text given back: sections in the document's order, cut at MAX_CHARS. */
class Output {
  sections = []
  notes = new Set()
  truncated = false
  #left = MAX_CHARS

  /** @returns whether there is room for more. */
  add(title, text) {
    const clean = text.replace(/[^\P{Cc}\n\t]/gu, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    if (clean === '') return !this.truncated
    const kept = clean.slice(0, this.#left)
    this.#left -= kept.length
    this.sections.push({ title, text: kept })
    if (kept.length < clean.length || this.#left <= 0) this.truncated = true
    return !this.truncated
  }

  get full() { return this.truncated }
}

// ------------------------------------------------------------ the archive

/** @returns the archive's parts, by name: read only when asked, all counted together. */
async function archive(bytes) {
  const zip = await new Promise((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, autoClose: false }, (error, opened) => { if (error) reject(new Stop('damaged')); else resolve(opened) })
  })
  const entries = new Map()
  await new Promise((resolve, reject) => {
    zip.on('error', () => { reject(new Stop('damaged')) })
    zip.on('end', resolve)
    zip.on('entry', (entry) => {
      if (zip.entriesRead > MAX_PARTS) { reject(new Stop('too-much')); return }
      // Office reads names whatever their case, and the first of two alike.
      const name = entry.fileName.toLowerCase()
      if (!entries.has(name)) entries.set(name, entry)
      zip.readEntry()
    })
    zip.readEntry()
  })
  let left = MAX_UNZIPPED
  return {
    names: [...entries.keys()],
    has: name => entries.has(name.toLowerCase()),
    /** @param name - a part. @param onChunk - given its bytes as they are unfolded. */
    async read(name, onChunk) {
      const entry = entries.get(name.toLowerCase())
      if (entry === undefined) return false
      if (entry.isEncrypted()) throw new Stop('protected')
      const stream = await new Promise((resolve, reject) => {
        zip.openReadStream(entry, (error, opened) => { if (error) reject(new Stop('damaged')); else resolve(opened) })
      })
      try {
        for await (const chunk of stream) {
          left -= chunk.length
          if (left < 0) throw new Stop('too-much')
          onChunk(chunk)
        }
      } catch (error) {
        throw error instanceof Stop ? error : new Stop('damaged')
      } finally {
        stream.destroy()
      }
      return true
    },
  }
}

/** @param name - an XML name. @returns it without its prefix. */
const local = name => name.slice(name.indexOf(':') + 1)

/**
 * Read one XML part. A document type is refused outright: no entity of the
 * document's own, inside nor outside, is ever defined.
 */
async function xml(parts, name, on) {
  const parser = new SaxesParser({ xmlns: false })
  let depth = 0
  const fail = () => { throw new Stop('damaged') }
  parser.on('error', fail)
  parser.on('doctype', fail)
  parser.on('opentag', (tag) => {
    depth += 1
    if (depth > MAX_DEPTH) throw new Stop('too-much')
    on.open?.(local(tag.name), tag.attributes)
  })
  parser.on('closetag', (tag) => { depth -= 1; on.close?.(local(tag.name)) })
  const text = value => { on.text?.(value) }
  parser.on('text', text)
  parser.on('cdata', text)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const write = (chunk) => {
    try {
      parser.write(chunk)
    } catch (error) {
      throw error instanceof Stop ? error : new Stop('damaged')
    }
  }
  const decode = (...given) => { try { return decoder.decode(...given) } catch { throw new Stop('damaged') } }
  const found = await parts.read(name, (chunk) => { write(decode(chunk, { stream: true })) })
  if (!found) return false
  write(decode())
  try { parser.close() } catch (error) { throw error instanceof Stop ? error : new Stop('damaged') }
  return true
}

/** @returns an attribute whatever its prefix. */
const attribute = (attributes, name) => {
  for (const [key, value] of Object.entries(attributes)) if (local(key) === name) return value
  return undefined
}

// --------------------------------------------------------------------- Word

async function word(parts, output) {
  const read = async (name, title) => {
    if (output.full) return
    let text = ''
    let inText = false
    let skipped = 0
    let hidden = false
    let cells = 0
    const found = await xml(parts, name, {
      open: (tag, attributes) => {
        // The same drawing written twice: its first form is enough.
        if (tag === 'Fallback') skipped += 1
        else if (tag === 'r') hidden = false
        else if (tag === 'vanish' || tag === 'webHidden') hidden = !['0', 'false', 'off'].includes(attribute(attributes, 'val') ?? '')
        else if (tag === 't') inText = true
        else if (tag === 'tab' && skipped === 0) text += '\t'
        else if ((tag === 'br' || tag === 'cr') && skipped === 0) text += '\n'
        else if (tag === 'noBreakHyphen' && skipped === 0) text += '-'
        else if (tag === 'tr') cells = 0
        else if (tag === 'tc') {
          text = cells > 0 ? `${text.trimEnd()}\t` : text
          cells += 1
        }
      },
      close: (tag) => {
        if (tag === 'Fallback') skipped -= 1
        else if (tag === 't') inText = false
        else if (tag === 'p' && skipped === 0) text += '\n'
        else if (tag === 'tr') text = `${text.trimEnd()}\n`
      },
      text: (value) => {
        if (!inText || skipped > 0) return
        // Text the author hid is not what a person sees in the file: left out, and said.
        if (hidden) output.notes.add('hidden-text')
        else if (text.length <= MAX_CHARS) text += value
      },
    })
    if (found) output.add(title, text)
  }
  await read('word/document.xml', undefined)
  for (const name of parts.names.filter(part => /^word\/header\d*\.xml$/.test(part))) await read(name, 'En-tête')
  for (const name of parts.names.filter(part => /^word\/footer\d*\.xml$/.test(part))) await read(name, 'Pied de page')
  await read('word/footnotes.xml', 'Notes de bas de page')
  await read('word/endnotes.xml', 'Notes de fin')
  await read('word/comments.xml', 'Commentaires')
}

// -------------------------------------------------------------------- Excel

/** Excel's own date formats, then what a custom one is told by. */
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])
const isDateFormat = code => /[ymdhs]/i.test(code.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ''))

/** @returns a date as a person reads it, or the number when it is none. */
function dateOf(value, from1904) {
  const serial = Number(value)
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_466) return value
  if (serial < 1) return new Date(Math.round(serial * 86_400) * 1000).toISOString().slice(11, 19)
  // Excel counts a 29 February 1900 that never was.
  const days = from1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial
  const at = new Date(Math.round((days - 25_569) * 86_400) * 1000).toISOString()
  return at.endsWith('T00:00:00.000Z') ? at.slice(0, 10) : at.slice(0, 19).replace('T', ' ')
}

/** @returns a cell's column, from 0. */
function columnOf(reference) {
  let column = 0
  for (const letter of /^[A-Z]{1,3}/.exec(reference ?? '')?.[0] ?? '') column = column * 26 + letter.charCodeAt(0) - 64
  return column - 1
}

async function excel(parts, output) {
  const sheets = []
  let from1904 = false
  await xml(parts, 'xl/workbook.xml', {
    open: (tag, attributes) => {
      if (tag === 'workbookPr') from1904 = ['1', 'true'].includes(attributes.date1904 ?? '')
      else if (tag === 'sheet') sheets.push({ name: attributes.name ?? '', id: attribute(attributes, 'id'), hidden: (attributes.state ?? 'visible') !== 'visible' })
    },
  })
  const targets = new Map()
  await xml(parts, 'xl/_rels/workbook.xml.rels', {
    open: (tag, attributes) => {
      // A target outside the file is never followed.
      if (tag !== 'Relationship' || attributes.TargetMode === 'External') return
      const target = attributes.Target ?? ''
      targets.set(attributes.Id, target.startsWith('/') ? target.slice(1) : `xl/${target}`)
    },
  })
  const formats = new Map()
  const styles = []
  let inCells = false
  await xml(parts, 'xl/styles.xml', {
    open: (tag, attributes) => {
      if (tag === 'numFmt') formats.set(Number(attributes.numFmtId), attributes.formatCode ?? '')
      else if (tag === 'cellXfs') inCells = true
      else if (tag === 'xf' && inCells) styles.push(Number(attributes.numFmtId ?? 0))
    },
    close: (tag) => { if (tag === 'cellXfs') inCells = false },
  })
  const isDate = styles.map(id => (formats.has(id) ? isDateFormat(formats.get(id)) : DATE_FORMATS.has(id)))
  const shared = []
  let item = ''
  let inText = false
  let phonetic = false
  await xml(parts, 'xl/sharedStrings.xml', {
    open: (tag) => { if (tag === 'si') item = ''; else if (tag === 't') inText = true; else if (tag === 'rPh') phonetic = true },
    close: (tag) => { if (tag === 'si') shared.push(item); else if (tag === 't') inText = false; else if (tag === 'rPh') phonetic = false },
    text: (value) => { if (inText && !phonetic) item += value },
  })
  for (const sheet of sheets) {
    if (output.full) break
    // A hidden sheet is not what a person sees: left out, and said.
    if (sheet.hidden) { output.notes.add('hidden-sheets'); continue }
    const target = targets.get(sheet.id)
    if (target === undefined) continue
    let text = ''
    let row = []
    let number = 0
    let cell
    let reading = false
    await xml(parts, target, {
      open: (tag, attributes) => {
        if (tag === 'row') { row = []; number = Number(attributes.r ?? number + 1) }
        else if (tag === 'c') cell = { column: attributes.r === undefined ? row.length : columnOf(attributes.r), type: attributes.t ?? 'n', style: Number(attributes.s ?? 0), value: '' }
        else if ((tag === 'v' || tag === 't') && cell !== undefined) reading = true
      },
      text: (value) => { if (reading) cell.value += value },
      close: (tag) => {
        if (tag === 'v' || tag === 't') reading = false
        else if (tag === 'c' && cell !== undefined) {
          const { column, type, style, value } = cell
          cell = undefined
          if (value === '') return
          if (column < 0 || column >= MAX_COLUMNS) { output.notes.add('wide-sheet'); return }
          while (row.length < column) row.push('')
          row[column] = (type === 's' ? shared[Number(value)] ?? '' : type === 'b' ? (value === '1' ? 'VRAI' : 'FAUX') : type === 'n' && isDate[style] === true ? dateOf(value, from1904) : value)
            .replace(/[\t\r\n]+/g, ' ')
        } else if (tag === 'row' && row.length > 0 && text.length <= MAX_CHARS) text += `${number}\t${row.join('\t')}\n`
      },
    })
    output.add(`Feuille « ${sheet.name.slice(0, 80)} »`, text)
  }
}

// ---------------------------------------------------------------------- PDF

async function pdf(bytes, output) {
  // Its drawing side is never used, and asks for this name as it loads.
  globalThis.DOMMatrix ??= class DOMMatrix {}
  globalThis.ImageData ??= class ImageData {}
  globalThis.Path2D ??= class Path2D {}
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const folder = new URL('../../', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))
  const { fileURLToPath } = await import('node:url')
  const task = getDocument({
    data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS, isEvalSupported: false, useSystemFonts: false, disableFontFace: true,
    useWasm: false, enableXfa: false, isImageDecoderSupported: false, isOffscreenCanvasSupported: false, maxImageSize: 0, stopAtErrors: false,
    cMapUrl: fileURLToPath(new URL('cmaps/', folder)), cMapPacked: true, standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', folder)),
  })
  let document
  try {
    document = await task.promise
  } catch (error) {
    throw new Stop(error?.name === 'PasswordException' ? 'protected' : 'damaged')
  }
  for (let number = 1; number <= document.numPages; number += 1) {
    if (number > MAX_PAGES) { output.truncated = true; break }
    let text = ''
    try {
      const page = await document.getPage(number)
      const content = await page.getTextContent({ includeMarkedContent: false })
      for (const item of content.items) if (text.length <= MAX_CHARS) text += item.str + (item.hasEOL ? '\n' : '')
      page.cleanup()
    } catch {
      output.notes.add('unread-pages')
    }
    if (!output.add(`Page ${number}`, text)) break
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  const output = new Output()
  let kind
  // By what it holds, never by its name.
  if (bytes.subarray(0, 1024).includes('%PDF-')) {
    kind = 'pdf'
    await pdf(bytes, output)
  } else if (bytes.subarray(0, 4).equals(Buffer.from('PK\x03\x04', 'latin1'))) {
    const parts = await archive(bytes)
    if (parts.has('word/document.xml')) { kind = 'docx'; await word(parts, output) }
    else if (parts.has('xl/workbook.xml')) { kind = 'xlsx'; await excel(parts, output) }
    else throw new Stop('unsupported')
    if (parts.names.some(name => name.endsWith('vbaproject.bin'))) output.notes.add('macros-ignored')
  } else if (bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))) {
    // The older Office container: a .doc, a .xls, or a recent file under a password.
    throw new Stop(bytes.includes(Buffer.from('EncryptedPackage', 'utf16le')) ? 'protected' : 'old-format')
  } else throw new Stop('unsupported')
  if (output.sections.length === 0) throw new Stop('no-text')
  return { ok: true, kind, sections: output.sections, truncated: output.truncated, notes: [...output.notes] }
}

const answer = await main().catch(error => ({ ok: false, code: error instanceof Stop ? error.code : 'damaged' }))
process.stdout.write(JSON.stringify(answer), () => { process.exit(0) })
