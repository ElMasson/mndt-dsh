/**
 * A key pasted in a thread is masked before the model reads it and before it is kept
 * (decision of 04/12). The screen adds no detection: this is the only one.
 *
 * Not an intelligence of the message (rule n°2): a technical recognition of secrets,
 * as the logs' `token=` redaction. Two parts:
 * - the writer's own keys, as the vault holds them, wherever they appear, raw or
 *   %-encoded (`%2B`, `%2f`…), even cut by blanks or line breaks (a paste wrapped by a client);
 * - in the text and in a link's query or fragment (never its scheme, host or path), a
 *   token shaped like an API key: at least 32 characters of a key's alphabet (base64's
 *   « / » and « + » included), with lower case, upper case and digits mixed, possibly
 *   cut by single blanks or line breaks: the fragments are joined and the whole is read
 *   (each fragment before the last carries a digit; the tail may be letters alone,
 *   with a case change inside: a plain word after a key is never joined). Shapes a
 *   conversation carries (a commit, a UUID, a hash: one case only; prose: no digit in
 *   its words; a link's path, a document's identifier) never match.
 *
 * Not masked (said in the conception): the memory's notes and the cards' titles,
 * which an agent writes, never a person's paste. Accepted residue for a key UNKNOWN to
 * the vault: one in a link's path or userinfo, a cut key whose tail is lower case alone,
 * and a cut key whose fragment at its start or in its middle carries no digit. The vault's own
 * keys are masked everywhere, links included, in any %-encoded form.
 *
 * Linear in the text: the writer's keys sought in the text read once as bytes (blanks dropped,
 * %xx decoded), by Knuth-Morris-Pratt, never a pattern that goes back; a cut key joined from 8
 * fragments at most; a text of 64 Ki UTF-16 code units at most (a JavaScript string's length;
 * longer: refused whole, 413).
 *
 * A key's alphabet takes in `! * ' ( ) ~`, which a URL carries raw. Known keys of fewer than 8
 * characters are not sought: the vault never keeps one (keyShape). A writer's known keys are
 * {@link MAX_KNOWN_KEYS} at most, one per file they hold, the catalog's or not (keysOf; more is
 * refused there and here): the cost stays O(text × MAX_KNOWN_KEYS).
 */

/**
 * The most keys a writer's message is masked for: one per connection file they hold, a
 * connector out of the catalog included (one dropped from it since, or written by hand).
 * A writer holding more files is refused (keysOf), never masked for a part of them.
 */
export const MAX_KNOWN_KEYS = 16

/** What replaces a masked key. */
export const MASKED = '[clé masquée]'

/**
 * The longest text masked: 64 Ki UTF-16 code units (a JavaScript string's length, what the
 * route reads), so at most 192 KiB of UTF-8. The masking is linear in the text, bounded
 * here: a longer message is refused whole (413, never echoed), never masked in part.
 */
export const MAX_MASKED_LENGTH = 64 * 1024

/** A text longer than {@link MAX_MASKED_LENGTH}: refused, never masked in part. */
export class MessageTooLong extends Error {
  constructor() {
    super('a message longer than the masking reads')
    this.name = 'MessageTooLong'
  }
}

/** The most fragments joined into one cut key (a key wrapped over 8 lines at most), and their length. */
const MAX_JOINED = 8
const MAX_JOINED_LENGTH = 1024

/** The longest cut between two fragments of a key (one line break and its indentation). */
const MAX_CUT = 16

/** A link: its scheme, host and path are left whole (a document's identifier is not a key); its query and fragment are not. */
const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi

