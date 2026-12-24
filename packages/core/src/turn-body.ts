export type Tail = 'summary' | 'comment';
export interface BodyRule {
  mode: 'auto' | 'manual' | 'off';
  tag: string;
  tails: Tail[];
  copilot: boolean;
}
export interface BodyEvidence {
  preset: string;
  inferred: string;
  source: 'preset' | 'history' | 'none';
  matches: number;
  samples: number;
  tails: Tail[];
}
export interface BodySettings extends BodyEvidence {
  summaryHeadings: string[];
  summaryRequired: boolean;
  supported: boolean;
  rule: BodyRule;
}
export const tailNames: Tail[] = ['summary', 'comment'];
const known = ['game', 'story', '正文', 'narrative', 'prose', 'fiction', 'scene', 'maintext'];
// Only literal tag names enter the scanner. Never compile imported/user regex.
function validTag(tag: string): boolean {
  return /^[a-z\p{Script=Han}][a-z0-9_\p{Script=Han}-]{0,31}$/u.test(tag)
    && !/^(?:think.*|analysis|reasoning|thought|summary|comment|details|options|background|updatevariable|era_data|script|style|html|system|tool.*|report.*|os|state|plan|游戏状态|思考.*|总结)$/u.test(tag);
}
export function validBodyRule(value: unknown): value is BodyRule {
  const r = value as BodyRule;
  return !!r && ['auto','manual','off'].includes(r.mode) && typeof r.copilot === 'boolean'
    && typeof r.tag === 'string' && (validTag(r.tag) || (r.mode !== 'manual' && r.tag === ''))
    && Array.isArray(r.tails) && r.tails.length <= 2 && new Set(r.tails).size === r.tails.length
    && r.tails.every(t => tailNames.includes(t));
}

export function summaryHeadings(blocks: string[]): string[] {
  // Read only short, literal section names. Never forward preset instructions.
  const block = blocks.find(b => /<summary>/iu.test(b) && /<\/summary>/iu.test(b) && !/<details\b/iu.test(b));
  return [...(block ?? '').matchAll(/^\s*[-*]?\s*【([\p{L}\d、与 ]{1,20})】\s*[：:]/gmu)]
    .slice(0, 8).map(match => match[1]!);
}

export function inferBody(preset: string, blocks: string[], history: string[]): BodyEvidence {
  const template = blocks.join('\n').toLowerCase().replace(/<details\b[^>]*>[\s\S]*?<\/details>/gu, '');
  const paired = (tag: string) => template.includes('<' + tag + '>') && template.includes('</' + tag + '>');
  const custom = blocks.filter(b => /正文|主叙事|main (?:story|text)/iu.test(b))
    .flatMap(b => [...b.toLowerCase().matchAll(/<([\p{L}\d_-]+)>/gu)].map(m => m[1]!))
    .filter(tag => validTag(tag) && paired(tag));
  const declared = known.filter(paired);
  if (!declared.length && new Set(custom).size === 1) declared.push(custom[0]!);
  const observed = history.map(text => {
    const tag = /^<([\p{L}\d_-]+)>/u.exec(text.trimStart().toLowerCase())?.[1];
    if (!tag || !validTag(tag) || !(known.includes(tag) || paired(tag) || /^(?:story|narrative|prose|正文)[-_]/u.test(tag))) return;
    const part = splitBody(text, tag);
    return part?.closed ? part : undefined;
  });
  const repeated = observed[0]?.tag;
  const count = (tag: string) => observed.filter(row => row?.tag === tag).length;
  const stable = repeated && count(repeated) >= Math.max(2, Math.ceil(history.length * 2 / 3)) ? repeated : '';
  const inferred = declared.length === 1 ? declared[0]! : stable;
  const matches = inferred ? count(inferred) : 0;
  const tails = tailNames.filter(key => paired(key) || (matches >= 2 &&
    observed.filter(row => row?.tag === inferred && row.fields[key]).length >= Math.ceil(matches * 2 / 3)));
  return { preset, inferred, source: !inferred ? 'none' : declared.length === 1 ? 'preset' : 'history',
    matches, samples: history.length, tails };
}

