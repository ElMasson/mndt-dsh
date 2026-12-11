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
 * the vault: one in a link's path or userinfo, and a cut key whose tail is lower case
 * alone. The vault's own keys are masked everywhere, links included.
 */

/** What replaces a masked key. */
export const MASKED = '[clé masquée]'

/** A link: its scheme, host and path are left whole (a document's identifier is not a key); its query and fragment are not. */
const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi

/** A fragment of a key's alphabet (`%` for a key %-encoded in a link: `%2B`, `%2F`). */
const FRAGMENT = /[A-Za-z0-9_\-+=.:/%]{4,}/g

/**
 * What continues a link's query or fragment after a cut (a client's wrap): one blank or one
 * line break, then a run of a link's characters. The link's span takes it in, so a key cut
 * inside a query is read whole.
 */
const LINK_CONTINUED = /^(?:[ \t]*\r?\n[ \t]*|[ \t])[A-Za-z0-9_\-+=.:/%&?#;~]{4,}/

/** What may cut a pasted key: one blank, or one line break with its blanks. */
const CUT = /^(?:[ \t]*\r?\n[ \t]*|[ \t])$/

/**
 * A fragment a key may continue after: one that carries a digit. Prose's words carry
 * none, so they never run on.
 */
function carries(fragment: string): boolean {
  return /[0-9]/.test(fragment)
}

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
 * @returns a pattern that finds it raw or %-encoded (encodeURIComponent's form, `%2b` as
 * `%2B`, mixed forms included), even cut by blanks or line breaks.
 */
function knownPattern(key: string): RegExp {
  const chars = key.replace(/\s+/g, '').split('').map((char) => {
    const raw = char.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    let encoded: string
    try {
      encoded = encodeURIComponent(char)
    } catch {
      // Half of a surrogate pair (an emoji split by split('')): it has no encoded form alone; the raw one is sought.
      return raw
    }
    if (encoded === char) return raw
    // Each %xx, its hexadecimal letters in either case, a blank or a line break allowed between its characters.
    const hex = encoded.split('').map(one => (/[A-F]/.test(one) ? `[${one}${one.toLowerCase()}]` : one)).join('\\s*')
    return `(?:${raw}|${hex})`
  })
  return new RegExp(chars.join('\\s*'), 'g')
}

/**
 * Mask key-shaped tokens in a text without links.
 * @returns the text, and how many were masked.
 */
function maskShapes(text: string): { readonly text: string; readonly masked: number } {
  const fragments: { start: number; end: number; text: string }[] = []
  for (const match of text.matchAll(FRAGMENT)) fragments.push({ start: match.index, end: match.index + match[0].length, text: match[0] })
  const spans: { start: number; end: number }[] = []
  let i = 0
  while (i < fragments.length) {
    const first = fragments[i] as { start: number; end: number; text: string }
    // A key whole, on its own.
    if (looksLikeKey(first.text)) {
      spans.push({ start: first.start, end: first.end })
      i += 1
      continue
    }
    // A key cut by single blanks or line breaks: the fragments joined, the whole read as a key
    // (the longest run). Every fragment but the last carries a digit; the tail may be letters alone.
    let best = -1
    let joined = first.text
    let j = i
    for (;;) {
      const here = fragments[j] as { end: number; text: string }
      const next = fragments[j + 1]
      if (next === undefined || !carries(here.text) || !continues(next.text) || !CUT.test(text.slice(here.end, next.start))) break
      j += 1
      joined += next.text
      if (looksLikeKey(joined)) best = j
    }
    if (best > i) {
      spans.push({ start: first.start, end: (fragments[best] as { end: number }).end })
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
  let masked = 0
  let out = text
  // The longest first: a key that contains another is masked whole.
  for (const key of [...new Set(known)].filter(candidate => candidate.replace(/\s+/g, '').length >= 8).sort((a, b) => b.length - a.length)) {
    out = out.replace(knownPattern(key), () => {
      masked += 1
      return MASKED
    })
  }
  // Key shapes, between the links and in their query and fragment (`?api_key=…`, `#token=…`).
  let result = ''
  let at = 0
  for (const link of out.matchAll(LINK)) {
    // A link already taken in by the one before it (its continuation after a cut).
    if (link.index < at) continue
    let end = link.index + link[0].length
    // A query or fragment cut by a blank or a line break continues past it: the span takes the rest in.
    if (/[?#]/.test(link[0])) {
      for (let more = LINK_CONTINUED.exec(out.slice(end)); more !== null; more = LINK_CONTINUED.exec(out.slice(end))) end += more[0].length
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