/** A fragment of a key's alphabet (`%` for a key %-encoded in a link: `%2B`, `%2F`; `! * ' ( ) ~`, which a URL carries raw). */
const FRAGMENT = /[A-Za-z0-9_\-+=.:/%!*'()~]{4,}/g

/**
 * What continues a link's query or fragment after a cut (a client's wrap): one blank or one
 * line break, then a run of a link's characters. The link's span takes it in, so a key cut
 * inside a query is read whole.
 */
const LINK_CONTINUED = /(?:[ \t]*\r?\n[ \t]*|[ \t])[A-Za-z0-9_\-+=.:/%&?#;~]{4,}/y

/** What may cut a pasted key: one blank, or one line break with its blanks. */
const CUT = /^(?:[ \t]*\r?\n[ \t]*|[ \t])$/

/**
 * The text read as bytes, once: its blanks dropped, each byte with the span it came from in
 * the text (a character's UTF-8 bytes share its span; a `%xx` decoded spans its three
 * characters and the blanks inside it).
 */
interface Normalized {
  readonly bytes: Uint8Array
  readonly from: Uint32Array
  readonly to: Uint32Array
  readonly length: number
}

/** @param code - a character's code. @returns whether it is a blank (what `\s` reads). */
function isBlank(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d) || code === 0x20 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff
}

/** @param code - a character's code. @returns its value as a hexadecimal digit, or -1. */
function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x41 && code <= 0x46) return code - 0x37
  if (code >= 0x61 && code <= 0x66) return code - 0x57
  return -1
}

/** @param code - a code point. @returns its UTF-8 bytes. */
function utf8(code: number): number[] {
  if (code < 0x80) return [code]
  if (code < 0x800) return [0xc0 | (code >> 6), 0x80 | (code & 0x3f)]
  if (code < 0x10000) return [0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f)]
  return [0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f)]
}

/**
 * One pass over the text, linear.
 * @param text - the message.
 * @param decode - whether a `%xx` (blanks allowed inside it, hexadecimal in either case) is read as its byte.
 * @returns its bytes without blanks, each with its span in the text.
 */
function normalize(text: string, decode: boolean): Normalized {
  // A code point gives four bytes at most.
  const bytes = new Uint8Array(text.length * 4)
  const from = new Uint32Array(text.length * 4)
  const to = new Uint32Array(text.length * 4)
  let length = 0
  const push = (byte: number, start: number, end: number): void => {
    bytes[length] = byte
    from[length] = start
    to[length] = end
    length += 1
  }
  let at = 0
  while (at < text.length) {
    const code = text.codePointAt(at) as number
    const width = code > 0xffff ? 2 : 1
    if (isBlank(code)) {
      at += width
      continue
    }
    if (decode && code === 0x25) {
      // `%`, then two hexadecimal digits, blanks allowed between: each blank read once.
      let next = at + 1
      while (next < text.length && isBlank(text.charCodeAt(next))) next += 1
      const high = next < text.length ? hexValue(text.charCodeAt(next)) : -1
      if (high >= 0) {
        next += 1
        while (next < text.length && isBlank(text.charCodeAt(next))) next += 1
        const low = next < text.length ? hexValue(text.charCodeAt(next)) : -1
        if (low >= 0) {
          push(high * 16 + low, at, next + 1)
          at = next + 1
          continue
        }
      }
    }
    for (const byte of utf8(code)) push(byte, at, at + width)
    at += width
  }
  return { bytes, from, to, length }
}

/**
 * Every place a key's bytes appear, by Knuth-Morris-Pratt: linear in the text and the key,
 * whatever they hold (no going back).
 * @param text - the text, normalized.
 * @param key - the key's bytes.
 * @param found - the spans found, in the text as written.
 */
function findKey(text: Normalized, key: Uint8Array, found: { start: number; end: number }[]): void {
  const fail = new Int32Array(key.length)
  for (let i = 1, k = 0; i < key.length; i += 1) {
    while (k > 0 && key[i] !== key[k]) k = fail[k - 1] as number
    if (key[i] === key[k]) k += 1
    fail[i] = k
  }
  for (let i = 0, k = 0; i < text.length; i += 1) {
    while (k > 0 && text.bytes[i] !== key[k]) k = fail[k - 1] as number
    if (text.bytes[i] === key[k]) k += 1
    if (k === key.length) {
      found.push({ start: text.from[i - key.length + 1] as number, end: text.to[i] as number })
      // Places that do not overlap: the next is sought after this one.
      k = 0
    }
  }
}

