import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { parseModelGenerationParameters, type ModelGenerationParameters } from '../../packages/core/public/model-generation-settings.ts';
import type { ChatRequest } from '../../packages/proxy/public/client.ts';
import { isOfficialDeepseekRecoveryEndpoint } from './deepseek-recovery-operation-config.ts';

export interface GenerationRoute {
  readonly providerId: string;
  readonly model: string;
  readonly endpoint?: string;
  readonly kind?: string;
}

export interface GenerationSettings {
  readonly usePreset: boolean;
  readonly sendExtensions: boolean;
  readonly overrides: ModelGenerationParameters;
}

const DEFAULT_SETTINGS: GenerationSettings = Object.freeze({ usePreset: true, sendExtensions: false, overrides: Object.freeze({}) });

export function generationRouteId(route: GenerationRoute): string {
  const endpoint = route.endpoint?.replace(/\/+$/u, '') ?? '';
  return createHash('sha256').update(JSON.stringify([route.providerId, route.model, endpoint, route.kind ?? ''])).digest('hex');
}

export function parseGenerationSettings(value: unknown): GenerationSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('generation-settings-invalid');
  const row = value as Record<string, unknown>;
  if (typeof row.usePreset !== 'boolean' || typeof row.sendExtensions !== 'boolean'
    || Object.keys(row).some(key => !['usePreset', 'sendExtensions', 'overrides'].includes(key))) {
    throw new Error('generation-settings-invalid');
  }
  return { usePreset: row.usePreset, sendExtensions: row.sendExtensions,
    overrides: parseModelGenerationParameters(row.overrides, true) };
}

export function createProviderGenerationStore(file: string) {
  const read = (): Record<string, unknown> => {
    try {
      const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('generation-settings-storage-invalid');
      return value as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  };
  return {
    get(route: GenerationRoute): GenerationSettings {
      const entries = read();
      const key = generationRouteId(route);
      return Object.hasOwn(entries, key) ? parseGenerationSettings(entries[key]) : DEFAULT_SETTINGS;
    },
    save(route: GenerationRoute, settings: GenerationSettings): void {
      const entries = read();
      const key = generationRouteId(route);
      if (settings.usePreset && !settings.sendExtensions && Object.keys(settings.overrides).length === 0) delete entries[key];
      else entries[key] = settings;
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(entries, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        renameSync(temp, file);
      } finally {
        rmSync(temp, { force: true });
      }
    },
  };
}

export function projectModelGeneration(input: {
  route: GenerationRoute;
  settings: GenerationSettings;
  preset: ModelGenerationParameters;
  temperature?: number;
  forcedTools?: boolean;
  deepseekJson?: boolean;
}) {
  const { route, settings, preset, temperature } = input;
  const openAIWire = route.providerId === 'builtin.openai' || route.providerId === 'builtin.deepseek';
  const deepseek = openAIWire && isOfficialDeepseekRecoveryEndpoint(route.endpoint);
  let gemini = false;
  try { gemini = openAIWire && new URL(route.endpoint ?? '').hostname === 'generativelanguage.googleapis.com'; } catch { /* Relay or plugin. */ }
  const extended = openAIWire && !deepseek && !gemini;
  const requested = { ...(settings.usePreset ? preset : {}), ...settings.overrides };
  const effort = requested.reasoning_effort;
  const thinkingAvailable = openAIWire && !(deepseek && (input.forcedTools || input.deepseekJson));
  const wireEffort = thinkingAvailable && (gemini || deepseek || settings.sendExtensions || settings.overrides.reasoning_effort)
    && !(gemini && effort === 'none' && /^gemini-[34](?:[.-]|$)/u.test(route.model)) ? effort : undefined;
  const { temperature: requestedTemperature, top_p, frequency_penalty, presence_penalty, seed, top_k, top_a, min_p, repetition_penalty } = requested;
  const applied: ModelGenerationParameters = Object.fromEntries(Object.entries({
    temperature: requestedTemperature ?? temperature,
    ...(openAIWire ? { top_p, frequency_penalty, presence_penalty, seed } : {}),
    ...(extended && settings.sendExtensions ? { top_k, top_a, min_p, repetition_penalty } : {}),
    reasoning_effort: wireEffort,
  }).filter(([, value]) => value !== undefined));
  return { applied, extended, thinkingAvailable };
}

export function applyModelGeneration(request: ChatRequest, route: GenerationRoute, settings: GenerationSettings,
  preset: ModelGenerationParameters): ChatRequest {
  const { applied } = projectModelGeneration({ route, settings, preset, temperature: request.temperature,
    forcedTools: !!request.tools?.length && (request.tool_choice === 'required' || typeof request.tool_choice === 'object'),
    deepseekJson: request.deepseekJsonOutput });
  const { temperature, ...extra } = applied;
  return { ...request, temperature, ...(Object.keys(extra).length ? { extraBody: { ...request.extraBody, ...extra } } : {}) };
}
