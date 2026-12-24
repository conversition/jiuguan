/**
 * 预设勾选漂移判定。
 *
 * `presetOverrides` 的键是**块索引**（"0"、"1"…），所以它只对「勾选时那一版预设」成立。
 * 预设内容一改（插入/删除/重排块），同一个索引就会指向另一个块 —— 这种静默错位
 * 比直接报错更难发现：用户看到的是「我明明关掉了这一块，为什么它还在」。
 *
 * 这里只做判定，不做重排或丢弃：怎么处理属于产品语义，不能由底层擅自决定。
 */
export interface PresetOverridesDrift {
  /** 勾选被确认时的那一版预设 digest */
  readonly savedDigest: string;
  /** 当前预设文件的 digest */
  readonly currentDigest: string;
  /** 受影响的勾选条数（按块索引记录） */
  readonly overrideCount: number;
}

export function evaluatePresetOverridesDrift(input: {
  readonly savedDigest?: string | null;
  readonly currentDigest: string;
  readonly overrideCount: number;
}): PresetOverridesDrift | null {
  const saved = typeof input.savedDigest === 'string' ? input.savedDigest : '';
  if (input.overrideCount <= 0 || !saved || !input.currentDigest) return null;
  if (saved === input.currentDigest) return null;
  return { savedDigest: saved, currentDigest: input.currentDigest, overrideCount: input.overrideCount };
}
