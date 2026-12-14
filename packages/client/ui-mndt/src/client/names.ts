// Who someone is on screen: the team's name for them, else the start of their address.
// Kept apart so the screens that only need a name import nothing else (no import cycle).

/** @param email - an address. @param names - the team's names. @returns the name, else the part before @. */
export function shownName(email: string, names: Readonly<Record<string, string>> | undefined): string {
  // Only the team's own entries: an address such as « constructor@… » never reads a prototype member.
  const key = email.toLowerCase()
  if (names !== undefined && Object.hasOwn(names, key)) return names[key] ?? email
  const at = email.indexOf('@')
  return at > 0 ? email.slice(0, at) : email
}
