/**
 * A key pasted in a thread is masked before the model reads it and before it is kept
 * (decision of 04/12). The screen adds no detection: this is the only one.
 *
 * Not an intelligence of the message (rule n°2): a technical recognition of secrets,
 * as the logs' `token=` redaction. Two parts:
 * - the writer's own keys, as the vault holds them, wherever they appear, even cut by
 *   blanks or line breaks (a paste wrapped by a client);
 * - outside links, a token shaped like an API key: at least 32 characters of a key's
 *   alphabet (base64's « / » and « + » included), with lower case, upper case and
 *   digits mixed, possibly cut by single blanks or line breaks into fragments that each
 *   carry a digit. Shapes a conversation carries (a commit, a UUID, a hash: one case
 *   only; prose: no digit in its words; a link, its identifiers included) never match.
 *
 * Not masked (said in the conception): the memory's notes and the cards' titles,
 * which an agent writes, never a person's paste.
 */

/** What replaces a masked key. */
export const MASKED = '[clé masquée]'

/** A link: left whole (a document's identifier is not a key). */
const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi

/** A fragment of a key's alphabet, then single blanks or line breaks between fragments. */
const FRAGMENT = /[A-Za-z0-9_\-+=.:/]{4,}/g

/** What may cut a pasted key: one blank, or one line break with its blanks. */
const CUT = /^(?:[ \t]*\r?\n[ \t]*|[ \t])$/

/** @param token - a run of the key's alphabet. @returns whether it reads as a key (mixed case and digits). */
function looksLikeKey(token: string): boolean {
  const letters = token.replace(/[^A-Za-z0-9]/g, '')
  return token.length >= 32 && letters.length >= 24 && /[a-z]/.test(letters) && /[A-Z]/.test(letters) && /[0-9]/.test(letters)
}

/** @param key - a known key. @returns a pattern that finds it even cut by blanks or line breaks. */
function knownPattern(key: string): RegExp {
  const chars = key.replace(/\s+/g, '').split('').map(char => char.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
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
    // A key cut by single blanks or line breaks: fragments that each carry a digit, joined (the longest run).
    let best = -1
    if (/[0-9]/.test(first.text)) {
      let joined = first.text
      let j = i
      for (;;) {
        const here = fragments[j] as { end: number }
        const next = fragments[j + 1]
        if (next === undefined || !/[0-9]/.test(next.text) || !CUT.test(text.slice(here.end, next.start))) break
        j += 1
        joined += next.text
        if (looksLikeKey(joined)) best = j
      }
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
  // Key shapes, between the links (a link stays whole).
  let result = ''
  let at = 0
  for (const link of out.matchAll(LINK)) {
    const part = maskShapes(out.slice(at, link.index))
    result += part.text + link[0]
    masked += part.masked
    at = link.index + link[0].length
  }
  const tail = maskShapes(out.slice(at))
  return { text: result + tail.text, masked: masked + tail.masked }
}
