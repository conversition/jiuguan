/**
 * 服务端兼容楼层消息读写与开局分支（swipe_id）路由处理器
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface CompatChatSessionLike {
  getCompatChatMessages: (opts?: { start?: number; end?: number; includeSwipes?: boolean }) => unknown[];
  setCompatChatMessages: (updates: Array<{ message_id: number; message?: string; swipe_id?: number }>) => {
    ok: true;
    updatedIds: number[];
    activeSwipeId: number;
  };
  createCompatChatMessages: (messages: Array<{ role?: string; message?: string; content?: string }>) => {
    ok: true;
    createdIds: number[];
  };
  deleteCompatChatMessages: (messageIds: number[]) => {
    ok: true;
    deletedServerIds: number[];
  };
}

export async function handleCompatChatGet(
  url: URL,
  res: ServerResponse,
  session: CompatChatSessionLike,
  json: (res: ServerResponse, data: unknown, status?: number) => void,
): Promise<void> {
  const startRaw = url.searchParams.get('start');
  const endRaw = url.searchParams.get('end');
  const includeSwipes = url.searchParams.get('include_swipes') !== '0';
  const start = startRaw !== null && startRaw !== '' ? Number(startRaw) : undefined;
  const end = endRaw !== null && endRaw !== '' ? Number(endRaw) : undefined;
  return json(res, { messages: session.getCompatChatMessages({ start, end, includeSwipes }) });
}

export async function handleCompatChatMutation(
  op: 'set' | 'create' | 'delete',
  req: IncomingMessage,
  res: ServerResponse,
  session: CompatChatSessionLike,
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>,
  json: (res: ServerResponse, data: unknown, status?: number) => void,
): Promise<void> {
  const body = await readBody(req);
  try {
    if (op === 'set') {
      const updates = Array.isArray(body.updates) ? body.updates : [];
      return json(res, session.setCompatChatMessages(updates as Array<{ message_id: number; message?: string; swipe_id?: number }>));
    }
    if (op === 'create') {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      return json(res, session.createCompatChatMessages(messages as Array<{ role?: string; message?: string; content?: string }>));
    }
    const ids = Array.isArray(body.messageIds) ? body.messageIds.map(Number) : [];
    return json(res, session.deleteCompatChatMessages(ids));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const status = msg.includes('授予') || msg.includes('未授权') ? 403 : 400;
    return json(res, { ok: false, error: msg, code: 'compat-chat-rejected' }, status);
  }
}
