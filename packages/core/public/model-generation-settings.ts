/** Allowlisted, non-prompt fields shared by preset import, Provider UI and request assembly. */
export const GENERATION_NUMERIC_FIELDS = {
  temperature: { label: '温度', min: 0, max: 2, step: 0.01 },
  top_p: { label: 'Top P', min: 0, max: 1, step: 0.01 },
  top_k: { label: 'Top K', min: 1, max: 1000, step: 1 },
  frequency_penalty: { label: '频率惩罚', min: -2, max: 2, step: 0.01 },
  presence_penalty: { label: '存在惩罚', min: -2, max: 2, step: 0.01 },
  repetition_penalty: { label: '重复惩罚', min: 0.01, max: 4, step: 0.01 },
  min_p: { label: 'Min P', min: 0, max: 1, step: 0.01 },
  top_a: { label: 'Top A', min: 0, max: 1, step: 0.01 },
  seed: { label: '随机种子', min: 0, max: 2_147_483_647, step: 1 },
} as const;
export const THINKING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type GenerationNumericField = keyof typeof GENERATION_NUMERIC_FIELDS;
export type ThinkingEffort = typeof THINKING_EFFORTS[number];
export type ModelGenerationParameters = Readonly<Partial<Record<GenerationNumericField, number>> & {
  reasoning_effort?: ThinkingEffort;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseModelGenerationParameters(value: unknown, strict = false): ModelGenerationParameters {
  if (!isRecord(value)) {
    if (strict) throw new Error('generation-parameters-invalid');
    return {};
  }
  const params: Partial<Record<GenerationNumericField, number>> & { reasoning_effort?: ThinkingEffort } = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'reasoning_effort') {
      if (typeof item === 'string' && THINKING_EFFORTS.some(effort => effort === item)) params.reasoning_effort = item as ThinkingEffort;
      else if (strict) throw new Error('generation-parameters-invalid');
    } else if (Object.hasOwn(GENERATION_NUMERIC_FIELDS, key)) {
      const field = key as GenerationNumericField;
      const { min, max, step } = GENERATION_NUMERIC_FIELDS[field];
      const number = !strict && typeof item === 'string' && item.trim() ? Number(item) : item;
      if (typeof number === 'number' && Number.isFinite(number) && number >= min && number <= max
        && (step !== 1 || Number.isSafeInteger(number)) && (field !== 'top_p' || number > 0)) params[field] = number;
      else if (strict) throw new Error('generation-parameters-invalid');
    } else if (strict) throw new Error('generation-parameters-invalid');
  }
  return params;
}
