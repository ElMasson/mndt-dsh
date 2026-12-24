/**
 * The engine's own storage tests, over the storage this package gives instead:
 * takes the place of the jsonl plugin in proof/engine.vitest.config.ts.
 */
import type { Context } from '@deepseek-ai/cordis'
import * as jsonl from '../../../../session/session-persistence-jsonl/src/index.ts'
import { mountSessions } from '../../src/persistence.ts'
import { PrivateScope } from '../../src/scope.ts'

export * from '../../../../session/session-persistence-jsonl/src/index.ts'

/** @param ctx - the test's context. @param config - the storage's settings. @returns once it is ready, as the original. */
export async function apply(ctx: Context, config: jsonl.Config): Promise<void> {
  await mountSessions(ctx, jsonl, config, new PrivateScope())
}
