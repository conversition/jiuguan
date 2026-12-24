/** Creation-source restrictions belong to the creation panel, not the login banner. */
const sourceRefusals = new Set(['director-source-forbidden', 'director-source-partition-denied']);
const messages: Record<string, string> = {
  'director-source-forbidden': '当前会话的创作来源暂不可用，请检查会话与场景授权状态后重试。',
  'director-source-partition-denied': '当前内容分区或场景授权不允许读取这份创作来源。',
  'director-disabled': '后台创作尚未启用，请启用后重试。',
  'director-source-stale': '创作来源已经变化，请重新选择当前回合。',
  'director-source-missing': '找不到这份创作的来源会话，请重新打开会话后重试。',
  'director-source-uncommitted': '所选回合尚未完成，请等待正文生成完成后重试。',
  'director-source-partition-unproven': '所选回合缺少完整的来源凭证，暂不能用于后台改编。',
  'director-source-proof-invalid': '所选回合的来源凭证无法核验，请重新选择已完成的回合。',
  'director-addition-permission-denied': '这项创作改动超出当前允许范围，请先检查改编设置。',
};

export function directorErrorCode(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
  const value = payload as Record<string, unknown>;
  const nested = value.error && typeof value.error === 'object' ? value.error as Record<string, unknown> : null;
  const details = nested?.details && typeof nested.details === 'object' && !Array.isArray(nested.details)
    ? nested.details as Record<string, unknown> : null;
  // Secured HTTP uses a status-level code and preserves the domain code in details.
  // A concrete scope/CSRF/auth code must never be replaced by a business reason.
  if (typeof nested?.code === 'string' && ['forbidden','conflict','bad_request','not_found','internal_error'].includes(nested.code)
    && typeof details?.reasonCode === 'string' && /^director-[a-z-]+$/u.test(details.reasonCode)) return details.reasonCode;
  // Explicit auth codes take precedence over text that happens to resemble a source code.
  return typeof nested?.code === 'string' ? nested.code : typeof value.code === 'string' ? value.code
    : typeof value.error === 'string' && /^director-[a-z-]+$/u.test(value.error) ? value.error : '';
}

export function isLocalDirectorSourceRefusal(pathname: string, status: number, payload: unknown): boolean {
  return status === 403 && /^\/api\/session\/[^/]+\/creative(?:\/|$)/u.test(pathname)
    && sourceRefusals.has(directorErrorCode(payload));
}

export class DirectorRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly stopPolling: boolean;
  constructor(status: number, code: string) {
    super(messages[code] ?? `创作请求失败（HTTP ${status}），请稍后重试。`);
    this.name = 'DirectorRequestError'; this.status = status; this.code = code;
    this.stopPolling = status === 401 || status === 403 || status === 404
      || code === 'director-disabled' || code === 'director-source-stale';
  }
}

export async function readDirectorResponse<T>(response: Response): Promise<T> {
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new DirectorRequestError(response.status, directorErrorCode(value));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('创作任务响应不完整，请重试。');
  return value as T;
}