/**
 * The writer's keys masked, raw or %-encoded (a `%xx` for any UTF-8 byte of any character,
 * `%21 %27 %28 %29 %2A` included, which encodeURIComponent leaves raw; hexadecimal in either
 * case), even cut by blanks or line breaks, blanks inside a `%xx` included. The text is read
 * twice, linear each time: as written without its blanks (a key holding a `%` of its own), and
 * decoded. Keys of fewer than 8 characters are not sought: the vault never keeps one (keyShape).
 * @param text - the message.
 * @param known - the writer's keys (as many as their connections).
 * @returns the text with each place masked once, and how many were.
 */
function maskKnown(text: string, known: readonly string[]): { readonly text: string; readonly masked: number } {
  const keys = [...new Set(known.map(key => key.replace(/\s+/g, '')))].filter(key => key.length >= 8)
  // One key per file held, MAX_KNOWN_KEYS at most (keysOf): the cost stays O(text × MAX_KNOWN_KEYS).
  if (keys.length > MAX_KNOWN_KEYS) throw new Error(`mndt: ${keys.length} known keys given to the masking, ${MAX_KNOWN_KEYS} at most`)
  if (keys.length === 0) return { text, masked: 0 }
  const found: { start: number; end: number }[] = []
  const encoder = new TextEncoder()
  for (const decode of [false, true]) {
    const normalized = normalize(text, decode)
    for (const key of keys) findKey(normalized, encoder.encode(key), found)
  }
  if (found.length === 0) return { text, masked: 0 }
  // Places that overlap (a key inside another, the same key found raw and decoded) are one.
  found.sort((x, y) => x.start - y.start || y.end - x.end)
  let out = ''
  let at = 0
  let masked = 0
  for (const span of found) {
    if (span.end <= at) continue
    if (span.start < at) {
      at = span.end
      continue
    }
    out += text.slice(at, span.start) + MASKED
    masked += 1
    at = span.end
  }
  return { text: out + text.slice(at), masked }
}

/** A fragment of a key's alphabet, with what the join weighs of it. */
interface Fragment {
  readonly start: number
  readonly end: number
  readonly length: number
  /** Its letters and digits, without `/+=-_.:%`. */
  readonly letters: number
  readonly lower: boolean
  readonly upper: boolean
  /** It carries a digit: a key may continue after it (prose's words carry none, so they never run on). */
  readonly digit: boolean
  readonly continues: boolean
  readonly key: boolean
  /** A cut (one blank, or one line break with its blanks) between it and the fragment before. */
  readonly cutBefore: boolean
}

/**
 * Mask key-shaped tokens in a text without links.
 * @returns the text, and how many were masked.
 */
function maskShapes(text: string): { readonly text: string; readonly masked: number } {
  // A key reads 32 characters at least: a shorter text holds none.
  if (text.length < 32) return { text, masked: 0 }
  // Each fragment read once: what the join needs of it, kept, so a run is weighed without rereading.
  const fragments: Fragment[] = []
  let previousEnd = -1
  for (const match of text.matchAll(FRAGMENT)) {
    const fragment = match[0]
    const start = match.index
    const gap = previousEnd < 0 ? '' : text.slice(previousEnd, Math.min(start, previousEnd + MAX_CUT + 1))
    // One pass over its characters: letters and digits, the cases, a case change (`…zA…`).
    let letters = 0
    let lower = false
    let upper = false
    let digit = false
    let change = false
    let wasLower = false
    for (let at = 0; at < fragment.length; at += 1) {
      const code = fragment.charCodeAt(at)
      const isLower = code >= 0x61 && code <= 0x7a
      const isUpper = code >= 0x41 && code <= 0x5a
      const isDigit = code >= 0x30 && code <= 0x39
      if (isLower || isUpper || isDigit) letters += 1
      lower ||= isLower
      upper ||= isUpper
      digit ||= isDigit
      change ||= wasLower && isUpper
      wasLower = isLower
    }
    fragments.push({
      start, end: start + fragment.length, length: fragment.length, letters, lower, upper, digit,
      continues: digit || change, key: fragment.length >= 32 && letters >= 24 && lower && upper && digit,
      cutBefore: previousEnd >= 0 && start - previousEnd <= MAX_CUT && CUT.test(gap),
    })
    previousEnd = start + fragment.length
  }
  const spans: { start: number; end: number }[] = []
  let i = 0
  while (i < fragments.length) {
    const first = fragments[i] as Fragment
    // A key whole, on its own.
    if (first.key) {
      spans.push({ start: first.start, end: first.end })
      i += 1
      continue
    }
    // A key cut by single blanks or line breaks: the fragments joined, the whole read as a key
    // (the longest run, of MAX_JOINED fragments at most). Every fragment but the last carries a
    // digit; the tail may be letters alone.
    let best = -1
    const run = { length: first.length, letters: first.letters, lower: first.lower, upper: first.upper, digit: first.digit }
    for (let j = i; j - i < MAX_JOINED && run.length <= MAX_JOINED_LENGTH; j += 1) {
      const here = fragments[j] as Fragment
      const next = fragments[j + 1]
      if (next === undefined || !next.cutBefore || !here.digit || !next.continues) break
      run.length += next.length
      run.letters += next.letters
      run.lower ||= next.lower
      run.upper ||= next.upper
      run.digit ||= next.digit
      if (run.length >= 32 && run.letters >= 24 && run.lower && run.upper && run.digit) best = j + 1
    }
    if (best > i) {
      spans.push({ start: first.start, end: (fragments[best] as Fragment).end })
      i = best + 1
    } else {
      i += 1
    }
  }
  let out = ''
  let at = 0
  for (const span of spans) {
    out += text.slice(at, span.start) + MASKED
    at = span.end
  }
  return { text: out + text.slice(at), masked: spans.length }
}

