/**
 * 文本选区浮动按钮 hook（导演模式触发）
 * 全局 mouseup 监听：选中消息气泡（.msg[data-message-key]）内 ≥5 字文本时，
 * 返回浮动按钮坐标与选区信息（文本/round/role）；空白处点击或再次空选自动收敛。
 * 点击浮动按钮/弹窗自身不吞事件（供上一层调用）。
 */
import { useEffect, useState, useCallback } from 'react';

export interface TextSelection {
  /** 浮动按钮锚点（viewport 坐标） */
  x: number;
  y: number;
  text: string;
  /** 形如 "3-assistant"（MessageRow data-message-key） */
  messageKey: string;
  /** 仅已提交的正文回复具有可供剧本追溯的服务端消息 ID。 */
  messageId?: number;
  round: number;
  role: string;
}

export function readDirectorSelection(selection: Selection | null): TextSelection | null {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const bubbleOf = (node: Node) => (node.nodeType === 1 ? node as Element : node.parentElement)?.closest('.bubble');
  const bubble = bubbleOf(range.startContainer);
  if (!bubble || bubble !== bubbleOf(range.endContainer)) return null;
  const msg = bubble.closest<HTMLElement>('.msg[data-message-key]');
  const messageKey = msg?.dataset.messageKey ?? '';
  const match = /^(\d+)[:-](.+)$/u.exec(messageKey);
  const text = selection.toString().trim();
  if (!match || text.length < 5) return null;
  const round = Number(match[1]), role = match[2]!;
  if (!Number.isSafeInteger(round)) return null;
  const messageId = Number(msg?.dataset.serverId);
  const rect = range.getBoundingClientRect();
  return {
    x: rect.left, y: rect.bottom + 6, text, messageKey, round, role,
    ...(role === 'assistant' && Number.isSafeInteger(messageId) && messageId > 0 ? { messageId } : {}),
  };
}

export function useTextSelectionDirector(enabled: boolean, scope: string): {
  sel: TextSelection | null;
  dismiss: () => void;
} {
  const [snapshot, setSel] = useState<{ scope: string; selection: TextSelection } | null>(null);

  const dismiss = useCallback((): void => {
    setSel(null);
    try { window.getSelection()?.removeAllRanges(); } catch { /* 忽略选区清理异常 */ }
  }, []);

  useEffect(() => {
    setSel(null);
    if (!enabled) return;
    const onMouseUp = (e: MouseEvent): void => {
      const target = e.target as HTMLElement;
      // 浮动按钮 / 弹窗自身 → 不吞，交给组件处理
      if (target.closest('.director-float') || target.closest('.director-modal')) return;
      const selection = readDirectorSelection(window.getSelection());
      setSel(selection ? { scope, selection } : null);
    };
    document.addEventListener('mouseup', onMouseUp);
    return () => document.removeEventListener('mouseup', onMouseUp);
  }, [enabled, scope]);

  return { sel: enabled && snapshot?.scope === scope ? snapshot.selection : null, dismiss };
}
