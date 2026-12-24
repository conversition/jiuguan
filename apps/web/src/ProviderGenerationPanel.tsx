import { useEffect, useState, type FormEvent } from 'react';
import {
  GENERATION_NUMERIC_FIELDS, THINKING_EFFORTS, parseModelGenerationParameters,
  type GenerationNumericField, type ModelGenerationParameters,
} from '../../../packages/core/public/model-generation-settings.ts';
import { authFetch } from './authClient.ts';
import { responseJson } from './revisionApi.ts';

type Field = keyof ModelGenerationParameters;
type Draft = Partial<Record<Field, string>>;
const numericFields = Object.keys(GENERATION_NUMERIC_FIELDS) as GenerationNumericField[];
const extensionFields: ReadonlySet<Field> = new Set(['top_k', 'top_a', 'min_p', 'repetition_penalty']);
const effortLabels = { none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高',
  xhigh: '极高', max: '最大', ultra: 'Ultra' } as const;

interface GenerationPreview {
  routeId: string;
  providerId: string;
  model: string;
  presetName: string | null;
  preset: ModelGenerationParameters;
  applied: ModelGenerationParameters;
  settings: { usePreset: boolean; sendExtensions: boolean; overrides: ModelGenerationParameters };
  extended: boolean;
  thinkingAvailable: boolean;
}

function overrideDraft(parameters: ModelGenerationParameters): Draft {
  return Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key, String(value)]));
}

export function ProviderGenerationPanel({ sessionId }: { sessionId?: string | null }) {
  const [target, setTarget] = useState<'main' | 'standby'>('main');
  const [preview, setPreview] = useState<GenerationPreview | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [usePreset, setUsePreset] = useState(true);
  const [sendExtensions, setSendExtensions] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const query = new URLSearchParams({ target });
  if (sessionId) query.set('sessionId', sessionId);
  const endpoint = '/api/provider/generation?' + query.toString();
  const accept = (value: GenerationPreview) => {
    setPreview(value);
    setDraft(overrideDraft(value.settings.overrides));
    setUsePreset(value.settings.usePreset);
    setSendExtensions(value.settings.sendExtensions);
  };

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setPreview(null);
    setError('');
    setNotice('');
    void authFetch(endpoint, { signal: controller.signal }).then(res => responseJson<GenerationPreview>(res))
      .then(value => { if (!controller.signal.aborted) accept(value); })
      .catch(reason => { if (!controller.signal.aborted) setError((reason as Error).message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [endpoint]);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!preview || saving) return;
    setError('');
    setNotice('');
    setSaving(true);
    try {
      const values = Object.fromEntries(Object.entries(draft).filter(([, value]) => value.trim())
        .map(([key, value]) => [key, key === 'reasoning_effort' ? value : Number(value)]));
      let overrides: ModelGenerationParameters;
      try { overrides = parseModelGenerationParameters(values, true); }
      catch { throw new Error('请检查生成参数的格式与范围。'); }
      const res = await authFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ routeId: preview.routeId, settings: { usePreset, sendExtensions, overrides } }),
      });
      accept(await responseJson<GenerationPreview>(res));
      setNotice('已保存，下轮正文生效。');
    } catch (reason) { setError((reason as Error).message); }
    finally { setSaving(false); }
  };

  const valuesFor = (key: Field) => {
    const preset = preview?.preset[key];
    const applied = preview?.applied[key];
    return <small>预设 {preset ?? '—'} · 发送 {applied ?? '—'}</small>;
  };

  return (
    <section className="console-section provider-generation" aria-labelledby="provider-generation-heading">
      <div className="console-bar">
        <h3 id="provider-generation-heading">模型生成参数</h3>
        <select aria-label="生成参数对应的模型" value={target} disabled={saving}
          onChange={event => setTarget(event.target.value === 'standby' ? 'standby' : 'main')}>
          <option value="main">主对话模型</option>
          <option value="standby">备用正文模型</option>
        </select>
      </div>
      {loading && <p role="status">正在读取生成参数…</p>}
      {preview && (
        <form onSubmit={save} className="provider-form">
          <p className="console-meta">{preview.model} · {preview.presetName ? `会话预设 ${preview.presetName}` : '当前未选会话预设'}</p>
          <label><input type="checkbox" checked={usePreset} disabled={saving} onChange={event => setUsePreset(event.target.checked)} /> 采用会话预设的生成参数</label>
          {preview.extended && <label><input type="checkbox" checked={sendExtensions} disabled={saving}
            onChange={event => setSendExtensions(event.target.checked)} /> 当前中转支持扩展参数（Top K、Min P、Top A、重复惩罚和预设思考强度）</label>}
          <p className="console-meta">手动值优先。留空使用预设或默认值。「发送」列显示保存后的请求值。</p>
          <div className="provider-generation__fields">
            {numericFields.map(key => {
              const field = GENERATION_NUMERIC_FIELDS[key];
              const disabled = extensionFields.has(key) ? !preview.extended || !sendExtensions
                : key !== 'temperature' && !preview.extended && !preview.thinkingAvailable
                  && preview.providerId !== 'builtin.openai' && preview.providerId !== 'builtin.deepseek';
              return <label key={key}>
                <span>{field.label}</span>
                <input type="number" min={field.min} max={field.max} step={field.step === 1 ? 1 : 'any'}
                  aria-label={field.label} value={draft[key] ?? ''} placeholder="自动"
                  disabled={saving || disabled} onChange={event => setDraft(prev => ({ ...prev, [key]: event.target.value }))} />
                {valuesFor(key)}
              </label>;
            })}
            <label>
              <span>思考强度</span>
              <select aria-label="思考强度" value={draft.reasoning_effort ?? ''} disabled={saving || !preview.thinkingAvailable}
                onChange={event => setDraft(prev => ({ ...prev, reasoning_effort: event.target.value }))}>
                <option value="">自动</option>
                {THINKING_EFFORTS.map(effort => <option key={effort} value={effort}>{effortLabels[effort]}</option>)}
              </select>
              {valuesFor('reasoning_effort')}
            </label>
          </div>
          <div className="console-bar">
            <button type="submit" disabled={saving}>{saving ? '保存中…' : '保存生成参数'}</button>
            <button type="button" disabled={saving} onClick={() => setDraft({})}>
              清空手动值
            </button>
            {notice && <span className="ok" role="status">{notice}</span>}
          </div>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
