import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { inspectBody, tailNames, validBodyRule, type BodyRule, type BodySettings } from '../../../packages/core/public/turn-body.ts';

interface Snapshot {
  settings: BodySettings;
  candidate?: { runId: string; round: number; prose: string };
}
const labels = { summary: '小总结', comment: '留言' };

export function BodyRuleMenu({ sessionId, busy, api, sample, recover }: {
  sessionId: string;
  busy: boolean;
  api: <T>(path: string, opts?: RequestInit, timeout?: number) => Promise<T>;
  sample: string;
  recover: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [draft, setDraft] = useState<BodyRule>();
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const load = async (rule?: BodyRule) => {
    setPending(true);
    setNote('');
    if (!rule) { setSnapshot(undefined); setDraft(undefined); }
    try {
      const data = await api<Snapshot>('/api/session/' + encodeURIComponent(sessionId) + '/body-rule',
        rule ? { method: 'POST', body: JSON.stringify(rule) } : undefined, 12000);
      setSnapshot(data);
      setDraft(data.settings.rule);
      if (rule) setNote('已保存到本会话的当前预设。');
    } catch { setNote(rule ? '保存失败，请等待当前回合结束再试。' : '读取失败，请确认酒馆服务已更新并重新打开。'); }
    finally { setPending(false); }
  };
  const settings = snapshot?.settings;
  const candidate = snapshot?.candidate;
  const dirty = draft && JSON.stringify(draft) !== JSON.stringify(settings?.rule);
  const part = draft && settings && validBodyRule(draft)
    ? inspectBody(candidate?.prose ?? sample, { ...settings, rule: draft }) : undefined;
  const tag = draft?.mode === 'manual' ? draft.tag : settings?.inferred || 'game';
  return <>
    <button type="button" className="character-workshop-entry" disabled={!sessionId || pending}
      onClick={() => { dialog.current?.showModal(); void load(); }}>正文判断</button>
    {createPortal(<dialog ref={dialog} className="body-rule-menu" aria-label="正文判断">
      <header><strong>正文判断</strong><button type="button" onClick={() => dialog.current?.close()}>关闭</button></header>
      {settings && draft && <>
        <p>{settings.preset} · 仅本会话生效</p>
        <section>
          <strong>{settings.source === 'none' ? '格式待确认，仅识别明确的 <game>' :
            (settings.source === 'preset' ? '预设指定' : '历史推断') + ' <' + settings.inferred + '>'}</strong>
          <div>最近 {settings.samples} 条已提交回复中有 {settings.matches} 条匹配
            {settings.tails.length ? ' · 常见附加段为' + settings.tails.map(t => labels[t]).join('、') : ''}</div>
          {!!settings.summaryHeadings.length && <small>总结栏目 · {settings.summaryHeadings.join('、')}</small>}
        </section>
        {!settings.supported ? <p>当前为结构化回合，仍需完整的回合数据。高效模式可使用以下规则。</p> : null}
        <label>判断方式
          <select value={draft.mode} onChange={e => {
            const mode = e.target.value as BodyRule['mode'];
            setDraft({ ...draft, mode, ...(mode === 'manual' && !draft.tag ?
              { tag: settings.inferred || 'game', tails: settings.tails } : {}) });
          }}>
            <option value="auto">自动识别</option><option value="manual">手动指定</option><option value="off">关闭，沿用旧流程</option>
          </select>
        </label>
        {draft.mode === 'manual' && <>
          <label>正文标签名<input type="text" maxLength={32} placeholder="game" value={draft.tag}
            onChange={e => setDraft({ ...draft, tag: e.target.value.trim().toLowerCase() })} /></label>
          <div>需要补齐的附加段</div>
          {tailNames.map(key => <label key={key}><input type="checkbox" checked={draft.tails.includes(key)}
            onChange={e => setDraft({ ...draft, tails: e.target.checked ? [...draft.tails, key] : draft.tails.filter(t => t !== key) })} />
            {labels[key]} &lt;{key}&gt;</label>)}
        </>}
        {draft.mode !== 'off' && <>
          <label><input type="checkbox" checked={draft.copilot} onChange={e => setDraft({ ...draft, copilot: e.target.checked })} />
            缺段时允许极速副驾驶补写一次</label>
          <small>识别和试判不调用模型。正文闭合后保持原文，即使附加段补写失败也保留正文。未闭合时只续写末尾，不能完成就留作候选。此开关只管理已识别的正文。</small>
          <section aria-live="polite">
            <strong>{candidate ? '第 ' + candidate.round + ' 轮候选' : '最近回复'} · 本地试判</strong>
            {!validBodyRule(draft) ? <div>请输入标签名，如 game，不含尖括号、空格或正则表达式。</div>
              : part ? <div>&lt;{tag}&gt; {part.closed ? '正文完整' : '正文未闭合'} · {part.body.trim().length} 字
                {part.missing.length ? ' · 缺' + part.missing.map(k => labels[k]).join('、') : ' · 无待补附加段'}</div>
              : <div>没有可确认的正文边界</div>}
            {candidate && <details><summary>查看未提交的候选正文</summary><pre>{candidate.prose}</pre></details>}
          </section>
          {candidate && part && <>
            <small>使用失败轮的原输入和分支提交，不重发主请求。当前草稿保留。{draft.copilot && (!part.closed || part.missing.length > 0) ? '会把已收到的正文交给副驾驶。' : ''}</small>
            <button type="button" disabled={busy || pending || dirty || (!part.closed && !draft.copilot)}
              onClick={() => { dialog.current?.close(); recover(candidate.runId); }}>
              {dirty ? '请先保存规则' : !part.closed ? '续写并提交候选' : draft.copilot && part.missing.length ? '只补附加段并提交' : '保留正文并提交'}</button>
          </>}
        </>}
        <footer><button type="button" onClick={() => setDraft({ mode:'auto', tag:'', tails:[], copilot:true })}>恢复自动</button>
          <button className="save" type="button" disabled={pending || busy || !validBodyRule(draft)} onClick={() => void load(draft)}>保存规则</button></footer>
      </>}
      <div role="status">{pending ? '处理中…' : note}</div>
    </dialog>, document.body)}
  </>;
}
