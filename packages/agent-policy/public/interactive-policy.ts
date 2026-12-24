/** @author Codex @date 2026-10-13 @version 1.0
 * Frozen host policy identities, not transport-provided authorization.
 */
import { POLICY_ROUTER_VERSION, POLICY_ROUTER_LEGACY_VERSION } from '../src/policy-router.ts';
import { DIRECTOR_CRITIC_SHADOW_VERSION } from '../src/director-critic-shadow.ts';
import { DIRECTOR_PRELUDE_POLICY_VERSION } from '../src/director-prelude.ts';

export { POLICY_ROUTER_VERSION, POLICY_ROUTER_LEGACY_VERSION, DIRECTOR_CRITIC_SHADOW_VERSION,
  DIRECTOR_PRELUDE_POLICY_VERSION };

/** The same physical Prelude owns both admission paths and their retained receipts. */
export const INTERACTIVE_PRELUDE_POLICY_VERSIONS: readonly string[] = Object.freeze([
  POLICY_ROUTER_VERSION,
  POLICY_ROUTER_LEGACY_VERSION,
  DIRECTOR_CRITIC_SHADOW_VERSION,
  DIRECTOR_PRELUDE_POLICY_VERSION,
]);
