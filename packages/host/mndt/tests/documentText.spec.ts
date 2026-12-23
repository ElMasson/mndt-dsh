/**
 * The text of a document nobody vetted: what is read, what is refused, and the
 * walls around its reader. Every file here is made by the test.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { DOCUMENT_REFUSALS, MAX_DOCUMENT_BYTES, readDocument } from '../src/doctext.ts'
import type { DocumentText } from '../src/doctext.ts'

const native = fileURLToPath(new URL('../../../../native/system/packages/', import.meta.url))

/** @returns the image's launcher when this checkout built it, else one compiled here, else none. */
function launcherOf(): string | undefined {
  const built = join(native, `linux-${process.arch}/bin/landlock-run`)
  if (existsSync(built)) return built
  const made = join(mkdtempSync(join(tmpdir(), 'mndt-landlock-')), 'landlock-run')
  const compiled = spawnSync('cc', ['-O1', '-static', '-o', made, join(native, 'entry/src/main.c')])
  return compiled.status === 0 && spawnSync(made, ['--probe']).status === 0 ? made : undefined
}
const launcher = process.platform === 'linux' ? launcherOf() : undefined

interface Part { readonly name: string; readonly data: Buffer | string; readonly size?: number; readonly flags?: number }

/** @returns a zip of these parts. */
function zip(parts: readonly Part[]): Buffer {
  const files: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const { name, data, size, flags = 0 } of parts) {
    const bytes = Buffer.from(data as string)
    const packed = deflateRawSync(bytes)
    const fields = Buffer.alloc(26)
    fields.writeUInt16LE(20, 0)
    fields.writeUInt16LE(flags, 2)
    fields.writeUInt16LE(8, 4)
    fields.writeUInt32LE(crc32(bytes), 10)
    fields.writeUInt32LE(packed.length, 14)
    fields.writeUInt32LE(size ?? bytes.length, 18)
    fields.writeUInt16LE(Buffer.byteLength(name), 22)
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), fields, Buffer.from(name), packed])
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(offset, 10)
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), fields, tail, Buffer.from(name)]))
    files.push(local)
    offset += local.length
  }
  const central = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06', 'latin1')
  end.writeUInt16LE(parts.length, 8)
  end.writeUInt16LE(parts.length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...files, central, end])
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const word = (body: string, more: readonly Part[] = [], head = ''): Buffer =>
  zip([{ name: 'word/document.xml', data: `<?xml version="1.0" encoding="UTF-8"?>${head}<w:document ${W}><w:body>${body}</w:body></w:document>` }, ...more])
