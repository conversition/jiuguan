import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { admitCharacterAuthoringAtomic } from './character-authoring.ts';
import type { AdmitContext, CharacterCandidate } from './character.ts';

export interface CharacterPublicationReceipt {
  version: 'character-publication-receipt-v1';
  publishId: string; sessionId: string; assetId: string; assetRevision: string;
  candidateDigest: string; entryUid: string; loreRowId: number; characterId: string; entityVersion: number;
  receiptDigest: string;
}
export interface CharacterPublicationLoreRow {
  uid: string; book: string; key: string; comment: string; content: string;
  selective: number; depth: number; constant: number; use_regex: number; triggers: string;
  probability: number; useProbability: number; active: number;
}
const token = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const hash = (text: string) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
const key = (id: string) => `character-publication:${hash(id)}`;

export function readCharacterPublicationReceipt(db: DatabaseSync, sessionId: string, publishId: string): CharacterPublicationReceipt | null {
  if (!token.test(sessionId) || !token.test(publishId)) throw new Error('character-publication-identity-invalid');
  const row = db.prepare('SELECT value FROM session_control WHERE session_key=? AND control_key=?').get(sessionId, key(publishId));
  if (!row) return null;
  let value: CharacterPublicationReceipt;
  try { value = JSON.parse(String(row.value)) as CharacterPublicationReceipt; } catch { throw new Error('character-publication-receipt-invalid'); }
  const { receiptDigest, ...body } = value;
  if (body.version !== 'character-publication-receipt-v1' || body.sessionId !== sessionId || body.publishId !== publishId
    || !token.test(body.assetId) || !token.test(body.characterId) || !digest.test(body.candidateDigest)
    || !digest.test(body.assetRevision) || !Number.isSafeInteger(body.loreRowId) || body.loreRowId < 1
    || !Number.isSafeInteger(body.entityVersion) || body.entityVersion < 1 || hash(JSON.stringify(body)) !== receiptDigest)
    throw new Error('character-publication-receipt-invalid');
  return value;
}

/**
 * Session-owned transaction primitive, not an authorization or CAS boundary.
 * Host must already verify permit, asset CAS, source visibility and history epoch.
 * Only creates are supported; updating an existing entry needs a separate versioned flow.
 */
export function commitCharacterPublicationAtomic(input: {
  db: DatabaseSync; sessionId: string; publishId: string; assetId: string; assetRevision: string; candidateDigest: string;
  lore: CharacterPublicationLoreRow; candidate: CharacterCandidate; context: AdmitContext;
}): CharacterPublicationReceipt {
  const { db, sessionId, publishId, assetId, assetRevision, candidateDigest, lore, candidate, context } = input;
  if (![sessionId, publishId, assetId].every(x => token.test(x)) || !digest.test(assetRevision) || !digest.test(candidateDigest)
    || !lore || typeof lore.uid !== 'string' || !/^\d{1,15}$/u.test(lore.uid) || typeof lore.book !== 'string' || !lore.book
    || typeof lore.key !== 'string' || typeof lore.comment !== 'string' || typeof lore.content !== 'string' || !lore.content
    || !candidate.newEntity || candidate.characterId || context.operationId !== `publish:${publishId}`
    || candidate.changes?.some(c => c.sourceRefs?.length) || candidate.relationships?.some(r => r.sourceRefs?.length))
    throw new Error('character-publication-input-invalid');
  const prior = readCharacterPublicationReceipt(db, sessionId, publishId);
  if (prior) {
    if (prior.assetId !== assetId || prior.assetRevision !== assetRevision || prior.candidateDigest !== candidateDigest || prior.entryUid !== lore.uid)
      throw new Error('character-publication-intent-conflict');
    return prior;
  }
  db.exec('SAVEPOINT character_publication');
  try {
    if (db.prepare('SELECT 1 FROM lorebook_entry WHERE book=? AND uid=? LIMIT 1').get(lore.book, lore.uid))
      throw new Error('character-publication-lore-conflict');
    const result = db.prepare(`INSERT INTO lorebook_entry(uid,book,key,comment,content,selective,depth,constant,use_regex,triggers,probability,useProbability,active)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(lore.uid, lore.book, lore.key, lore.comment, lore.content, lore.selective,
      lore.depth, lore.constant, lore.use_regex, lore.triggers, lore.probability, lore.useProbability, lore.active);
    const loreRowId = Number(result.lastInsertRowid);
    const admitted = admitCharacterAuthoringAtomic({ db, sessionId, candidate, context: { ...context,
      sourceRefs: [{ source: 'lore', recordId: String(loreRowId), recordVersion: 1 }] } });
    if (!admitted.characterId || !admitted.entityVersion) throw new Error('character-publication-character-invalid');
    const body = { version: 'character-publication-receipt-v1' as const, publishId, sessionId, assetId, assetRevision,
      candidateDigest, entryUid: lore.uid, loreRowId, characterId: admitted.characterId, entityVersion: admitted.entityVersion };
    const receipt = { ...body, receiptDigest: hash(JSON.stringify(body)) };
    db.prepare('INSERT INTO session_control(session_key,control_key,value,updated_at) VALUES(?,?,?,?)')
      .run(sessionId, key(publishId), JSON.stringify(receipt), new Date().toISOString());
    db.exec('RELEASE character_publication');
    return receipt;
  } catch (error) { db.exec('ROLLBACK TO character_publication; RELEASE character_publication'); throw error; }
}
