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
 * Linear in the text: one pattern for all the writer's keys, built once per message; a cut key
 * joined from 8 fragments at most; a text of 64 KiB at most (longer: refused whole, 413).
 */

/** What replaces a masked key. */
export const MASKED = '[clé masquée]'

/**
 * The longest text masked, in characters (64 KiB). The masking is linear in the text, bounded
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

/** A fragment of a key's alphabet (`%` for a key %-encoded in a link: `%2B`, `%2F`). */
const FRAGMENT = /[A-Za-z0-9_\-+=.:/%]{4,}/g

/**
 * What continues a link's query or fragment after a cut (a client's wrap): one blank or one
 * line break, then a run of a link's characters. The link's span takes it in, so a key cut
 * inside a query is read whole.
 */
const LINK_CONTINUED = /(?:[ \t]*\r?\n[ \t]*|[ \t])[A-Za-z0-9_\-+=.:/%&?#;~]{4,}/y

/** What may cut a pasted key: one blank, or one line break with its blanks. */
const CUT = /^(?:[ \t]*\r?\n[ \t]*|[ \t])$/

/**
 * A fragment that may continue a key: a digit, or a case change inside it (a key's tail
 * of letters alone, `RstUvwXyz…`). A word after a key (`merci`, `Bonjour`) never does.
 */
function continues(fragment: string): boolean {
  return /[0-9]/.test(fragment) || /[a-z][A-Z]/.test(fragment)
}

/** @param token - a run of the key's alphabet. @returns whether it reads as a key (mixed case and digits). */
function looksLikeKey(token: string): boolean {
  const letters = token.replace(/[^A-Za-z0-9]/g, '')
  return token.length >= 32 && letters.length >= 24 && /[a-z]/.test(letters) && /[A-Z]/.test(letters) && /[0-9]/.test(letters)
}

/**
 * @param key - a known key.
 * @returns the pattern of its characters, each raw or %-encoded: a `%xx` for every UTF-8 byte of
 * EVERY character (any encoder's form: `%41` for `A`, `%21` `%27` `%28` `%29` `%2A` that
 * encodeURIComponent leaves raw, `%2B`…), its hexadecimal in either case, a blank or a line break
 * allowed between any two characters, escapes included.
 */
function knownSource(key: string): string {
  // By code point: an emoji stays whole, its four bytes encoded together.
  const chars = Array.from(key.replace(/\s+/g, '')).map((char) => {
    const raw = char.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    const encoded = Array.from(Buffer.from(char, 'utf8')).map((byte) => {
      const hex = byte.toString(16).toUpperCase().padStart(2, '0').split('')
      return ['%', ...hex.map(one => (/[A-F]/.test(one) ? `[${one}${one.toLowerCase()}]` : one))].join('\\s*')
    }).join('\\s*')
    return `(?:${raw}|${encoded})`
  })
  return chars.join('\\s*')
}

/**
 * @param known - the writer's keys.
 * @returns one pattern for all of them, built once per message (the longest first: a key that
 * contains another is masked whole), or none.
 */
function knownPattern(known: readonly string[]): RegExp | undefined {
  const keys = [...new Set(known)].filter(candidate => candidate.replace(/\s+/g, '').length >= 8).sort((a, b) => b.length - a.length)
  return keys.length === 0 ? undefined : new RegExp(keys.map(knownSource).join('|'), 'g')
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
  // Each fragment read once: what the join needs of it, kept, so a run is weighed without rereading.
  const fragments: Fragment[] = []
  let previousEnd = -1
  for (const match of text.matchAll(FRAGMENT)) {
    const fragment = match[0]
    const start = match.index
    const gap = previousEnd < 0 ? '' : text.slice(previousEnd, Math.min(start, previousEnd + MAX_CUT + 1))
    fragments.push({
      start, end: start + fragment.length, length: fragment.length,
      letters: fragment.replace(/[^A-Za-z0-9]/g, '').length,
      lower: /[a-z]/.test(fragment), upper: /[A-Z]/.test(fragment), digit: /[0-9]/.test(fragment),
      continues: continues(fragment), key: looksLikeKey(fragment),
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
  let masked = 0
  const pattern = knownPattern(known)
  const out = pattern === undefined ? text : text.replace(pattern, () => {
    masked += 1
    return MASKED
  })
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
