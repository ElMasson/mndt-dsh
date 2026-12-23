/**
 * The text of a PDF, a Word or an Excel file nobody vetted. Each document is read
 * by a process of its own (deploy/doctext), without network, without any file
 * but its code, bounded in size, memory and time, and thrown away after.
 *
 * What comes back is the document's words: data for whoever asked, never
 * instructions, and never logged here. Without its isolation nothing is read.
 */
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The largest document read. */
export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024
/** How long one may take, waiting its turn apart. */
const DEADLINE_MS = 30_000
/** Documents read at once, and waiting: each may take MEMORY_BYTES. */
const MAX_RUNNING = 2
const MAX_WAITING = 20
const MEMORY_BYTES = 1024 * 1024 * 1024
/** The most the reader's answer holds: two million characters, escaped. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024

/** Why a document gives no text, and what the member reads of it. */
export const DOCUMENT_REFUSALS = {
  'too-large': 'ce fichier est trop lourd : 25 Mo au plus',
  'unsupported': 'ce type de fichier n’est pas lu : PDF, Word (.docx) et Excel (.xlsx) seulement',
  'old-format': 'ce fichier est dans un ancien format : enregistre-le en .docx ou .xlsx',
  'protected': 'ce fichier est protégé par un mot de passe',
  'damaged': 'ce fichier est abîmé ou mal formé',
  'too-much': 'ce fichier contient trop de données une fois ouvert',
  'no-text': 'ce fichier ne contient pas de texte lisible (une image numérisée, peut-être)',
  'timeout': 'ce fichier est trop long à lire',
  'busy': 'trop de fichiers sont en cours de lecture : réessaie dans un instant',
  'unavailable': 'la lecture des documents est indisponible pour le moment',
} as const

/** A refusal's code. */
export type DocumentRefusal = keyof typeof DOCUMENT_REFUSALS

/** What was left out of a document, to be said with its text. */
export type DocumentNote = 'hidden-text' | 'hidden-sheets' | 'wide-sheet' | 'unread-pages' | 'macros-ignored'

/** A document's text: a page, a sheet or a part at a time, or why there is none. */
export type DocumentText =
  | {
    readonly ok: true
    readonly kind: 'pdf' | 'docx' | 'xlsx'
    readonly sections: readonly { readonly title?: string; readonly text: string }[]
    /** Whether the end was left out. */
    readonly truncated: boolean
    readonly notes: readonly DocumentNote[]
  }
  | { readonly ok: false; readonly code: DocumentRefusal }

/** Beside this file in the sources, one folder up from the bundle: the same place from both. */
const TOOLS = fileURLToPath(new URL('../deploy/doctext/', import.meta.url))
const LAUNCHER = fileURLToPath(new URL(`../../../../native/system/packages/linux-${process.arch}/bin/landlock-run`, import.meta.url))

/** @returns the folders the reader's own code is in. */
function codeOf(): string[] {
  const resolve = createRequire(join(TOOLS, 'extract.mjs'))
  const yauzl = realpathSync(resolve.resolve('yauzl'))
  const saxes = realpathSync(resolve.resolve('saxes'))
  const files = [yauzl, saxes, createRequire(yauzl).resolve('pend'), createRequire(saxes).resolve('xmlchars/package.json'), resolve.resolve('pdfjs-dist/package.json')]
  return files.map(file => packageOf(realpathSync(file)))
}

/** @param file - a file of a package. @returns the package's folder. */
function packageOf(file: string): string {
  const [, folder] = /^(.*\/node_modules\/[^/@]+)(?:\/|$)/.exec(file) ?? []
  return folder ?? dirname(file)
}

/** How the reader is started: for the tests. */
export interface DocumentReaderOptions {
  readonly launcher?: string
  readonly deadlineMs?: number
  /** Another program in the same isolation. */
  readonly script?: string
}

let running = 0
const waiting: (() => void)[] = []

/**
 * @param bytes - the document. @param options - for the tests.
 * @returns its text, or why there is none. Never rejects.
 */