/**
 * @param link - a link as written.
 * @returns it with its scheme, host and path whole, and every key-shaped value of its
 * query or fragment masked, in a parameter's name as in its value.
 */
function maskLink(link: string): { readonly text: string; readonly masked: number } {
  const cut = link.search(/[?#]/)
  if (cut < 0) return { text: link, masked: 0 }
  let masked = 0
  // Parameters split on `?#&;` alone; in each, the name before its first `=` and the value
  // after it are each read whole (a key may hold a `=` inside, or stand as a name: `?<key>=1`).
  const rest = link.slice(cut).split(/([?#&;])/).map((piece) => {
    if (/^[?#&;]$/.test(piece)) return piece
    const equals = piece.indexOf('=')
    const name = maskShapes(equals < 0 ? piece : piece.slice(0, equals))
    const value = equals < 0 ? { text: '', masked: 0 } : maskShapes(piece.slice(equals + 1))
    masked += name.masked + value.masked
    return equals < 0 ? name.text : `${name.text}=${value.text}`
  })
  return { text: link.slice(0, cut) + rest.join(''), masked }
}

/**
 * @param text - a message as written.
 * @param known - the writer's keys, read from the vault.
 * @returns the text with every key masked, and how many were.
 */
export function maskPastedKeys(text: string, known: readonly string[] = []): { readonly text: string; readonly masked: number } {
  if (text.length > MAX_MASKED_LENGTH) throw new MessageTooLong()
  const own = maskKnown(text, known)
  const out = own.text
  let masked = own.masked
  // Key shapes, between the links and in their query and fragment (`?api_key=…`, `#token=…`).
  let result = ''
  let at = 0
  for (const link of out.matchAll(LINK)) {
    // A link already taken in by the one before it (its continuation after a cut).
    if (link.index < at) continue
    let end = link.index + link[0].length
    // A query or fragment cut by a blank or a line break continues past it: the span takes the rest in.
    if (/[?#]/.test(link[0])) {
      // Sticky, read where the span ends: never a copy of the rest of the text.
      LINK_CONTINUED.lastIndex = end
      for (let more = LINK_CONTINUED.exec(out); more !== null; more = LINK_CONTINUED.exec(out)) end = LINK_CONTINUED.lastIndex
    }
    const part = maskShapes(out.slice(at, link.index))
    const inLink = maskLink(out.slice(link.index, end))
    result += part.text + inLink.text
    masked += part.masked + inLink.masked
    at = end
  }
  const tail = maskShapes(out.slice(at))
  return { text: result + tail.text, masked: masked + tail.masked }
}
