import { createHash } from 'node:crypto';
import { parseWorldBook } from '../../../packages/core/public/worldbook-reading.ts';
import { estimateTokens } from '../../../packages/prompt/public/assembly.ts';
import type { CharacterLearningSource, CharacterLearningSourceHost } from './snapshot-host.ts';
import type { LearningJob } from './store.ts';

type Message = { ref: string; runId: string; messageId: number; round: number; text: string; digest: string };
export interface CharacterLearningSessionSourcePorts {
  session(sessionId: string): { getHistoryEpoch(): number;
    characterLearningMessages(input: { expectedEpoch: number; throughRound: number; limit: number; contentMode: 'nsf' | 'nsfw' }): Message[] } | null;
  readWorldbook(assetId: string, sessionId: string): { raw: string; revision: string } | null;
  /** Validate the current authorization and partition; false is never silently ignored. */
  allowed(job: LearningJob, assetIds: readonly string[]): boolean;
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function messageSource(m: Message, epoch: number): CharacterLearningSource {
  return { kind: 'accepted-message', ref: `message:${m.runId}:${m.messageId}`,
    revision: `${epoch}:${m.digest}`, round: m.round, text: m.text };
}

/** Adapter never reads chat_log directly; Session supplies only committed outcome-bound messages. */
export function createCharacterLearningSessionSources(ports: CharacterLearningSessionSourcePorts): CharacterLearningSourceHost {
  return {
    async read(job, assetIds, instruction, maxInputTokens) {
      if (!ports.allowed(job,assetIds)) throw new Error('character-learning-source-forbidden');
      if (assetIds.length > 32) throw new Error('character-learning-source-limit');
      const session = ports.session(job.sessionId);
      if (!session) throw new Error('character-learning-session-missing');
      const epoch = session.getHistoryEpoch();
      const sources: CharacterLearningSource[] = [];
      const candidates: Array<{ source: CharacterLearningSource; rank: number }> = [];
      const query = instruction.normalize('NFKC').toLowerCase().replace(/\s+/gu,'').slice(0,128);
      const terms = query.length===1 ? [query] : [...new Set(Array.from({ length: Math.max(0,query.length-1) },(_,i) => query.slice(i,i+2)))].slice(0,32);
      let eligible = 0, omittedLong = 0, unmatched=0,rawEntries=0,parsedEntries=0,droppedEntries=0,unselectedLayerEntries=0;
      let scanned = 0;
      for (const assetId of assetIds) {
        const book = ports.readWorldbook(assetId,job.sessionId);
        if (!book) throw new Error('character-learning-worldbook-missing');
        if (Buffer.byteLength(book.raw,'utf8') > 4 * 1024 * 1024) throw new Error('character-learning-source-limit');
        sources.push({ kind: 'asset-watermark', assetId, ref: `lore:${sha(assetId + ':book')}`,
          revision: book.revision, text: '已授权世界书版本。' });
        const parsed=parseWorldBook(book.raw);
        if(job.kind==='learn-worldbook'){
          const value=JSON.parse(book.raw) as {entries?:unknown;originalData?:{entries?:unknown}};
          const array=(v:unknown):unknown[]=>Array.isArray(v)?v:v&&typeof v==='object'?Object.values(v):[];
          const top=array(value.entries),original=array(value.originalData?.entries);
          const active=top.some(e=>e&&typeof e==='object'&&typeof (e as {content?:unknown}).content==='string'&&!!(e as {content:string}).content)?top:original;
          const other=active===top?original:top;
          rawEntries+=top.length+original.length;parsedEntries+=parsed.entries.length;
          droppedEntries+=Math.max(0,active.length-parsed.entries.length);unselectedLayerEntries+=other.length;
        }
        for (const entry of parsed.entries) {
          if (++scanned > 4096) throw new Error('character-learning-source-limit');
          if (scanned % 32 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          if (entry.enabled === false || entry.disable === true || !entry.content) continue;
          eligible++;
          const sourceText=job.kind==='learn-worldbook' ? JSON.stringify({ title:entry.comment??'',keywords:entry.key??[],content:entry.content }) : entry.content;
          if (sourceText.length > 16000) { omittedLong++; continue; }
          const identity = job.kind==='learn-worldbook' ? JSON.stringify([entry.uid??entry.id??'',entry.comment??'',entry.key?.[0]??''])
            : `${entry.uid ?? entry.id ?? ''}:${entry.comment ?? ''}`;
          const searchable = `${entry.comment ?? ''} ${(entry.key ?? []).join(' ')} ${entry.content}`.normalize('NFKC').toLowerCase();
          const rank=terms.reduce((score, term) => score + (searchable.includes(term) ? 1 : 0),0);
          if(job.kind==='learn-worldbook'&&rank===0){unmatched++;continue;}
          candidates.push({ rank, source: {
            kind: 'lore', assetId, ref: `lore:${sha(assetId + ':' + identity)}`, revision: book.revision, text: sourceText } });
        }
      }
      const messages = job.kind==='learn-worldbook'?[]:session.characterLearningMessages({ expectedEpoch: epoch, throughRound: Number.MAX_SAFE_INTEGER, limit: 8, contentMode: job.partition });
      for (const m of messages) { eligible++; if (m.text.length > 16000) omittedLong++; else candidates.push({ source: messageSource(m,epoch),rank: Number.MAX_SAFE_INTEGER }); }
      candidates.sort((a,b) => b.rank-a.rank);
      let used = estimateTokens(JSON.stringify({ instruction, evidence: sources })), selected = 0;
      for (const candidate of candidates) {
        const cost = estimateTokens(JSON.stringify(candidate.source));
        if (sources.length >= 64 || used + cost > maxInputTokens) continue;
        sources.push(candidate.source); used += cost; selected++;
      }
      if(job.kind==='learn-worldbook'&&!selected)throw new Error('character-learning-no-matching-worldbook-evidence');
      return { sources,coverage: { eligible,selected,omittedLong,omittedBudget: eligible-omittedLong-unmatched-selected,
        ...(job.kind==='learn-worldbook'?{unmatched,rawEntries,parsedEntries,droppedEntries,unselectedLayerEntries}: {}) } };
    },
    isCurrent(job, sources) {
      try {
        const ids = [...new Set(sources.flatMap(s => (s.kind === 'lore' || s.kind === 'asset-watermark') && s.assetId ? [s.assetId] : []))];
        if (!ports.allowed(job,ids)) return false;
        const session = ports.session(job.sessionId); if (!session) return false;
        const epoch = session.getHistoryEpoch();
        const throughRound = Math.max(0,...sources.filter(s => s.kind === 'accepted-message').map(s => s.round ?? 0));
        const messages = sources.some(s=>s.kind==='accepted-message') ? session.characterLearningMessages({ expectedEpoch: epoch, throughRound, limit: 128, contentMode: job.partition }) : [];
        const validMessages = new Map(messages.map(m => { const s = messageSource(m,epoch); return [s.ref,s.revision]; }));
        return sources.every(s => s.kind === 'lore' || s.kind === 'asset-watermark'
          ? !!s.assetId && ports.readWorldbook(s.assetId,job.sessionId)?.revision === s.revision
          : s.kind === 'accepted-message' && validMessages.get(s.ref) === s.revision);
      } catch { return false; }
    },
  };
}
