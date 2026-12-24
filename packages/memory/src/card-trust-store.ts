/**
 * 角色卡高危能力逐卡显式信任策略持久化仓库（per-card hash 绑定）
 * - 默认拒绝（false）；仅经本机用户在 UI 显式确认并绑定 cardContentHash 后解锁
 * - 若卡片内容变更导致 cardContentHash 不匹配，旧授权自动失效（fail-closed）
 */
import type { MemoryDb } from './db.ts';

export interface StoredCardTrustPolicy {
  cardContentHash: string;
  cardName: string;
  allowOptionalPlugins: boolean;
  allowBypassGeneration: boolean;
  allowHostDomDrawer: boolean;
  allowStExtensions: boolean;
  grantedByUser: boolean;
  updatedAt: string;
}

export interface CardTrustPatch {
  allowOptionalPlugins?: boolean;
  allowBypassGeneration?: boolean;
  allowHostDomDrawer?: boolean;
  allowStExtensions?: boolean;
}

interface TrustPolicyRow {
  card_content_hash: string;
  card_name: string;
  allow_optional_plugins: number;
  allow_bypass_generation: number;
  allow_host_dom_drawer: number;
  allow_st_extensions: number;
  granted_by_user: number;
  updated_at: string;
}

function mapRow(row: TrustPolicyRow): StoredCardTrustPolicy {
  return {
    cardContentHash: row.card_content_hash,
    cardName: row.card_name,
    allowOptionalPlugins: row.allow_optional_plugins === 1,
    allowBypassGeneration: row.allow_bypass_generation === 1,
    allowHostDomDrawer: row.allow_host_dom_drawer === 1,
    allowStExtensions: row.allow_st_extensions === 1,
    grantedByUser: row.granted_by_user === 1,
    updatedAt: row.updated_at,
  };
}

export class CardTrustStore {
  constructor(private db: MemoryDb) {
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS card_trust_policy (
        card_content_hash TEXT PRIMARY KEY,
        card_name TEXT NOT NULL,
        allow_optional_plugins INTEGER NOT NULL DEFAULT 0,
        allow_bypass_generation INTEGER NOT NULL DEFAULT 0,
        allow_host_dom_drawer INTEGER NOT NULL DEFAULT 0,
        allow_st_extensions INTEGER NOT NULL DEFAULT 0,
        granted_by_user INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )
    `);
  }

  get(cardContentHash: string): StoredCardTrustPolicy | null {
    if (!cardContentHash) return null;
    const row = this.db.db
      .prepare('SELECT * FROM card_trust_policy WHERE card_content_hash = ? LIMIT 1')
      .get(cardContentHash) as TrustPolicyRow | undefined;
    return row ? mapRow(row) : null;
  }

  upsert(cardContentHash: string, cardName: string, patch: CardTrustPatch): StoredCardTrustPolicy {
    if (!cardContentHash) throw new Error('cardContentHash 不能为空');
    const prev = this.get(cardContentHash);
    const next: StoredCardTrustPolicy = {
      cardContentHash,
      cardName: cardName || prev?.cardName || 'unknown',
      allowOptionalPlugins: patch.allowOptionalPlugins ?? prev?.allowOptionalPlugins ?? false,
      allowBypassGeneration: patch.allowBypassGeneration ?? prev?.allowBypassGeneration ?? false,
      allowHostDomDrawer: patch.allowHostDomDrawer ?? prev?.allowHostDomDrawer ?? false,
      allowStExtensions: patch.allowStExtensions ?? prev?.allowStExtensions ?? false,
      grantedByUser: true,
      updatedAt: new Date().toISOString(),
    };
    this.db.db.prepare(`
      INSERT INTO card_trust_policy (
        card_content_hash, card_name, allow_optional_plugins, allow_bypass_generation,
        allow_host_dom_drawer, allow_st_extensions, granted_by_user, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(card_content_hash) DO UPDATE SET
        card_name = excluded.card_name,
        allow_optional_plugins = excluded.allow_optional_plugins,
        allow_bypass_generation = excluded.allow_bypass_generation,
        allow_host_dom_drawer = excluded.allow_host_dom_drawer,
        allow_st_extensions = excluded.allow_st_extensions,
        granted_by_user = excluded.granted_by_user,
        updated_at = excluded.updated_at
    `).run(
      next.cardContentHash,
      next.cardName,
      next.allowOptionalPlugins ? 1 : 0,
      next.allowBypassGeneration ? 1 : 0,
      next.allowHostDomDrawer ? 1 : 0,
      next.allowStExtensions ? 1 : 0,
      1,
      next.updatedAt,
    );
    return next;
  }

  revoke(cardContentHash: string): void {
    if (!cardContentHash) return;
    this.db.db.prepare('DELETE FROM card_trust_policy WHERE card_content_hash = ?').run(cardContentHash);
  }
}
