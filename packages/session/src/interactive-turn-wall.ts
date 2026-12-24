/** A full-original turn without an Operation gets a longer host-owned deadline.
 * The Prelude still uses its own shorter admission deadline.
 * Capped at 20 minutes: the wall clock is only checked at step boundaries, so an
 * unbounded value would leave a stalled stream hanging far past any useful wait. */
export const FULL_ORIGINAL_TURN_WALL_MS = 1_200_000;

export function interactiveTurnWallMs(
  originalContext: boolean,
  operation: { readonly interactiveTurnWallMs?: number } | undefined,
): number | undefined {
  if (operation) return operation.interactiveTurnWallMs;
  return originalContext ? FULL_ORIGINAL_TURN_WALL_MS : undefined;
}
