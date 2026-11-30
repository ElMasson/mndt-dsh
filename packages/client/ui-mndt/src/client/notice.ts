/**
 * What the host says of an agent's answer, as a code (`notice`, #178) the screen puts in words: the
 * answer stays valid, it was only not verified. And the model that played a turn or a step (`model`,
 * « provider/model »), read as a technical format. Both are read defensively: an unknown code, or a
 * text that is not a model's name, is never shown as served.
 */
import type { ChatMessage } from './chat.ts'
import type { ChatTranslate } from './chatLocales.ts'

type NoticeKey = 'noticeSameModel' | 'noticeNoVerifier' | 'noticeCeiling' | 'noticeNoPrice' | 'noticeUnreadable' | 'noticeRemarks'
const NOTICES: ReadonlyMap<string, NoticeKey> = new Map<string, NoticeKey>([
  ['unverified-same-model', 'noticeSameModel'],
  ['unverified-no-verifier', 'noticeNoVerifier'],
  ['unverified-ceiling', 'noticeCeiling'],
  ['unverified-no-price', 'noticeNoPrice'],
  ['unverified-unreadable', 'noticeUnreadable'],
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
