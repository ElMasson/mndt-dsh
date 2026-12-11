/**
 * A key pasted in a thread is masked before the model reads it and before it is kept
 * (decision of 04/12). The screen adds no detection: this is the only one.
 *
 * Not an intelligence of the message (rule n°2): a technical recognition of secrets,
 * as the logs' `token=` redaction. Two parts:
 * - the writer's own keys, as the vault holds them, wherever they appear;
 * - a token shaped like an API key: at least 32 characters of a key's alphabet, with
 *   lower case, upper case and digits mixed. Shapes a conversation carries (a commit,
 *   a UUID, a hash: one case only; an address, a link: « @ », « / ») never match.
 */

/** What replaces a masked key. */
export const MASKED = '[clé masquée]'

/** A run of a key's alphabet, long enough to be one. */
const CANDIDATE = /[A-Za-z0-9_\-+=.:]{32,}/g

/** @param token - a run of the key's alphabet. @returns whether it reads as a key (mixed case and digits). */
function looksLikeKey(token: string): boolean {
  const letters = token.replace(/[^A-Za-z0-9]/g, '')
  return letters.length >= 24 && /[a-z]/.test(letters) && /[A-Z]/.test(letters) && /[0-9]/.test(letters)
}

/**
 * @param text - a message as written.
 * @param known - the writer's keys, read from the vault (none when it is closed).
 * @returns the text with every key masked, and how many were.
 */
export function maskPastedKeys(text: string, known: readonly string[] = []): { readonly text: string; readonly masked: number } {
  let masked = 0
  let out = text
  // The longest first: a key that contains another is masked whole.
  for (const key of [...new Set(known)].filter(candidate => candidate.length >= 8).sort((a, b) => b.length - a.length)) {
    const parts = out.split(key)
    if (parts.length > 1) {
      masked += parts.length - 1
      out = parts.join(MASKED)
    }
  }
  out = out.replace(CANDIDATE, (token) => {
    if (!looksLikeKey(token)) return token
    masked += 1
    return MASKED
  })
  return { text: out, masked }
}
