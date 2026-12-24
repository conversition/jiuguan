import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { WorldbookLoreDigestStore, type WorldbookTurnUsageItem } from '../../memory/public/worldbook-lore-digest-store.ts';
import { readableLoreContent } from '../../memory/public/retrieval.ts';
import { DIGEST_FORMAT, digestThreshold, lorePlacementReader, shouldDigest, type RefinedWorldbookEntry } from './worldbook-turn-refinement.ts';
import type { ChatCompletionClient } from '../../proxy/public/client.ts';

type Lore = { projectedContent?: string; pool?: 'story-sovereign' | 'seasoning'; id: number; comment: string; content: string; constant: boolean; matchType: string };
type Usage = WorldbookTurnUsageItem;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** Owns only derivative cards and usage. The source lore rows are never written. */
export class WorldbookDigest {
  readonly store: WorldbookLoreDigestStore;
  private readonly jobs = new Map<number, Promise<void>>();
  private readonly jobHashes = new Map<number, string>();
  private closed = false;
  private placement?: ReturnType<typeof lorePlacementReader>;

  constructor(private readonly db: DatabaseSync, private readonly client: () => ChatCompletionClient,
    private readonly sessionId: () => string, private readonly log: (message: string) => void) {
    this.store = new WorldbookLoreDigestStore(db);
  }

  close(): void { this.closed = true; }

  private source(id: number): { id: number; comment: string; content: string } | undefined {
    return this.db.prepare('SELECT id, COALESCE(comment,\'\') AS comment, COALESCE(content,\'\') AS content FROM lorebook_entry WHERE id=?')
      .get(id) as { id: number; comment: string; content: string } | undefined;
  }

  render(entry: Lore, original: boolean): RefinedWorldbookEntry {
    const readable = original ? entry.content : readableLoreContent(entry.content);
    // The scanner removes markup. Disputes and background jobs identify the stored source.
    const source = original ? undefined : this.source(entry.id);
    const rawSha256 = hash(source && readableLoreContent(source.content) === readable ? source.content : entry.content);
    let content = original ? readable : entry.projectedContent ?? readable;
    let injectedMode: Usage['injectedMode'] = 'raw';
    let digestRevision = 0;
    let projection: RefinedWorldbookEntry['projection'] = original ? 'full-source' : 'short-source';
    const eligible = shouldDigest(entry);
    if (!original && (eligible || entry.projectedContent !== undefined)) {
      const card = eligible
        ? this.store.ensureEntry({ entryId: entry.id, rawSha256, comment: entry.comment })
        : this.store.getDigest(entry.id, rawSha256);
      if (card?.mode === 'raw_pinned') {
        content = entry.content;
        projection = 'explicit-raw';
      } else if (eligible && card?.status === 'ready' && card.digestText.trim()) {
        content = `[精炼] ${card.digestText}`;
        injectedMode = 'digest';
        projection = 'session-digest';
        digestRevision = card.revision;
      } else if (eligible) {
        this.enqueue(entry.id, false, rawSha256);
      }
    }
    const tag = entry.constant ? '恒定' : entry.matchType;
    this.placement ??= lorePlacementReader(this.db);
    return { ...this.placement(entry.id), projection, text: `[${tag}] ${entry.comment}: ${content}`,
      usage: { pool: entry.pool, entryId: entry.id, comment: entry.comment, rawSha256, injectedMode, digestRevision } };
  }

