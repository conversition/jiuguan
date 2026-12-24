/**
 * 服务端受控 STscript 执行路由处理（/api/session/:sessionId/compat-slash）
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface CompatSlashSessionLike {
  executeStScript: (script: string, opts?: { contentMode?: 'nsfw' | 'nsf'; checkBypassQuota?: () => boolean }) => Promise<{
    pipe: string;
    setVars: Record<string, unknown>;
    delVars: string[];
    actions: Array<{ type: string; text?: string; content?: string }>;
    executedCount: number;
  }>;
}

export async function handleCompatSlashRoute(
  req: IncomingMessage,
  res: ServerResponse,
  session: CompatSlashSessionLike,
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>,
  json: (res: ServerResponse, data: unknown, status?: number) => void,
  checkBypassQuota: () => boolean,
): Promise<void> {
  const body = await readBody(req);
  const script = typeof body.script === 'string' ? body.script.trim() : '';
  if (!script) return json(res, { error: 'script 不能为空', code: 'stscript-empty' }, 400);
  if (script.length > 16_384) return json(res, { error: 'script 超出 16KB 长度上限', code: 'stscript-too-large' }, 400);
  const mode = body.content_mode === 'nsf' ? 'nsf' : 'nsfw';
  try {
    const result = await session.executeStScript(script, { contentMode: mode, checkBypassQuota });
    return json(res, { ok: true, ...result });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const status = msg.includes('频率超出安全预算') ? 429 : (msg.includes('需要角色卡开启') ? 403 : 400);
    return json(res, { ok: false, error: msg, code: 'stscript-rejected' }, status);
  }
}
