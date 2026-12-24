/**
 * SillyTavern 前端扩展受限沙箱容器组件（sandbox="allow-scripts"，无 allow-same-origin）
 */
import React, { useEffect, useMemo, useRef } from 'react';
import { createFrameToken } from '../gal/bridge.ts';
import { buildStExtensionSrcDoc, type ClientStExtensionBundle } from './stExtensionApi.ts';

export interface StExtensionRpcMessage {
  __jgfh: 'rpc';
  id: number;
  ns: string;
  op: string;
  payload?: unknown;
  token?: string;
}

export function StExtensionHost({
  sessionId,
  extensions,
  onRpc,
}: {
  sessionId: string | null;
  extensions: ClientStExtensionBundle[];
  onRpc: (msg: StExtensionRpcMessage, reply: (result?: unknown, error?: string) => void) => void;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const extSig = useMemo(() => extensions.map((e) => `${e.id}:${e.contentHash}`).join('|'), [extensions]);
  const token = useMemo(() => createFrameToken(), [sessionId, extSig]);
  const srcDoc = useMemo(
    () => (extensions.length > 0 ? buildStExtensionSrcDoc(extensions, token, sessionId ?? '') : ''),
    [extensions, token, sessionId],
  );

  useEffect(() => {
    if (!srcDoc) return undefined;
    const onMsg = (ev: MessageEvent) => {
      if (ev.source !== frameRef.current?.contentWindow) return;
      const d = ev.data as StExtensionRpcMessage | null;
      if (!d || typeof d !== 'object' || d.__jgfh !== 'rpc' || d.token !== token) return;
      const reply = (result?: unknown, error?: string) => {
        frameRef.current?.contentWindow?.postMessage({ __jgfh: 'rpc', id: d.id, ok: !error, result, error }, '*');
      };
      onRpc(d, reply);
    };
    window.addEventListener('message', onMsg);
    return () => { window.removeEventListener('message', onMsg); };
  }, [srcDoc, token, onRpc]);

  if (!srcDoc) return null;
  return (
    <div className="jg-st-ext-panel">
      <iframe
        ref={frameRef}
        className="jg-st-ext-frame"
        title="SillyTavern 扩展兼容沙箱"
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        style={{ width: '100%', height: 220, border: 0 }}
      />
    </div>
  );
}
