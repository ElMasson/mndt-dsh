/**
 * One row of a role file (grants.json), as every reader checks it: the API
 * (grants.ts) and the members service (members/service.ts), which must agree on
 * what a valid row is. Light on purpose: the members service runs these files
 * as they are (node strips the types), so nothing here imports the core.
 * @module
 */
import { asRole } from '@deepseek-ai/dsh-client-ui-governance/src/rbac.ts'
import { isPlainAscii } from './core/address.ts'

/**
 * @param name - a display name from the role file.
 * @returns whether it can be shown as it is: one line, 1 to 80 characters, no control character.
 */
export function isShownName(name: string): boolean {
  const shown = name.trim()
  return shown !== '' && shown.length <= 80 && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(name)
}

/** @param row - one row of the role file. @returns why it is set aside, or undefined when it is valid. */
export function rowRefusal(row: unknown): string | undefined {
  const subject = (row as { subject?: unknown } | null)?.subject
  const role = asRole((row as { role?: unknown } | null)?.role)
  if (typeof subject !== 'string' || subject.trim() === '' || role === undefined) {
    return 'a subject (e-mail) and a role among owner, admin, operator, viewer are required'
  }
  if (!isPlainAscii(subject)) return 'the subject is not a plain ASCII e-mail'
  const name = (row as { name?: unknown }).name
  if (name !== undefined && (typeof name !== 'string' || !isShownName(name))) {
    return 'a name is one line of 80 characters at most, without control characters'
  }
  return undefined
}
