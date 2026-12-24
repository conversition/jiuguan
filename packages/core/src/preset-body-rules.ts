/** Recognize the Meowssiah export's stable script IDs. The imported HTML and JS stay in the asset. */
const BACKGROUND = '5f2f5e89-90cb-424c-868d-bf1c4036260c';
const INNER_VOICE = '1eefb207-caf1-4c93-a5ee-bad981180bda';
const PANEL = 'f354ff7a-88a2-47cf-a07a-0c7f212fb1b5';
const TRIM_SUMMARY = '1c7de08e-90f5-4b98-b104-003aa6b6ed69';

export interface PresetBodyRules {
  readonly background: boolean;
  readonly innerVoice: boolean;
  readonly panel: boolean;
  readonly summaryDepth?: Readonly<{ min: number; max: number }>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function readPresetBodyRules(preset: unknown): PresetBodyRules | null {
  const scripts = record(record(preset)?.extensions)?.regex_scripts;
  if (!Array.isArray(scripts)) return null;
  const enabled = scripts.map(record).filter(script => script && script.disabled !== true
    && Array.isArray(script.placement) && script.placement.includes(2));
  const display = (id: string) => enabled.some(script => script?.id === id && script.markdownOnly === true);
  const background = display(BACKGROUND);
  const innerVoice = display(INNER_VOICE);
  const panel = display(PANEL);
  const summary = enabled.find(script => script?.id === TRIM_SUMMARY && script.promptOnly === true);
  if (!background && !innerVoice && !panel && !summary) return null;
  return { background, innerVoice, panel, ...(summary ? { summaryDepth: {
    min: Number.isSafeInteger(summary.minDepth) ? Math.max(0, summary.minDepth as number) : 0,
    max: Number.isSafeInteger(summary.maxDepth) && (summary.maxDepth as number) >= 0
      ? summary.maxDepth as number : Number.MAX_SAFE_INTEGER,
  } } : {}) };
}

// Existing folds, standalone HTML documents, and fenced examples are opaque. A paired block
// needs the same closing tag and stops at another opening tag of its own kind.
const fence = '```';
const PROTECTED = String.raw`(?:^ {0,3}${fence}[^\r\n]*(?:\r?\n|$)[\s\S]*?(?:^ {0,3}${fence}[ \t]*(?=\r?$)|(?![\s\S]))|<details\b[^>]*>[\s\S]*?<\/details\s*>|<html\b[^>]*>[\s\S]*?<\/html\s*>)`;
const bodyBlock = () => new RegExp(`${PROTECTED}|<(background|thought|os|options|summary|comment)(?:\\s+[^<>]*)?>((?:(?!<\\1(?=\\s|>))[\\s\\S])*?)<\\/\\1\\s*>`, 'gim');
const headings: Record<string, string> = {
  background: '背景剧情', thought: '内心', os: '内心', options: '行动选项', summary: '小总结', comment: '评论',
};

function details(title: string, body: string): string {
  const safe = body.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\r?\n/g, '<br>');
  return `\n\n\`\`\`html\n<details><summary>${title}</summary><div>${safe}</div></details>\n\`\`\`\n\n`;
}

export function applyPresetBodyDisplay(text: string, rules: PresetBodyRules, streaming = false,
  protect: (html: string) => string = html => html): string {
  return text.replace(bodyBlock(), (full, tag: string | undefined, body: string | undefined) => {
    if (!tag || body === undefined) return full;
    const kind = tag.toLowerCase();
    const enabled = kind === 'background' ? rules.background : kind === 'thought' || kind === 'os' ? rules.innerVoice : rules.panel;
    if (!enabled) return full;
    return streaming ? body : protect(details(headings[kind]!, body));
  });
}

/** The old regex double-escaped its classes. Only a real standalone summary can replace old prompt text. */
export function trimPresetHistorySummary(text: string, rules: PresetBodyRules, depth: number): string {
  const bounds = rules.summaryDepth;
  if (!bounds || depth < bounds.min || depth > bounds.max) return text;
  const summaries = [...text.matchAll(bodyBlock())].filter(match => match[1]?.toLowerCase() === 'summary' && match[2]?.trim());
  return summaries.length === 1 ? `<summary>\n${summaries[0]![2]!.trim()}\n</summary>` : text;
}
