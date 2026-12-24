export type WorldbookTurnMode = 'refined' | 'full';

export function isWorldbookTurnMode(value: unknown): value is WorldbookTurnMode {
  return value === 'refined' || value === 'full';
}

export type WorldbookTurnModeStatus =
  | { readonly supported: true; readonly mode: WorldbookTurnMode }
  | { readonly supported: false; readonly mode: null };