  private enqueue(id: number, refinement: boolean, sourceHash: string): void {
    const previous = this.jobs.get(id);
    if (previous && !refinement && this.jobHashes.get(id) === sourceHash) return;
    const job = (previous ?? Promise.resolve()).then(async () => {
      if (this.closed) return;
      const source = this.source(id);
      if (!source) return;
      const rawSha256 = hash(source.content);
      const card = this.store.getDigest(id, rawSha256);
      if (!card || (!refinement && (card.mode === 'raw_pinned' || (card.status === 'ready' && card.digestText.trim())))) return;
      const notes = [...card.disputeNotes];
      this.store.setStatus(id, rawSha256, 'pending');
      try {
        const response = await this.client().complete({
          messages: [
            { role: 'system', content: `你是世界书设定精炼编辑。${DIGEST_FORMAT} 仅输出精炼设定，控制在 1400 字内，不添加原文没有的内容。` },
            { role: 'user', content: `完整原文：\n${source.content}${refinement ? `\n\n上一版精炼卡：\n${card.digestText}\n\n用户指出的遗漏，必须保留：\n${notes.join('\n') || '请逐项核对刚性规则。'}` : ''}` },
          ], temperature: 0.2, max_tokens: 4000,
        }, undefined, { lane: 'worldbook_digest', sessionId: this.sessionId() });
        if (this.closed) return;
        const current = this.source(id);
        const text = response.content?.trim();
        if (!current || hash(current.content) !== rawSha256 || !text || response.finishReason === 'length') throw new Error('digest-incomplete-or-stale');
        this.store.saveDigest({ entryId: id, rawSha256, digestText: text, refinement,
          expectedRevision: card.revision, expectedDisputeNotes: notes });
      } catch {
        if (!this.closed) {
          const current = this.store.getDigest(id, rawSha256);
          if (current && current.revision === card.revision && JSON.stringify(current.disputeNotes) === JSON.stringify(notes)) {
            this.store.setStatus(id, rawSha256, 'failed');
          }
          this.log(`[世界书] 精炼任务失败，继续使用原文 (entry=${id})`);
        }
      }
    }).catch(() => {
      if (!this.closed) this.log(`[世界书] 精炼任务失败，继续使用原文 (entry=${id})`);
    }).finally(() => {
      if (this.jobs.get(id) === job) { this.jobs.delete(id); this.jobHashes.delete(id); }
    });
    this.jobs.set(id, job);
    this.jobHashes.set(id, sourceHash);
  }

  dispute(round: number, opts: { entryIds?: number[]; note?: string } = {}): void {
    const usage = this.store.listTurnUsage(round);
    const digests = usage.filter(item => item.injectedMode === 'digest');
    const selected = opts.entryIds ?? (digests.length ? digests : usage.filter(item => {
      const source = this.source(item.entryId);
      return source && readableLoreContent(source.content).length >= digestThreshold();
    })).map(item => item.entryId);
    const ids = [...new Set(selected)];
    if (!ids.length) throw new Error('worldbook-dispute-no-entries');
    // Explicit targets must belong to this turn; stale hashes must not pin a changed source.
    for (const id of ids) {
      const used = usage.find(item => item.entryId === id);
      const source = this.source(id);
      if (!used || !source || hash(source.content) !== used.rawSha256) throw new Error('worldbook-dispute-entry-invalid');
      this.store.ensureEntry({ entryId: id, rawSha256: used.rawSha256, comment: source.comment });
    }
    this.store.pinRawAndRecordDispute(ids, opts.note);
    this.log(`[世界书] 设定已退回原版注入，条目数=${ids.length}`);
    for (const id of ids) this.enqueue(id, true, usage.find(item => item.entryId === id)!.rawSha256);
  }

  unpin(ids: number[]): void {
    for (const id of ids) {
      const source = this.source(id);
      if (!source || !this.store.getDigest(id, hash(source.content))) throw new Error('worldbook-digest-not-ready');
    }
    this.store.unpinToDigest(ids);
  }

  status(round: number) {
    const entries = this.store.listDigestEntries().filter(card => {
      const source = this.source(card.entryId);
      return source && hash(source.content) === card.rawSha256;
    });
    const clean = (card: typeof entries[number]) => ({ entryId: card.entryId, comment: card.comment,
      mode: card.mode, revision: card.revision, status: card.status, disputeNotes: card.disputeNotes });
    return { pinned_raw: entries.filter(card => card.mode === 'raw_pinned').map(clean), latestDispatch: this.store.latestDispatch(),
      digest: entries.filter(card => card.mode === 'digest').map(clean), latestRound: round,
      latestUsage: this.store.listTurnUsage(round).map(item => {
        const card = entries.find(value => value.entryId === item.entryId);
        return { entryId: item.entryId, comment: item.comment, mode: item.injectedMode,
          revision: item.digestRevision, status: card?.status ?? 'ready', disputeNotes: card?.disputeNotes ?? [] };
      }) };
  }
}
