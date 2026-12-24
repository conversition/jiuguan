/** Value-free diagnostics only; never forward raw model content or error text. */
export function worldbookRepairRejection(error: unknown): Readonly<{
  rejectionCode: 'proposal-shape-invalid' | 'proposal-field-invalid' | 'proposal-binding-mismatch' | 'proposal-context-invalid';
  rejectionHint?: string;
}> {
  const message = error instanceof Error ? error.message : '';
  const exact: Readonly<Record<string, string>> = {
    'worldbook-repair-proposal-invalid': 'worldbook-proposal-invalid',
    'worldbook-repair-proposal-fields-invalid': 'worldbook-proposal-fields-invalid',
    'worldbook-repair-version-invalid': 'worldbook-version-invalid',
    'worldbook-repair-session-id-invalid': 'worldbook-session-id-invalid',
    'worldbook-repair-file-invalid': 'worldbook-file-invalid',
    'worldbook-repair-expected-revision-invalid': 'worldbook-expected-revision-invalid',
    'worldbook-repair-evidence-digest-invalid': 'worldbook-evidence-digest-invalid',
    'worldbook-repair-changes-invalid': 'worldbook-changes-invalid',
    'worldbook-repair-entry-unstable': 'worldbook-entry-unstable',
    'worldbook-repair-entry-duplicate': 'worldbook-entry-duplicate',
    'worldbook-repair-session-mismatch': 'worldbook-session-mismatch',
    'worldbook-repair-file-not-bound': 'worldbook-file-not-bound',
    'worldbook-repair-revision-mismatch': 'worldbook-revision-mismatch',
    'worldbook-repair-evidence-mismatch': 'worldbook-evidence-mismatch',
    'worldbook-repair-entry-not-in-context': 'worldbook-entry-not-in-context',
    'worldbook-repair-entry-digest-mismatch': 'worldbook-entry-digest-mismatch',
  };
  const indexed = /^worldbook-repair-changes\[(?:[0-9]|1[0-5])\](?:\.(entryUid|entry-digest|reason|patch(?:\.(?:content|enabled|name|key))?))?-(invalid|fields-invalid|empty)$/u.exec(message);
  const fields: Readonly<Record<string, string>> = {
    '': 'worldbook-change-invalid', entryUid: 'worldbook-entry-id-invalid',
    'entry-digest': 'worldbook-entry-digest-invalid', reason: 'worldbook-reason-invalid',
    patch: 'worldbook-patch-invalid', 'patch.content': 'worldbook-patch-content-invalid',
    'patch.enabled': 'worldbook-patch-enabled-invalid', 'patch.name': 'worldbook-patch-name-invalid',
    'patch.key': 'worldbook-patch-key-invalid',
  };
  const hint = exact[message] ?? (indexed ? fields[indexed[1] ?? ''] : undefined);
  if (message === 'proposal-strict-context-required') return { rejectionCode: 'proposal-context-invalid' };
  if (!hint) return { rejectionCode: 'proposal-shape-invalid' };
  const binding = ['worldbook-session-mismatch', 'worldbook-file-not-bound', 'worldbook-revision-mismatch',
    'worldbook-evidence-mismatch', 'worldbook-entry-not-in-context', 'worldbook-entry-digest-mismatch'].includes(hint);
  return { rejectionCode: binding ? 'proposal-binding-mismatch' : 'proposal-field-invalid', rejectionHint: hint };
}
