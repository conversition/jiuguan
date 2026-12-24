export interface CharacterPreviewBinding { readonly providerId: string; readonly model: string; readonly profileId?: string; readonly token: unknown }
/** A provider or credential generation change invalidates the entire preview worker. */
export function isCharacterPreviewBindingCurrent(expected: CharacterPreviewBinding, current: CharacterPreviewBinding): boolean {
  return !!expected.providerId && !!expected.model && expected.token != null
    && expected.providerId === current.providerId && expected.model === current.model
    && expected.profileId === current.profileId && expected.token === current.token;
}
