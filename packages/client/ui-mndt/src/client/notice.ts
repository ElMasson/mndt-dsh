/**
 * What the host says of an agent's answer, as a code (`notice`, #178) the screen puts in words: the
 * answer stays valid, it was only not verified. And the model that played a turn or a step (`model`,
 * « provider/model »), read as a technical format. Both are read defensively: an unknown code, or a
 * text that is not a model's name, is never shown as served.
 */
import type { ChatMessage } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'

type NoticeKey = 'noticeSameModel' | 'noticeNoVerifier' | 'noticeCeiling' | 'noticeNoPrice' | 'noticeUnreadable' | 'noticeRoute' | 'noticeRemarks'
const NOTICES: ReadonlyMap<string, NoticeKey> = new Map<string, NoticeKey>([
  ['unverified-same-model', 'noticeSameModel'],
  ['unverified-no-verifier', 'noticeNoVerifier'],
  ['unverified-ceiling', 'noticeCeiling'],
  ['unverified-no-price', 'noticeNoPrice'],
  ['unverified-unreadable', 'noticeUnreadable'],
  ['unverified-route-unreachable', 'noticeRoute'],
  ['remarks-not-corrected', 'noticeRemarks'],
])

/**
 * @param m - a message. @param t - the copy.
 * @returns its notice in words, on an agent's answer only; an unknown « unverified-… » reads the
 * generic sentence, any other unknown code nothing.
 */
export function noticeWords(m: ChatMessage, t: ChatTranslate): string | undefined {
  if (m.author.kind !== 'agent' || m.deletedAt !== undefined || typeof m.notice !== 'string') return undefined
  const key = NOTICES.get(m.notice)
  if (key !== undefined) return t(key)
  return m.notice.startsWith('unverified-') ? t('noticeUnverified') : undefined
}

/** What an answer's notice already says: that it was not verified, or that remarks were left. */
export type Noticed = ReadonlyMap<string, 'unverified' | 'remarks'>

/**
 * @param m - a message that started turns. @param thread - its thread. @param t - the copy.
 * @returns by agent, what the notice of its answer to this message says: its turn's line does not say
 * that same thing a second time (and still says any other).
 */
export function noticedBy(m: ChatMessage, thread: readonly ChatMessage[], t: ChatTranslate): Noticed {
  return new Map(thread.flatMap(other => (other.replyTo === m.id && other.author.kind === 'agent' && noticeWords(other, t) !== undefined
    ? [[other.author.agentId, other.notice === 'remarks-not-corrected' ? 'remarks' : 'unverified'] as const] : [])))
}

/** @param raw - a model as served. @returns its provider and model, when it reads as one. */
export function playedModel(raw: unknown): { readonly provider: string; readonly model: string } | undefined {
  if (typeof raw !== 'string' || raw.length > 160) return undefined
  const found = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._:/-]+)$/u.exec(raw)
  return found?.[1] === undefined || found[2] === undefined ? undefined : { provider: found[1], model: found[2] }
}

const ROUTE = /^[a-z][a-z0-9-]{0,31}$/u

/**
 * @param raw - `fallbackFrom` as served (#182): a route's name, or on a turn several.
 * @returns the names that read as a route's (the core's format), each once, eight at most.
 */
export function routesLeft(raw: unknown): readonly string[] {
  const rows: readonly unknown[] = Array.isArray(raw) ? raw : [raw]
  return [...new Set(rows.filter((r): r is string => typeof r === 'string' && ROUTE.test(r)))].slice(0, 8)
}

/** @param raw - `fallbackFrom` as served. @param t - the copy. @returns the sentence that says it, or undefined. */
export function fallbackWords(raw: unknown, t: ChatTranslate): string | undefined {
  const routes = routesLeft(raw)
  if (routes.length === 0) return undefined
  return t(routes.length === 1 ? 'routeFallback' : 'routesFallback', { routes: routes.join(', ') })
}

const MEMORY_SCOPES = ['person', 'group', 'company', 'agent'] as const
type MemoryScopeKey = 'memoryReadScope_person' | 'memoryReadScope_group' | 'memoryReadScope_company' | 'memoryReadScope_agent'

/** @param n - anything. @returns it when it is a count. */
function countOf(n: unknown): number | undefined {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10_000 ? n : undefined
}

/**
 * What a run did with the memory (#191), said in fixed sentences: a turn, or a scheduled run.
 * @param run - `memoryRead` ({ count, byScope }) and `memoryUnavailable` as served.
 * @param t - the copy.
 * @returns the sentence and whether it warns; undefined when there is nothing to say (no base, or no
 * note fitted). The memory unread is never said as « nothing read »; both served, the outage wins.
 */
export function memoryWords(
  run: { readonly memoryRead?: unknown; readonly memoryUnavailable?: unknown },
  t: ChatTranslate,
): { readonly text: string; readonly warns: boolean } | undefined {
  if (run.memoryUnavailable === true) return { text: t('memoryWasUnavailable'), warns: true }
  const read = typeof run.memoryRead === 'object' && run.memoryRead !== null ? run.memoryRead as Record<string, unknown> : undefined
  const count = countOf(read?.count)
  if (count === undefined || count === 0) return undefined
  const byScope = typeof read?.byScope === 'object' && read.byScope !== null ? read.byScope as Record<string, unknown> : {}
  const parts = MEMORY_SCOPES.flatMap((scope) => {
    const n = Object.hasOwn(byScope, scope) ? countOf(byScope[scope]) : undefined
    return n === undefined || n === 0 ? [] : [`${n} ${t(`memoryReadScope_${scope}` satisfies MemoryScopeKey)}`]
  })
  // The breakdown is said only when it adds up: otherwise the count alone.
  const whole = parts.length > 0 && MEMORY_SCOPES.reduce((sum, s) => sum + (countOf(byScope[s]) ?? 0), 0) === count
  const head = t(count === 1 ? 'memoryReadOne' : 'memoryReadMany', { n: count })
  return { text: whole ? t('memoryReadSplit', { head, parts: parts.join(', ') }) : t('memoryReadAlone', { head }), warns: false }
}
