/**
 * A refusal the host writes: its message is the host's own words (« a rejection
 * needs a reason », « no channel … »), meant for the person or the agent who
 * asked, and served as such. Anything else that fails (a network call, a
 * provider, the file system, a parser) carries words the host did not write:
 * it is never served as such (publicFailure, src/public-failure.ts).
 */
export class Refusal extends Error {
  /** @param message - the host's words. */
  constructor(message: string) {
    super(message)
    this.name = 'Refusal'
  }
}

/** Why a mission that read its author's own things was not opened to the team (setMissionVisibility). */
export class PersonalMissionRefusal extends Refusal {
  readonly code: 'personal-author-only' | 'personal-confirm'
  /** @param code - the closed list, for the screen. @param message - the host's words. */
  constructor(code: 'personal-author-only' | 'personal-confirm', message: string) {
    super(message)
    this.name = 'PersonalMissionRefusal'
    this.code = code
  }
}

/** Why a direct was not opened, left or written to: one code of the closed list (contract B5, §2 and §4). */
export type DirectRefusalCode = 'too-many-members' | 'not-a-member' | 'no-one-else' | 'not-allowed' | 'agent-not-callable' | 'invalid-members' | 'not-in-direct'

/** A refusal about a direct, with its code: the screen reads the code, never the words. */
export class DirectRefusal extends Refusal {
  readonly code: DirectRefusalCode
  /** @param code - the refusal's code. */
  constructor(code: DirectRefusalCode) {
    super(`direct refused: ${code}`)
    this.name = 'DirectRefusal'
    this.code = code
  }
}