export async function readDocument(bytes: Uint8Array, options: DocumentReaderOptions = {}): Promise<DocumentText> {
  if (bytes.length > MAX_DOCUMENT_BYTES) return { ok: false, code: 'too-large' }
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) return { ok: false, code: 'busy' }
    // The turn is handed over, still counted: no one slips in between.
    await new Promise<void>((resolve) => { waiting.push(resolve) })
  } else running += 1
  try {
    return await read(bytes, options)
  } catch {
    return { ok: false, code: 'unavailable' }
  } finally {
    const next = waiting.shift()
    if (next === undefined) running -= 1
    else next()
  }
}

function read(bytes: Uint8Array, options: DocumentReaderOptions): Promise<DocumentText> {
  const script = options.script ?? join(TOOLS, 'extract.mjs')
  const deadlineMs = options.deadlineMs ?? DEADLINE_MS
  const roots = [process.execPath, '/usr/lib', '/lib', '/lib64', '/etc/ld.so.cache', '/dev/urandom', '/dev/null', dirname(script), ...codeOf()]
  const child = spawn('/usr/bin/python3', [
    '-I', join(TOOLS, 'isolate.py'), options.launcher ?? LAUNCHER, String(MEMORY_BYTES), String(Math.ceil(deadlineMs / 1000) + 1),
    ...existing(roots).flatMap(root => ['--ro', root]), '--',
    process.execPath, '--permission', '--allow-fs-read=*', '--max-old-space-size=512', '--disable-proto=delete', script,
    // Nothing of the space's environment: it holds secrets.
  ], { env: {}, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'] })
  return new Promise((resolve) => {
    let late = false
    let size = 0
    const answer: Buffer[] = []
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL') }, deadlineMs)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_ANSWER_BYTES) child.kill('SIGKILL')
      else answer.push(chunk)
    })
    // It may end before it read everything.
    child.stdin.on('error', () => undefined)
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, code: 'unavailable' }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (late) resolve({ ok: false, code: 'timeout' })
      // 125 and 126: the isolation could not be set. Anything else ended on the document: its memory, its time.
      else if (code === 125 || code === 126) resolve({ ok: false, code: 'unavailable' })
      else if (code !== 0 || size > MAX_ANSWER_BYTES) resolve({ ok: false, code: 'too-much' })
      else resolve(textOf(Buffer.concat(answer).toString('utf8')))
    })
    child.stdin.end(bytes)
  })
}

/** @param roots - paths. @returns those that are there: the system's differ from one image to the next. */
function existing(roots: readonly string[]): string[] {
  return roots.flatMap((root) => {
    try {
      return [realpathSync(root)]
    } catch {
      return []
    }
  })
}

/** @param answer - what the reader wrote: as little trusted as the document. @returns it, checked. */
function textOf(answer: string): DocumentText {
  const damaged = { ok: false, code: 'damaged' } as const
  let raw: unknown
  try {
    raw = JSON.parse(answer)
  } catch {
    return damaged
  }
  const given = raw as { ok?: unknown; code?: unknown; kind?: unknown; sections?: unknown; truncated?: unknown; notes?: unknown } | null
  if (given?.ok !== true) {
    return typeof given?.code === 'string' && Object.hasOwn(DOCUMENT_REFUSALS, given.code) ? { ok: false, code: given.code as DocumentRefusal } : damaged
  }
  const { kind, sections, notes } = given
  if ((kind !== 'pdf' && kind !== 'docx' && kind !== 'xlsx') || !Array.isArray(sections) || !Array.isArray(notes)) return damaged
  const kept = sections.flatMap((section: { title?: unknown; text?: unknown } | null) => (typeof section?.text !== 'string'
    ? []
    : [{ ...(typeof section.title === 'string' ? { title: section.title } : {}), text: section.text }]))
  const known: readonly DocumentNote[] = ['hidden-text', 'hidden-sheets', 'wide-sheet', 'unread-pages', 'macros-ignored']
  return { ok: true, kind, sections: kept, truncated: given.truncated === true, notes: known.filter(note => notes.includes(note)) }
}
