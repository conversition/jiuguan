import { createHash } from 'node:crypto';

export interface PublicAgentRecord {
  readonly sessionId: string;
  readonly partition: 'nsf' | 'nsfw';
  readonly id: string;
  readonly revision: string;
  readonly text: string;
}
export interface PublicAgentSourceHost {
  /** Read a bounded list of records already classified public by the owning agent. */
  read(sessionId: string, partition: 'nsf' | 'nsfw'): readonly PublicAgentRecord[];
  /** Verify current session authorization, mode, publication and revision using owner-held evidence. */
  verify(record: PublicAgentRecord): boolean;
}

/** Only owner-proven public records from the exact session and partition may be returned. */
export function readPublicAgentEvidence(host: PublicAgentSourceHost, scope: { sessionId: string; partition: 'nsf' | 'nsfw' }, limit = 32) {
  if (!scope.sessionId || !['nsf','nsfw'].includes(scope.partition) || !Number.isSafeInteger(limit) || limit < 0 || limit > 32)
    throw new Error('character-learning-public-scope-invalid');
  const rows = host.read(scope.sessionId,scope.partition);
  if (!Array.isArray(rows) || rows.length > 256) throw new Error('character-learning-public-source-invalid');
  const evidence: Array<{ ref: string; revision: string; text: string }> = [], seen = new Set<string>();
  for (const record of rows) {
    if (!record || record.sessionId !== scope.sessionId || record.partition !== scope.partition
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(record.id)
      || !/^sha256:[a-f0-9]{64}$/u.test(record.revision) || typeof record.text !== 'string'
      || !record.text || record.text.length > 16000 || seen.has(record.id) || host.verify(record) !== true) continue;
    seen.add(record.id);
    const ref = 'public-agent:' + createHash('sha256').update(JSON.stringify([scope.sessionId,scope.partition,record.id])).digest('hex');
    if (evidence.length < limit) evidence.push({ ref,revision:record.revision,text:record.text });
  }
  return evidence;
}

/** Re-read immediately before dispatch; revocation or any content change invalidates the snapshot. */
export function isPublicAgentEvidenceCurrent(host: PublicAgentSourceHost, scope: { sessionId: string; partition: 'nsf' | 'nsfw' },
  selected: readonly { ref: string; revision: string; text: string }[]): boolean {
  try {
    const current = new Map(readPublicAgentEvidence(host,scope,32).map(row => [row.ref,row]));
    return selected.every(row => {
      const found = current.get(row.ref);
      return !!found && found.revision === row.revision && found.text === row.text;
    });
  } catch { return false; }
}