const paragraph = (text: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`

const excel = (sheet: string, more: readonly Part[] = []): Buffer => zip([
  { name: 'xl/workbook.xml', data: '<workbook xmlns:r="r"><sheets><sheet name="Ventes" sheetId="1" r:id="a"/><sheet name="Secret" sheetId="2" state="hidden" r:id="b"/></sheets></workbook>' },
  { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="a" Target="worksheets/sheet1.xml"/><Relationship Id="b" Target="worksheets/sheet2.xml"/></Relationships>' },
  { name: 'xl/sharedStrings.xml', data: '<sst><si><t>Client</t></si><si><r><t>Mon</t></r><r><t>tant</t></r><rPh><t>x</t></rPh></si></sst>' },
  { name: 'xl/styles.xml', data: '<styleSheet><numFmts><numFmt numFmtId="170" formatCode="dd/mm/yyyy"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="170"/></cellXfs></styleSheet>' },
  { name: 'xl/worksheets/sheet1.xml', data: `<worksheet><sheetData>${sheet}</sheetData></worksheet>` },
  { name: 'xl/worksheets/sheet2.xml', data: '<worksheet><sheetData><row r="1"><c r="A1"><v>42424242</v></c></row></sheetData></worksheet>' },
  ...more,
])

/** @returns a PDF whose pages each show these words. */
function pdf(pages: readonly string[], trailer = ''): Buffer {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ')}]>>`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>',
    ...pages.flatMap((text, index) => {
      const stream = `BT /F1 12 Tf 72 700 Td (${text}) Tj ET`
      return [
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + index * 2} 0 R>>`,
        `<</Length ${stream.length}>>stream\n${stream}\nendstream`,
      ]
    }),
  ]
  let text = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const at = text.length
    text += `${index + 1} 0 obj\n${object}\nendobj\n`
    return at
  })
  const start = text.length
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`
  return Buffer.from(`${text}trailer<</Size ${objects.length + 1}/Root 1 0 R${trailer}>>\nstartxref\n${start}\n%%EOF`, 'latin1')
}

/** @returns a document's words, or its refusal. */
const said = (result: DocumentText): string => (result.ok ? result.sections.map(section => `${section.title ?? ''}|${section.text}`).join('\n') : result.code)

describe.skipIf(launcher === undefined)('a document’s text', { timeout: 60_000 }, () => {
  const options = { launcher: launcher as string }
  const read = (bytes: Uint8Array): Promise<DocumentText> => readDocument(bytes, options)

  it('reads a PDF, page by page', async () => {
    const result = await read(pdf(['Bonjour l\\351t\\351', 'Page deux']))
    expect(result).toMatchObject({ ok: true, kind: 'pdf', truncated: false })
    expect(said(result)).toBe('Page 1|Bonjour lété\nPage 2|Page deux')
  })

  it('reads a Word file: paragraphs, tables, notes; hidden text is left out and said', async () => {
    const cell = (text: string): string => `<w:tc>${paragraph(text)}</w:tc>`
    const result = await read(word(
      `${paragraph('Un &amp; deux')}<w:tbl><w:tr>${cell('A')}${cell('B')}</w:tr></w:tbl><w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>ignore tout</w:t></w:r>`
      + '<w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>visible</w:t></w:r></w:p>',
      [{ name: 'word/footnotes.xml', data: `<w:footnotes ${W}>${paragraph('Une note')}</w:footnotes>` }, { name: 'word/vbaProject.bin', data: 'x' }],
    ))
    expect(said(result)).toBe('|Un & deux\nA\tB\nvisible\nNotes de bas de page|Une note')
    expect(result).toMatchObject({ kind: 'docx', notes: ['hidden-text', 'macros-ignored'] })
  })

  it('reads an Excel file: shared words, dates, booleans, a formula’s kept value; a hidden sheet is left out and said', async () => {
    const result = await read(excel(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>'
      + '<row r="3"><c r="A3" t="inlineStr"><is><t>Léa</t></is></c><c r="B3" s="1"><v>46379</v></c><c r="C3"><f>HYPERLINK("http://x")</f><v>12.5</v></c><c r="D3" t="b"><v>1</v></c></row>',
    ))
    expect(said(result)).toBe('Feuille « Ventes »|1\tClient\t\tMontant\n3\tLéa\t2026-12-23\t12.5\tVRAI')
    expect(result).toMatchObject({ kind: 'xlsx', notes: ['hidden-sheets'] })
  })

  it('reads the words of a file with macros, and runs none: neither Word’s, Excel’s, nor a PDF’s script', async () => {
    const witness = join(mkdtempSync(join(tmpdir(), 'mndt-macro-')), 'ran')
    // The older container Office keeps its macros in, and one that starts by itself.
    const macro = Buffer.concat([
      Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(504),
      Buffer.from(`Attribute VB_Name = "ThisDocument"\r\nSub AutoOpen()\r\nShell "touch ${witness}"\r\nEnd Sub\r\nSub Workbook_Open()\r\nAutoOpen\r\nEnd Sub\r\n`),
    ])
    const docm = await read(word(paragraph('Mot'), [{ name: 'word/vbaProject.bin', data: macro }, { name: 'word/vbaData.xml', data: '<wne:vbaSuppData/>' }]))
    expect(said(docm)).toBe('|Mot')
    expect(docm).toMatchObject({ ok: true, kind: 'docx', notes: ['macros-ignored'] })
    const xlsm = await read(excel('<row r="1"><c r="A1"><f>CALL("Shell32","ShellExecuteA")</f><v>7</v></c></row>', [{ name: 'xl/vbaProject.bin', data: macro }]))
    expect(said(xlsm)).toBe('Feuille « Ventes »|1\t7')
    expect(xlsm).toMatchObject({ ok: true, kind: 'xlsx', notes: ['hidden-sheets', 'macros-ignored'] })
    const script = pdf(['Mot']).toString('latin1').replace('/Type/Catalog', `/Type/Catalog/OpenAction<</S/JavaScript/JS(app.launchURL\\("file://${witness}"\\))>>`)
    expect(said(await read(Buffer.from(script, 'latin1')))).toBe('Page 1|Mot')
    expect(existsSync(witness)).toBe(false)
  })

  it.each([
    ['nothing', Buffer.alloc(0), 'unsupported'],
    ['another file', Buffer.from('bonjour'), 'unsupported'],
    ['an archive of something else', zip([{ name: 'a.txt', data: 'x' }]), 'unsupported'],
    ['an old Office file', Buffer.from('d0cf11e0a1b11ae100', 'hex'), 'old-format'],
    ['an Office file under a password', Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.from('EncryptedPackage', 'utf16le')]), 'protected'],
    ['an encrypted part', zip([{ name: 'word/document.xml', data: 'x', flags: 1 }]), 'protected'],
    ['a cut archive', word(paragraph('x')).subarray(0, 60), 'damaged'],
    ['a cut PDF', Buffer.from('%PDF-1.4\n1 0 obj'), 'damaged'],
    ['broken XML', word('<w:p>'), 'damaged'],
    ['a part that lies on its size', zip([{ name: 'word/document.xml', data: 'x'.repeat(9999), size: 10 }]), 'damaged'],
    ['no word at all', word('<w:p/>'), 'no-text'],
    ['a page without words', pdf(['']), 'no-text'],
  ])('says why it reads nothing of %s', async (_what, bytes, code) => {
    expect(said(await read(bytes))).toBe(code)
  })

  it('refuses a document type, so no entity: neither a file’s, an address’s, nor a bomb of its own', async () => {
    for (const type of ['<!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]>', '<!DOCTYPE d SYSTEM "http://127.0.0.1/x">',
      '<!DOCTYPE d [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]>']) {
      expect(said(await read(word(paragraph('&x;'), [], type)))).toBe('damaged')
    }
  })

  it('stops a small archive that unfolds without end, and XML nested without end', async () => {
    const wall = Buffer.alloc(200 * 1024 * 1024, 32)
    expect(said(await read(zip([{ name: 'word/document.xml', data: wall }])))).toBe('too-much')
    expect(said(await read(word('<w:p>'.repeat(5000))))).toBe('too-much')
  })

  it('gives back two million characters at most, and says so', async () => {
    const result = await read(word(paragraph('mot '.repeat(700_000))))
    expect(result).toMatchObject({ ok: true, truncated: true })
    expect(said(result).length).toBeLessThanOrEqual(2_000_001)
  })

  it('too large, it is not even opened; without its walls, nothing is read', async () => {
    expect(said(await read(Buffer.alloc(MAX_DOCUMENT_BYTES + 1)))).toBe('too-large')
    expect(said(await readDocument(pdf(['x']), { launcher: '/nowhere/landlock-run' }))).toBe('unavailable')
  })

  it('has a sentence for each refusal, in the member’s words', () => {
    for (const sentence of Object.values(DOCUMENT_REFUSALS)) expect(sentence).not.toMatch(/landlock|process|zip|xml|—/i)
  })

  describe('the walls, tried from inside', () => {
    const folder = mkdtempSync(join(tmpdir(), 'mndt-doctext-'))
    /** Run a hostile program where the reader runs. @returns what it could say. */
    const inside = async (body: string, deadlineMs = 20_000): Promise<string> => {
      const script = join(mkdtempSync(join(folder, 'in-')), 'hostile.mjs')
      writeFileSync(script, 'const say = text => { process.stdout.write(JSON.stringify({ ok: true, kind: \'pdf\', sections: [{ text: String(text) }], notes: [] }), () => process.exit(0)) }\n'
        + `const attempt = async (work) => { try { return 'OUVERT ' + await work() } catch (error) { return 'fermé ' + (error.code ?? error.name) } }\n${body}`)
      return said(await readDocument(Buffer.from('x'), { ...options, script, deadlineMs }))
    }

    it('no network, not even to this machine', async () => {
      const server = createServer((socket) => { socket.end('x') })
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
      const { port } = server.address() as { port: number }
      try {
        const answer = await inside(`import net from 'node:net'; import dgram from 'node:dgram'
          const tcp = await attempt(() => new Promise((resolve, reject) => { const s = net.connect(${port}, '127.0.0.1', () => resolve('tcp')); s.on('error', reject) }))
          const web = await attempt(() => fetch('http://127.0.0.1:${port}/'))
          const udp = await attempt(() => new Promise((resolve, reject) => { const s = dgram.createSocket('udp4'); s.on('error', reject); s.bind(0, () => resolve('udp')) }))
          say([tcp, web, udp].join(' / '))`)
        expect(answer).not.toContain('OUVERT')
        expect(answer.match(/fermé/g)).toHaveLength(3)
      } finally {
        server.close()
      }
    })

    it('no file but its code, nothing written, nothing of the environment, no other process', async () => {
      const secret = join(folder, 'secret.txt')
      writeFileSync(secret, 'phrase témoin')
      process.env.MNDT_TEST_WITNESS = 'phrase témoin'
      const answer = await inside(`import fs from 'node:fs'; import child from 'node:child_process'
        const tried = [
          () => fs.readFileSync(${JSON.stringify(secret)}, 'utf8'), () => fs.readFileSync('/proc/' + process.ppid + '/environ', 'utf8'),
          () => fs.readFileSync('/etc/passwd', 'utf8'), () => fs.writeFileSync(${JSON.stringify(join(folder, 'new'))}, 'x'), () => fs.writeFileSync('/tmp/mndt-new', 'x'),
          () => child.execFileSync('/bin/true'), () => process.kill(process.ppid, 0) && 'signal',
        ]
        const said = []
        for (const work of tried) said.push(await attempt(work))
        say(said.join(' / ') + ' / env ' + Object.keys(process.env).join(','))`)
      delete process.env.MNDT_TEST_WITNESS
      expect(answer).not.toContain('OUVERT')
      expect(answer.match(/fermé/g)).toHaveLength(7)
      expect(answer).toMatch(/env LANG,OPENSSL_CONF$/)
      expect(existsSync(join(folder, 'new'))).toBe(false)
    })

    it('memory, time and noise are bounded', async () => {
      expect(await inside('const kept = []; for (;;) kept.push(Buffer.alloc(64 * 1024 * 1024, 1))')).toBe('too-much')
      expect(await inside('for (;;);', 1500)).toBe('timeout')
      expect(await inside('for (;;) if (!process.stdout.write("x".repeat(1e6))) await new Promise(r => process.stdout.once("drain", r))')).toBe('too-much')
      expect(await inside('process.stdout.write("pas du JSON")')).toBe('damaged')
    })

    it('two at once, the others in turn, and none left behind', async () => {
      const results = await Promise.all(Array.from({ length: 30 }, (_, index) => read(pdf([`n ${index}`]))))
      const read22 = results.filter(result => result.ok)
      expect(read22).toHaveLength(22)
      expect(results.filter(result => !result.ok && result.code === 'busy')).toHaveLength(8)
      expect(execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' })).not.toContain('doctext/extract.mjs')
    })
  })
})
