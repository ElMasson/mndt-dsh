/**
 * The one rule for a failure that is served (an HTTP answer, a machine tool's
 * answer, a mission, a role table's reason): the host's words, never words it
 * did not write. A Refusal (core/refusal.ts) is the host's own sentence, meant
 * for whoever asked, and is served as such. Anything else (a network call, a
 * provider, the file system, a parser) may carry an internal detail (a path, an
 * address, a provider's identifier, a file's content): what is served is the
 * fixed sentence of the caller, and the error itself goes to the operator's log.
 *
 * Every served failure goes through publicFailure: a guard test
 * (publicFailure.spec.ts) refuses `messageOf(error)`, `error.message` or a raw
 * error in an answer anywhere else.
 */
import { Refusal, TURN_FAILURE_SENTENCE, turnFailureKind } from './core/index.ts'
import type { TurnFailureKind } from './core/index.ts'
import { StateFileError } from './core/index.ts'
import { errorShape } from './operator-log.ts'

/**
 * @param error - what failed.
 * @param fallback - the fixed sentence served when it is not the host's refusal.
 * @param log - the operator's log (warnOperator, or the API's warn).
 * @param where - what was being done, the log line's head (« internal error on POST /channels »).
 * @returns what may be served of it.
 */
export function publicFailure(error: unknown, fallback: string, log: (line: string) => void, where = 'internal error'): string {
  if (error instanceof Refusal) return error.message
  log(`mndt: ${where}: ${rawDetail(error)}`)
  return fallback
}

/** @param error - anything thrown. @returns whether it is the host's own refusal (served as such). */
export function isRefusal(error: unknown): error is Refusal {
  return error instanceof Refusal
}

/**
 * @param error - an error the host did not write.
 * @returns what the operator's log says of it: a SyntaxError by its name and
 * position only (Node's message quotes the text it read), a state file error
 * with its path, any other by its name and message.
 */
export function rawDetail(error: unknown): string {
  if (error instanceof SyntaxError) return errorShape(error)
  if (error instanceof StateFileError) return `${error.name}: ${error.message} (${error.path})`
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/**
 * A turn's or a step's failure as it may be served: a Refusal's own sentence
 * (the cost bound, a ceiling), or the host's sentence for its kind; the
 * engine's or the provider's words go to the operator's log.
 * @param error - what failed.
 * @param log - the operator's log.
 * @param where - what was being done, the log line's head.
 * @returns the sentence to serve and the failure's kind.
 */
export function turnFailure(
  error: unknown,
  log: (line: string) => void,
  where: string,
): { readonly reason: string; readonly kind: TurnFailureKind } {
  // Read from the error's own text (the host's wording, the engine's end), never served.
  // A route that does not answer is known by its class (turns.ts RouteUnreachable), never by the engine's words.
  const unreachable = error instanceof Error && error.name === 'RouteUnreachable'
  const kind = unreachable ? 'route-unreachable' : turnFailureKind(error instanceof Error ? error.message : String(error))
  return { reason: publicFailure(error, TURN_FAILURE_SENTENCE[kind], log, where), kind }
}
