// Every file of the folders given that carries the marker, plain or compressed
// (the engine writes its sessions in zstd frames), by name or by content.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib'

const mark = process.env.PROOF_MARK
const forms = [mark, Buffer.from(mark, 'utf16le'), Buffer.from(mark).toString('hex')]
// base64 has three alignments: the middle of each is constant.
for (let pad = 0; pad < 3; pad += 1) forms.push(Buffer.from('x'.repeat(pad) + mark).toString('base64').slice(pad === 0 ? 0 : 4, -4))
const holds = bytes => forms.some(form => bytes.includes(form))

/** @param bytes - a file. @returns it, and what it holds once unpacked, frame by frame. */
function* views(bytes) {
  yield bytes
  for (const unpack of [gunzipSync, inflateSync]) try { yield unpack(bytes) } catch { /* not this format */ }
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  for (let at = bytes.indexOf(magic); at >= 0; at = bytes.indexOf(magic, at + 1)) starts.push(at)
  for (const [index, at] of starts.entries()) {
    // A cut last frame, as a killed process leaves: what can be read is read.
    for (const end of [starts[index + 1] ?? bytes.length, bytes.length]) {
      try { yield zstdDecompressSync(bytes.subarray(at, end), { finishFlush: 0 }) } catch { /* not a frame */ }
    }
  }
}

let files = 0
const found = []
const walk = (path) => {
  let entries
  try { entries = readdirSync(path, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const file = join(path, entry.name)
    if (entry.isDirectory()) { walk(file); continue }
    if (!entry.isFile()) continue
    files += 1
    if (entry.name.includes(mark)) found.push(file)
    else for (const view of views(readFileSync(file))) if (holds(view)) { found.push(file); break }
  }
}
for (const root of process.argv.slice(2)) { statSync(root); walk(root) }
for (const file of found) console.log(`FOUND ${file.replaceAll(mark, 'MARK')}`)
console.log(`SCAN ${files} files, ${found.length} with the marker`)
