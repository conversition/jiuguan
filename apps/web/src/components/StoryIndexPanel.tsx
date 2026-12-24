import { useState, type Ref } from 'react';

export interface StoryBranchDetail {
  id: string;
  action: string;
  intent: string;
  risk: string;
  role?: 'deepen' | 'advance' | 'hook' | 'breathe' | 'main' | 'clue' | 'relation' | 'twist';
  anchor?: string;
  hint?: string;
}

const roleLabels: Record<NonNullable<StoryBranchDetail['role']>, string> = {
  deepen: '当下深化',
  advance: '明线推进',
  hook: '触机试探',
  breathe: '留白转场',
  main: '主线推进',
  clue: '追查暗线',
  relation: '人物博弈',
  twist: '破局变招',
};

export interface DirectorCue {
  cameraFocus: string;
  characterSubtext: string;
  pacingRule: 'hold' | 'nudge' | 'payoff' | 'transition';
  skillName: string | null;
}

export const pacingLabels = { hold: '保持', nudge: '推进', payoff: '兑现', transition: '转场' };
export interface StoryIndexClue {
  id: string;
  clue: string;
  status: 'open' | 'investigating' | 'resolved';
  firstRound: number;
  lastRound: number;
}

interface StoryIndexPanelProps {
  directorCue?: DirectorCue | null;
  clues?: readonly StoryIndexClue[];
  className?: string;
  content: string;
  branches: readonly string[];
  branchDetails?: readonly StoryBranchDetail[];
  round: number;
  loading: boolean;
  error: string;
  staleSourceRound: number | null;
  busy: boolean;
  onRefresh: () => void;
  onSelect: (branch: string) => void;
  onClose?: () => void;
  closeButtonRef?: Ref<HTMLButtonElement>;
}

function ClueLedger({ clues }: { clues: readonly StoryIndexClue[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="story-ledger" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>🔍 线索账本 <small>{clues.length}</small></summary>
      {!clues.length && <p>暂无记录</p>}
      {open && clues.map(item => <p key={item.id}>
        <small data-status={item.status} title={item.status}>
          {{open: '开放', investigating: '调查中', resolved: '已解决'}[item.status]} · R{item.lastRound}
        </small> {item.clue}
      </p>)}
    </details>
  );
}

export function StoryIndexPanel({
  className = '',
  content,
  branches,
  directorCue,
  clues = [],
  branchDetails = [],
  round,
  loading,
  error,
  staleSourceRound,
  busy: generating,
  onRefresh,
  onSelect,
  onClose,
  closeButtonRef,
}: StoryIndexPanelProps) {
  const busy = generating || loading;
  const empty = !content && branches.length === 0;
  return (
    <section
      className={`status-box story-box ${className}`.trim()}
      aria-label="剧情分支索引"
      aria-busy={loading}
    >
      <div className="status-head story-box__head">
        <span className="status-round">剧情分支索引</span>
        <span className="status-event">{round > 0 ? `R${round}` : '等待回合'}</span>
        <div className="story-box__actions">
          <button
            type="button"
            className="mini-btn"
            title="重新生成剧情索引（跳过缓存）"
            aria-label="重新生成剧情索引"
            onClick={onRefresh}
            disabled={busy || round < 1}
          >↻</button>
          {onClose && (
            <button
              ref={closeButtonRef}
              type="button"
              className="story-sheet__close"
              aria-label="关闭剧情索引"
              onClick={onClose}
            >×</button>
          )}
        </div>
      </div>
      {loading && empty && <p className="story-box__state" role="status">正在读取剧情索引…</p>}
      {error && (
        <div className="story-box__error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={onRefresh} disabled={busy}>重试</button>
        </div>
      )}
      {staleSourceRound !== null && (
        <div className="story-box__error" role="status">
          <span>本轮新索引暂不可用，当前展示 R{staleSourceRound} 的只读参考；请稍后重试。</span>
        </div>
      )}
      {!loading && !error && empty && (
        <p className="story-box__state">本轮暂时没有剧情索引，可点击刷新生成。</p>
      )}
      {directorCue && <details className="story-ledger">
        <summary>🎬 导演场记 <small>{pacingLabels[directorCue.pacingRule] ?? directorCue.pacingRule}</small></summary>
        <p>镜头 · {directorCue.cameraFocus}</p>
        <p>潜台词 · {directorCue.characterSubtext}</p>
        {directorCue.skillName && <p>战术 Skill · {directorCue.skillName}</p>}
      </details>}
      <ClueLedger clues={clues} />
      {content && <div className="story-index">{content}</div>}
      {branches.length > 0 && (
        <div className="story-branches">
          {branches.map((branch, index) => {
            const detail = branchDetails[index];
            const roleLabel = detail?.role && roleLabels[detail.role];
            const riskLabel = detail?.risk && ({ low: '低风险', medium: '中风险', high: '高风险' } as Record<string, string>)[detail.risk];
            return (
            <button
              key={`${index}-${branch}`}
              type="button"
              className="branch-btn"
              onClick={() => onSelect(branch)}
              disabled={busy || staleSourceRound !== null}
            >
              {(roleLabel || riskLabel || detail?.anchor) && <span className="branch-btn__meta">
                {roleLabel && <span className="branch-btn__role">{roleLabel}</span>}
                {riskLabel && <span className="branch-btn__risk">{riskLabel}</span>}
                {detail?.anchor && <span className="branch-btn__anchor">{detail.anchor}</span>}
              </span>}
              <span className="branch-btn__action">{branch}</span>
              {detail?.hint && <span className="branch-btn__hint">{detail.hint}</span>}
            </button>
          ); })}
        </div>
      )}
      <p className="story-hint">
        {staleSourceRound === null ? 'AI 生成 · 点击分支填入输入框' : '历史参考 · 已禁止选择，避免误写偏好'}
      </p>
    </section>
  );
}
