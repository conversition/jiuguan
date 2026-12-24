/**
 * 旁路生成（bypass-generation）客户端预算与审计节流器
 * - 拒绝未授权角色卡发起旁路生成
 * - 限制滚动时间窗与单会话总调用次数，防止卡插件死循环耗尽配额
 */
export interface BypassBudgetConfig {
  maxPerWindow: number;
  windowMs: number;
  maxPerSession: number;
}

export interface BypassBudgetCheckResult {
  allowed: boolean;
  reason?: string;
  remainingWindow: number;
  remainingSession: number;
}

const DEFAULT_CONFIG: BypassBudgetConfig = {
  maxPerWindow: 6,
  windowMs: 60_000,
  maxPerSession: 60,
};

export class BypassGenerateBudget {
  private hitsBySession = new Map<string, number[]>();
  private totalsBySession = new Map<string, number>();

  constructor(private cfg: BypassBudgetConfig = DEFAULT_CONFIG) {}

  consume(
    sessionId: string,
    trustedBypass: boolean,
    now = Date.now(),
  ): BypassBudgetCheckResult {
    if (!sessionId) {
      return { allowed: false, reason: 'no active session', remainingWindow: 0, remainingSession: 0 };
    }
    if (!trustedBypass) {
      return {
        allowed: false,
        reason: 'bypass-generation not trusted for this card (grant allowBypassGeneration first)',
        remainingWindow: 0,
        remainingSession: 0,
      };
    }
    const prevTotal = this.totalsBySession.get(sessionId) ?? 0;
    if (prevTotal >= this.cfg.maxPerSession) {
      return {
        allowed: false,
        reason: `session bypass generation cap exceeded (${this.cfg.maxPerSession})`,
        remainingWindow: 0,
        remainingSession: 0,
      };
    }
    const windowStart = now - this.cfg.windowMs;
    const recent = (this.hitsBySession.get(sessionId) ?? []).filter((t) => t > windowStart);
    if (recent.length >= this.cfg.maxPerWindow) {
      return {
        allowed: false,
        reason: `bypass generation rate limit exceeded (${this.cfg.maxPerWindow}/${this.cfg.windowMs}ms)`,
        remainingWindow: 0,
        remainingSession: this.cfg.maxPerSession - prevTotal,
      };
    }
    recent.push(now);
    this.hitsBySession.set(sessionId, recent);
    this.totalsBySession.set(sessionId, prevTotal + 1);
    return {
      allowed: true,
      remainingWindow: this.cfg.maxPerWindow - recent.length,
      remainingSession: this.cfg.maxPerSession - (prevTotal + 1),
    };
  }

  reset(sessionId?: string): void {
    if (sessionId) {
      this.hitsBySession.delete(sessionId);
      this.totalsBySession.delete(sessionId);
      return;
    }
    this.hitsBySession.clear();
    this.totalsBySession.clear();
  }
}