export function splitBody(text: string, tag: string) {
  const raw = text.trim();
  if (!validTag(tag)) return;
  const lower = raw.toLowerCase();
  const open = '<' + tag + '>', close = '</' + tag + '>';
  if (!lower.startsWith(open) || lower.indexOf(open, open.length) >= 0) return;
  // Use offsets from raw, since case folding can change the length of Unicode text.
  const end = raw.search(new RegExp(close, 'iu'));
  const closed = end >= 0;
  let block = closed ? raw.slice(0, end + close.length) : raw;
  const cut = block.lastIndexOf('<');
  if (!closed && cut > 0 && close.startsWith(block.slice(cut).toLowerCase())) block = block.slice(0, cut);
  const body = block.slice(open.length, closed ? end : undefined);
  if (!body.replace(/<[^>]*>/gu, '').match(/[\p{L}\d]/u) || /<\/?(?:summary|comment)>/iu.test(body)) return;
  let rest = closed ? raw.slice(block.length).trim() : '';
  const fields: Partial<Record<Tail,string>> = {};
  const extras: string[] = [];
  let broken: Tail | undefined;
  while (rest) {
    const name = /^<(summary|comment)>/iu.exec(rest)?.[1]?.toLowerCase() as Tail | undefined;
    if (!name || fields[name]) {
      if (tailNames.some(key => ('<' + key + '>').startsWith(rest.toLowerCase()))) break;
      const aux = /^<([a-z\p{Script=Han}][a-z0-9_\p{Script=Han}-]{0,31})(?:\s[^>]*)?>/iu.exec(rest);
      const auxTag = aux?.[1]?.toLowerCase();
      if (auxTag && auxTag !== tag.toLowerCase() && !tailNames.includes(auxTag as Tail)) {
        const auxClose = '</' + auxTag + '>';
        const auxEnd = rest.search(new RegExp(auxClose, 'iu'));
        if (auxEnd >= 0) {
          const auxSize = auxEnd + auxClose.length;
          const auxInner = rest.slice(aux![0].length, auxEnd);
          if (!new RegExp(`</?(?:summary|comment|${tag})>`, 'iu').test(auxInner)) {
            extras.push(rest.slice(0, auxSize));
            rest = rest.slice(auxSize).trim();
            continue;
          }
        }
      }
      return;
    }
    const last = rest.search(new RegExp('</' + name + '>', 'iu'));
    const value = rest.slice(name.length + 2, last < 0 ? undefined : last);
    if (/<\/?(?:summary|comment)>/iu.test(value)) return;
    if (last < 0) { broken = name; break; }
    const size = last + name.length + 3;
    if (value.trim()) fields[name] = rest.slice(0,size);
    rest = rest.slice(size).trim();
  }
  return { tag, body, block, closed, fields, extras, broken };
}
export function inspectBody(text: string, settings: BodySettings) {
  const { rule } = settings;
  if (!settings.supported || rule.mode === 'off') return;
  const tag = rule.mode === 'manual' ? rule.tag : settings.inferred || 'game';
  const part = splitBody(text, tag);
  if (!part) return;
  const tails = rule.mode === 'manual' ? rule.tails : settings.tails;
  const missing = tailNames.filter(name => !part.fields[name] &&
    (tails.includes(name) || (rule.mode === 'auto' && part.broken === name)));
  return { ...part, missing };
}
export function emptyBody(text: string, settings: BodySettings): boolean {
  if (!settings.supported || settings.rule.mode === 'off') return false;
  const tag = settings.rule.mode === 'manual' ? settings.rule.tag : settings.inferred || 'game';
  const value = text.trim().toLowerCase();
  if (!value.startsWith('<' + tag + '>')) return false;
  return !value.slice(tag.length + 2).split('</' + tag + '>')[0]!.split(/<(?:summary|comment)>/u)[0]!.trim();
}
export type BodyParts = NonNullable<ReturnType<typeof inspectBody>>;
