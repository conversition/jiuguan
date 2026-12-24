import React from 'react';

type TurnBarKey = 'main' | 'personal' | 'accident' | 'erotic';
export interface WorldEcho {
  round: number;
  barsDelta?: Partial<Record<TurnBarKey, number>>;
  newClues: string[];
  resolvedClues: string[];
  shadowActive?: boolean;
}

export function WorldEchoBar({ echo, round, committed, busy }: {
  echo?: WorldEcho;
  round: number;
  committed: boolean;
  busy: boolean;
}) {
  if (!echo || !committed || busy || echo.round !== round) return null;
  const labels: Record<TurnBarKey, string> = { main: '主线', personal: '关系', accident: '意外', erotic: '情欲' };
  const bars = (['main', 'personal', 'accident', 'erotic'] as const)
    .filter((key) => (echo.barsDelta?.[key] ?? 0) !== 0);
  if (!bars.length && !echo.newClues.length && !echo.resolvedClues.length && !echo.shadowActive) return null;
  return (
    <div className="world-echo" aria-label="世界动态回响">
      {bars.map((key) => {
        const delta = echo.barsDelta![key]!;
        return <span key={key}>{labels[key]} {delta > 0 ? '+' : ''}{delta}</span>;
      })}
      {echo.newClues.map((clue, index) => <span key={`new:${index}`}>新线索：{clue}</span>)}
      {echo.resolvedClues.map((clue, index) => <span key={`resolved:${index}`}>线索解决：{clue}</span>)}
      {echo.shadowActive && <span>暗线涌动</span>}
    </div>
  );
}
