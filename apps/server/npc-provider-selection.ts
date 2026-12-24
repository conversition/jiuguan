/** Explicit NPC-only model routing. Other tasks keep their existing Agent binding. */
export type NpcProviderSelection = Readonly<{ providerId: string; model: string; profileId?: string }>;

export function resolveNpcMaintenanceProvider(input: {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly fallback: () => NpcProviderSelection;
}): NpcProviderSelection {
  if (!input.enabled) return input.fallback();
  if (!input.configured) throw new Error('npc-deepseek-provider-unavailable');
  return Object.freeze({ providerId: 'builtin.deepseek', model: 'deepseek-flash' });
}

/** Only an explicitly targeted maintenance replay may select NPC routing. */
export function resolveNpcReplayProvider(input: {
  readonly lane: string;
  readonly expectedProviderId: unknown;
  readonly npc: () => NpcProviderSelection;
  readonly fallback: () => NpcProviderSelection;
}): NpcProviderSelection {
  return input.lane === 'maintenance' && input.expectedProviderId === 'builtin.deepseek'
    ? input.npc() : input.fallback();
}
