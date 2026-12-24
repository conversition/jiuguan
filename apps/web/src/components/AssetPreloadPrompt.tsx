/**
 * Step 5.4 · 新建会话 GLA / 远端资源检测弹窗与共享 SSE 预载流解析器
 *
 * 规则：
 * - 新建会话扫描当前卡若 `cardUncachedCount > 0`，自动弹窗询问是否立即预载缓存
 * - 纯文本卡或已全量缓存卡片不弹窗打扰
 * - 支持记录“不再为此卡弹窗”（存于宿主 localStorage 偏好键）
 */
import React, { useState } from 'react';
import { authFetch } from '../authClient.ts';
import {
  parseSsePreloadStream,
  type AssetPreloadPromptTarget,
  type PreloadStreamProgress,
} from './assetPreloadLogic.ts';

export {
  buildAssetPreloadSkipKey,
  parseSsePreloadStream,
  shouldPromptPreloadForScan,
  type AssetPreloadPromptTarget,
  type CardAssetScanSummary,
  type PreloadStreamProgress,
} from './assetPreloadLogic.ts';

const KIND_LABELS: Record<string, string> = {
  bg: '背景',
  sprite: '立绘',
  cg: 'CG',
  menu: '菜单',
  page: '外部页',
  audio: '音频',
  generic: '脚本/样式/其它',
};

export function AssetPreloadPrompt({
  target,
  onClose,
  onSkipForever,
  onCompleted,
}: {
  target: AssetPreloadPromptTarget;
  onClose: () => void;
  onSkipForever: (cardRef: string) => void;
  onCompleted: () => void;
}) {
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<PreloadStreamProgress>({ done: 0, total: 0, failed: 0, last: '' });
  const [doneInfo, setDoneInfo] = useState<{ done: number; total: number; failedCount: number } | null>(null);
  const [error, setError] = useState('');

  const startPreload = async () => {
    if (running) return;
    setRunning(true);
    setError('');
    setDoneInfo(null);
    setProgress({ done: 0, total: target.cardUncachedCount, failed: 0, last: '准备预载…' });
    try {
      const res = await authFetch('/api/assets/preload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ card: target.cardRef, onlyCard: true }),
      });
      await parseSsePreloadStream(
        res,
        (p) => setProgress(p),
        (summary) => {
          setDoneInfo(summary);
          onCompleted();
        },
      );
    } catch (e) {
      setError((e as Error).message || '预载请求失败');
    } finally {
      setRunning(false);
    }
  };

  const kinds = Object.entries(target.cardByKind).filter(([, n]) => n > 0);
  const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div className="asset-prompt-backdrop" role="dialog" aria-modal="true" aria-label="远端资源预载提示">
      <div className="asset-prompt-card">
        <header className="asset-prompt-head">
          <h3>检测到 Galgame / 远端前端资源</h3>
          <button type="button" className="surface-close" onClick={onClose} aria-label="关闭弹窗">✕</button>
        </header>
        <p className="asset-prompt-desc">
          角色卡 <b>{target.cardName}</b> 共含 <b>{target.cardTotal}</b> 项远端资源
          （已缓存 {target.cardCachedCount} 项，待缓存 <b>{target.cardUncachedCount}</b> 项）。
          提前缓存到本地后，Logo、立绘与外链页面无需等待现场拉取且可离线显示。
        </p>
        {kinds.length > 0 && (
          <div className="asset-prompt-kinds">
            {kinds.map(([k, n]) => (
              <span key={k} className="tag">{KIND_LABELS[k] ?? k}: {n}</span>
            ))}
          </div>
        )}
        {(running || doneInfo) && (
          <div className="preload-line">
            <div className="preload-bar">
              <div className="preload-fill" style={{ width: `${doneInfo ? 100 : pct}%` }} />
            </div>
            <span className="preload-meta">
              {doneInfo
                ? `完成：成功 ${doneInfo.done}/${doneInfo.total}，失败 ${doneInfo.failedCount}`
                : `${progress.done}/${progress.total} · 失败 ${progress.failed} · ${progress.last.slice(0, 32)}`}
            </span>
          </div>
        )}
        {error && <p className="error">{error}</p>}
        <div className="asset-prompt-actions">
          {!doneInfo ? (
            <button type="button" className="asset-prompt-primary" onClick={() => void startPreload()} disabled={running}>
              {running ? '正在预载缓存…' : `立即缓存全部（${target.cardUncachedCount} 项）`}
            </button>
          ) : (
            <button type="button" className="asset-prompt-primary" onClick={onClose}>
              进入对话查看
            </button>
          )}
          <button type="button" onClick={onClose}>
            {running ? '后台继续并关闭弹窗' : '稍后边玩边加载'}
          </button>
          {!running && !doneInfo && (
            <button type="button" onClick={() => onSkipForever(target.cardRef)}>
              不再为此卡弹窗
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
