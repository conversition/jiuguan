/**
 * Step 5.4 · 新建会话 GLA / 远端资源检测逻辑与共享 SSE 预载流解析器（纯 TS，可 node 直测）
 */

export interface CardAssetScanSummary {
  ok?: boolean;
  card?: string;
  cardTotal?: number;
  cardCachedCount?: number;
  cardUncachedCount?: number;
  cardByKind?: Record<string, number>;
}

export interface PreloadStreamProgress {
  done: number;
  total: number;
  failed: number;
  last: string;
}

export interface AssetPreloadPromptTarget {
  cardRef: string;
  cardName: string;
  cardTotal: number;
  cardCachedCount: number;
  cardUncachedCount: number;
  cardByKind: Record<string, number>;
}

export function buildAssetPreloadSkipKey(prefix: string, cardRef: string): string {
  return `${prefix}:asset-preload-skip:${cardRef}`;
}

export function shouldPromptPreloadForScan(scan: CardAssetScanSummary | null | undefined): boolean {
  if (!scan || scan.ok === false) return false;
  return Number(scan.cardTotal ?? 0) > 0 && Number(scan.cardUncachedCount ?? 0) > 0;
}

/** 共享 SSE 预载流消费器（供新建会话弹窗与 AssetsPanel 共用，避免重复解析逻辑）。 */
export async function parseSsePreloadStream(
  res: Response,
  onProgress: (ev: PreloadStreamProgress) => void,
  onDone: (summary: { done: number; total: number; failedCount: number }) => void,
): Promise<void> {
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let failN = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(t.slice(5).trim()) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (ev.type === 'error') throw new Error(String(ev.message ?? '预载失败'));
      if (ev.type === 'progress') {
        if (ev.ok === false) failN++;
        onProgress({
          done: Number(ev.done ?? 0),
          total: Number(ev.total ?? 0),
          failed: failN,
          last: String(ev.name ?? ev.url ?? ''),
        });
      } else if (ev.type === 'done') {
        const failedCount = Array.isArray(ev.failed) ? ev.failed.length : Number(ev.failed ?? 0);
        onDone({ done: Number(ev.done ?? 0), total: Number(ev.total ?? 0), failedCount });
      }
    }
  }
}
