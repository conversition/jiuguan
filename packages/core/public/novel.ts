import { z } from 'zod';
import { castIndex, castMentions, nameKey } from './screenplay.ts';

export const NOVEL_ENTRY_LIMIT=800;

// The browser retains the source. Only the current slice and a short continuity hint travel.
export const MAX_NOVEL_BYTES = 8 * 1024 * 1024;
const LIMIT = 5200;

/** Identify the two loose JSON assets before uploading either. Server validation remains authoritative. */
export function identifyNovelPair(texts: string[]): { card: number; book: number } {
  if (texts.length !== 2) throw new Error('请同时选择一张角色卡和一本世界书');
  const files = texts.map(text => JSON.parse(text.replace(/^\uFEFF/, '')));
  const card = files.findIndex(file => file?.spec === 'chara_card_v3' && file.data?.name?.trim());
  const book = files.findIndex(file => file?.entries && typeof file.entries === 'object' && Object.keys(file.entries).length);
  if (card < 0 || book < 0 || card === book) throw new Error('需要一份 V3 角色卡和一份独立世界书 JSON');
  const item = files[card];
  if (item.data.character_book || item.data.first_mes || item.first_mes || item.data.alternate_greetings?.length
    || item.data.group_only_greetings?.length || item.data.mes_example || item.mes_example)
    throw new Error('此处仅接收无开场、无对话示例的分体版。其他卡请使用下方普通导入');
  return {card, book};
}
export function decodeNovel(bytes: Uint8Array): string {
  if (!bytes.length || bytes.length > MAX_NOVEL_BYTES) throw new Error('请选择 8 MiB 以内的非空 TXT');
  const bom = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : '';
  let text: string;
  try { text = new TextDecoder(bom || 'utf-8', { fatal: true }).decode(bytes); }
  catch {
    if (bom) throw new Error('UTF-16 文本不完整');
    text = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
  if (text.includes('\0')) throw new Error('请选择纯文本小说');
  return text;
}

export type NovelSlice = { text: string; from: number; to: number; chapter: string; context: string };
const heading = /^(?:第[\d零〇一二三四五六七八九十百千万两]{1,10}[卷章回节部幕]|(?:\d{1,5}|[一二三四五六七八九十百]{1,5})[.、．]\s*(?!\d)|序章|终章|尾声|番外|chapter\s+\d+\b).{0,45}$/iu;
export function sliceNovel(text: string): NovelSlice[] {
  const parts: NovelSlice[] = [];
  let chapter = '', buf = '', from = 0, to = 0;
  function flush() {
    if (!buf) return;
    const prev = parts.at(-1)?.text ?? '';
    parts.push({ text: buf, from, to, chapter, context: Array.from(prev).slice(-180).join('') });
    buf = '';
  }
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/u);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (heading.test(line)) {
      // Keep short title/epigraph material with the first scene.
      if (chapter || buf.length > 300) flush();
      chapter = line;
    }
    for (const block of line.match(/[\s\S]{1,2600}/gu)!) {
      if (buf.length + 1 + block.length > LIMIT) flush();
      if (!buf) from = i + 1;
      buf += (buf ? '\n' : '') + block;
      to = i + 1;
    }
  }
  flush();
  if (!parts.length) throw new Error('没有可读的正文');
  return parts;
}

const plain = (n: number) => z.string().trim().min(1).max(n).refine(
  s => !/[<>\u0000-\u001f]|\{\{|\}\}/u.test(s),
);
export const novelRequest = z.strictObject({
  text: z.string().trim().min(1).max(LIMIT), context: z.string().max(360),
  index: z.number().int().min(0).max(9999), focus: z.string().trim().max(260),
  origin: z.string().max(220),
});
export type NovelRequest = z.infer<typeof novelRequest>;
const triggerWord = z.string().min(1).max(32).refine(
  s => s === s.trim() && !/[|<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\{\{|\}\}|^\/.*\/[a-z]*$/iu.test(s),
  '触发词须为普通词，不能含 |、正则、控制字符或首尾空白',
);
const draftFact = z.strictObject({
  label: plain(50), keys: z.array(triggerWord).min(1).max(12),
  content: plain(NOVEL_ENTRY_LIMIT), scope: z.enum(['宪章', '起始', '条件', '幕后', '普通']),
  sceneTags: z.array(plain(24)).max(6).optional(),
  precondition: plain(160).optional(),
  evidence: z.string().trim().min(2).max(80),
});
const observation = draftFact.superRefine((fact, ctx) => {
  if (fact.scope !== '条件') return;
  if (!fact.sceneTags?.length)
    ctx.addIssue({ code: 'custom', path: ['sceneTags'], message: '条件条目至少需要一个场景标签' });
  if (!fact.precondition)
    ctx.addIssue({ code: 'custom', path: ['precondition'], message: '条件条目必须填写前提' });
});
const optionalDetail=(limit:number)=>z.preprocess(v=>v==null || typeof v==='string' && !v.trim()?undefined:v,plain(limit).optional());
const characters = z.array(z.strictObject({
  name:plain(60), aliases:z.array(plain(60)).max(24).optional(),
  visualTraits:optionalDetail(480), description:optionalDetail(360),
})).optional();
export const novelReading = z.strictObject({
  characters, situation: plain(220), cast: plain(360), facts: z.array(observation).min(1).max(12),
});
export type NovelReading = z.infer<typeof novelReading>;
export type NovelEntry = NovelReading['facts'][number] & { uid: number; source: number; chapter?: string };
export type NovelDraft = { characters?: NovelReading['characters']; title: string; situation: string; cast: string; entries: NovelEntry[] };

const editableFact = draftFact.extend({
  precondition:z.preprocess(value=>value==null || (typeof value==='string' && !value.trim()) ? undefined : value,draftFact.shape.precondition),
  sceneTags:z.preprocess(value=>Array.isArray(value) ? value.filter(tag=>typeof tag!=='string'||tag.trim()) : value??undefined,draftFact.shape.sceneTags),
});
const editableReading = novelReading.extend({facts:z.array(editableFact).min(1).max(12)});
// Editable drafts may have temporarily empty fields. Verify structure and provenance
// on restore, leaving the stricter publication checks to compileNovel.
const checkpoint = z.object({
  slices:z.array(z.object({text:z.string().min(1).max(LIMIT).refine(t=>!!t.trim()),chapter:z.string(),context:z.string().max(360),from:z.number().int(),to:z.number().int()})).min(1).max(10000),
  title:z.string(),focus:z.string().max(260),done:z.number().int().nonnegative(),tab:z.number().int().nonnegative(),
  readings:z.array(editableReading),
  draft:z.object({characters,title:z.string(),situation:z.string(),cast:z.string(),entries:z.array(z.object({
    uid:z.number().int(),source:z.number().int().nonnegative(),chapter:z.string().optional(),
    label:z.string(),content:z.string().max(NOVEL_ENTRY_LIMIT),keys:z.array(z.string()),scope:draftFact.shape.scope,
    evidence:z.string().trim().min(2).max(80),precondition:z.string().optional(),sceneTags:z.array(z.string()).optional(),
  })).min(1)}).optional(),
});
export function restoreNovelProgress(value:unknown) {
  const p=checkpoint.parse(value);
  const ids=new Set<number>();
  if(p.done!==p.readings.length || p.done>p.slices.length || p.tab>=p.slices.length ||
    p.readings.some((reading,i)=>reading.facts.some(f=>!p.slices[i]!.text.includes(f.evidence))) ||
    (p.draft && (p.done!==p.slices.length || p.draft.entries.some(e=>{
      if(e.uid<101||ids.has(e.uid)||!p.slices[e.source]?.text.includes(e.evidence)) return true;
      ids.add(e.uid);
      return false;
    })))) throw Error('小说草稿不完整');
  return p;
}
export function verifyReading(raw: unknown, source: string, editable=false): NovelReading {
  const result = (editable?editableReading:novelReading).parse(raw);
  if (result.facts.some(f => !source.includes(f.evidence))) throw new Error('novel-evidence-mismatch');
  return result;
}

// Do not collapse differing accounts or silently promote a later revelation.
export function novelDraft(title: string, readings: NovelReading[], slices: Pick<NovelSlice, 'chapter'>[] = []): NovelDraft {
  if (!readings.length) throw new Error('请先提取首片');
  const entries: NovelEntry[] = [];
  const seen = new Map<string, NovelEntry>();
  readings.forEach(({ facts }, source) => facts.forEach((fact, index) => {
    const scope = source > 0 && fact.scope === '起始' ? '幕后' : fact.scope;
    const key = JSON.stringify([scope, fact.label, fact.content, fact.precondition, fact.sceneTags ?? [],
      scope === '幕后' ? [source, fact.evidence] : null]);
    const found = seen.get(key);
    if (found) {
      found.keys = [...new Set([...found.keys, ...fact.keys])].slice(0, 12);
      return;
    }
    const entry = { ...fact, keys: [...new Set(fact.keys)], scope, uid: 101 + source * 12 + index, source,
      chapter: slices[source]?.chapter ?? '' };
    seen.set(key, entry);
    entries.push(entry);
  }));
  const people = new Map<string, NonNullable<NovelReading['characters']>[number]>();
  for (const reading of readings) for (const person of reading.characters ?? []) {
    const prior = people.get(nameKey(person.name));
    people.set(nameKey(person.name), prior ? {...prior,
      visualTraits:prior.visualTraits||person.visualTraits,description:prior.description||person.description,
      aliases:[...new Set([...(prior.aliases ?? []),...(person.aliases ?? [])])].slice(0,24)} : person);
  }
  return { title, ...(people.size ? {characters:[...people.values()]} : {}), situation: readings[0]!.situation, cast: readings[0]!.cast, entries };
}

function checked<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  const path = issue.path.map(p => typeof p === 'number' ? '[' + (p + 1) + ']' : '.' + String(p)).join('');
  throw new Error(where + path + ' 校验失败：' + issue.message);
}

// Index short exact matches and continuous excerpts once, across all slices.
function checkSpoilers(backstage: NovelEntry[], entries: NovelEntry[], title: string, situation: string, cast: string) {
  const privateSources = new Map<number, { chapter?: string; evidence?: string }>();
  if (!backstage.length) return privateSources;
  const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{Cf}]/gu, '');
  const fragments = new Map<number, Map<string, number>>();
  function remember(text: string, uid: number, window = 8) {
    const value = normalize(text);
    if (!value) return;
    const size = Math.min(window, value.length);
    let index = fragments.get(size);
    if (!index) {
      index = new Map();
      fragments.set(size, index);
    }
    for (let i = 0; i <= value.length - size; i++) index.set(value.slice(i, i + size), uid);
  }
  for (const entry of backstage) {
    // Index the chapter title without treating a shared chapter number as a secret.
    const chapter = (entry.chapter ?? '').replace(/^(?:第[\d零〇一二三四五六七八九十百千万两]+[卷章回节部幕]|chapter\s+\d+\b|\d+[.、．])/iu, '');
    for (const field of [entry.label, ...entry.keys, ...entry.sceneTags ?? [], entry.precondition ?? '', chapter]) {
      const text = field.normalize('NFKC').replace(/\p{Cf}/gu, '');
      const tokens = new Set(text.match(/[\p{Script=Han}a-z0-9]{2,}/giu));
      for (const part of text.match(/\p{Script=Han}{2,}|[a-z0-9]+(?:[_-][a-z0-9]+)*/giu) ?? []) tokens.add(part);
      for (const token of tokens) {
        const length = normalize(token).length;
        if (length < 2) continue;
        if (length < 4) remember(token, entry.uid);
        for (let size = 4; size <= Math.min(length, 8); size++) remember(token, entry.uid, size);
      }
    }
    remember(entry.content, entry.uid);
    // A two-character citation alone can be a shared name or location.
    if (normalize(entry.evidence).length >= 3) remember(entry.evidence, entry.uid);
    for (const field of [entry.content, entry.evidence]) {
      const text = field.normalize('NFKC').replace(/\p{Cf}/gu, '');
      for (const run of text.match(/\p{Script=Han}{4,}/gu) ?? []) remember(run, entry.uid, 4);
      for (const match of text.matchAll(/[「『“"《]([^」』”"》]{2,12})[」』”"》]/gu)) {
        if (normalize(match[1]!).length >= 2) remember(match[1]!, entry.uid);
      }
      // Look ahead so the 是 in 凶手是林舟 can also introduce the shorter name.
      for (const match of text.matchAll(/(?=(?:暗号|代号|口令|密码|密钥|真凶|凶手|身份|藏在|叫做|名为|叫|为|是)[:：\s]*([\p{Script=Han}A-Za-z0-9_-]{2,8}))/gu)) {
        if (normalize(match[1]!).length >= 2) remember(match[1]!, entry.uid);
      }
      // Recognize short codes without treating every English name as a secret.
      for (const token of text.match(/[a-z0-9]+(?:[_-][a-z0-9]+)*/giu) ?? []) {
        if (/^[A-Z0-9]{5,}$/.test(token) || (token.length >= 4 && /[a-z]/i.test(token) && /[\d_-]/.test(token)))
          remember(token, entry.uid);
      }
    }
  }
  function overlap(text: string): number | undefined {
    const value = normalize(text);
    for (const [size, index] of fragments) {
      for (let i = 0; i <= value.length - size; i++) {
        const uid = index.get(value.slice(i, i + size));
        if (uid !== undefined) return uid;
      }
    }
  }
  function check(field: string, text: string) {
    const uid = overlap(text);
    if (uid !== undefined) throw new Error(field + ' 与幕后条目 #' + uid + ' 存在剧透重叠，请修改公开字段');
  }
  check('作品名 title', title);
  check('初始处境 situation', situation);
  check('人物与动机 cast', cast);
  for (const entry of entries) {
    const prefix = '条目 #' + entry.uid + '.';
    check(prefix + 'label', entry.label);
    check(prefix + 'content', entry.content);
    entry.keys.forEach(key => check(prefix + 'keys', key));
    if (entry.precondition) check(prefix + 'precondition', entry.precondition);
    entry.sceneTags?.forEach(tag => check(prefix + 'sceneTags', tag));
    // Provenance can be withheld independently without changing the public rule.
    const chapter = entry.chapter ?? '';
    const hideChapter = overlap(chapter) !== undefined;
    const hideEvidence = overlap(entry.evidence) !== undefined;
    if (hideChapter || hideEvidence) privateSources.set(entry.uid, {
      ...(hideChapter && { chapter }),
      ...(hideEvidence && { evidence: entry.evidence }),
    });
  }
  return privateSources;
}

export function compileNovel(draft: NovelDraft, chunks?: readonly Pick<NovelSlice, 'text' | 'chapter'>[]) {
  const name = checked(plain(60), draft.title, '作品名 title');
  const scenario = checked(plain(220), draft.situation, '初始处境 situation');
  const personality = checked(plain(360), draft.cast, '人物与动机 cast');
  const direction = '第三人称限知群像，用户是场外编剧，无剧中化身。人物自主行动。首次指令从初始处境自由演绎，之后承接本局后果。编剧指令不入对白，旁白不称读者为你，不追问路线。';
  const base = { name, description: direction + '\n初始处境：' + scenario, personality, scenario,
    first_mes: '', mes_example: '', tags: ['小说改编', '第三人称'] };
  const backstage: NovelEntry[] = [];
  const visible: NovelEntry[] = [];
  const ids = new Set<number>();
  for (const {uid, source, chapter = '', ...entry} of draft.entries) {
    const where = '条目 #' + uid;
    if (!Number.isSafeInteger(uid) || uid < 101 || ids.has(uid)) throw new Error(where + ' 编号无效或冲突');
    ids.add(uid);
    if (!Number.isSafeInteger(source) || source < 0) throw new Error(where + ' source 必须是非负安全整数');
    const chunk = chunks?.[source];
    if (chunks && !chunk) throw new Error(where + ' source 未指向有效原文分片');
    if (source > 0 && entry.scope === '起始') throw new Error(where + ' 来自后续片段，不能设为起始');
    if (entry.scope === '宪章' || entry.scope === '起始' || entry.scope === '普通') {
      delete entry.sceneTags;
      delete entry.precondition;
    }
    const fact = checked(observation, entry, where);
    if (chunk && !chunk.text.includes(fact.evidence)) throw new Error(where + ' evidence 与原文分片不匹配');
    const item = { ...fact, uid, source, chapter: chunk?.chapter ?? chapter };
    if (fact.scope === '幕后') {
      backstage.push({ ...item, sceneTags: fact.sceneTags ?? [] });
      continue;
    }
    visible.push(item);
  }
  const privateSources = checkSpoilers(backstage, visible, name, scenario, personality);
  const card = { spec: 'chara_card_v3', spec_version: '3.0', ...base, data: { ...base, creator_notes: '无预写开场，配套独立世界书。',
    alternate_greetings: [], group_only_greetings: [], system_prompt: '', post_history_instructions: '',
    creator: '', character_version: '1.0', extensions: { jiuguanBackstage: backstage,
      ...(privateSources.size && { jiuguanBackstageSources: Object.fromEntries(privateSources) }),
    } } };
  const rows: Record<number, {uid:number;comment:string;content:string;key:string[];constant:boolean;order:number;[key:string]:unknown}> = {};
  const put = (uid: number, comment: string, content: string, key: string[], item?: NovelEntry) => {
    const withheld = privateSources.get(uid);
    const law = item?.scope === '宪章';
    rows[uid] = { uid, comment, content, key, keysecondary: [], constant: law || !key.length, selective: false,
      ...(item && { extensions: {
        ...(law && { jiuguanTier: 'law' }),
        jiuguanSource: item.source,
        ...(withheld?.chapter === undefined && { jiuguanChapter: item.chapter }),
        ...(withheld?.evidence === undefined && { jiuguanEvidence: item.evidence }),
      } }),
      use_regex: false, position: 0, order: law ? 10 : key.length ? 100 : 500, disable: false, probability: 100,
      useProbability: false, excludeRecursion: true, preventRecursion: true, matchWholeWords: false };
  };
  put(1, '人物动机', personality, []);
  put(2, '本局因果', '只把本局实际发生的事写成经历。传闻与亲见分开，谁不知道就不能替谁揭底。条件不成立就放过该机会。', []);
  for (const fact of visible) {
    let prefix = '';
    if (fact.scope === '起始') prefix = '初始资料，服从本局变化。';
    if (fact.scope === '条件') {
      prefix = '仅当前提在本局成立时可用。';
      if (fact.precondition) prefix += '【前提：' + fact.precondition + '】';
      if (fact.sceneTags?.length) prefix += '【场景：' + fact.sceneTags.join('、') + '】';
    }
    put(fact.uid, fact.label, prefix + fact.content, [...new Set(fact.keys)], fact);
  }
  return { card, book: { name: name + ' · 世界书', extensions: { jiuguanRole: 'story-sovereign' }, entries: rows }, backstage };
}

export function compileCharacterCard(draft:NovelDraft, slices:readonly Pick<NovelSlice,'text'|'chapter'>[], characterName:string) {
  const people=characters.parse(draft.characters)??[];
  const person=people.find(p=>p.name===characterName.trim());
  if(!person)throw Error('请选择已提取的人物');
  const {name,aliases=[],visualTraits=''}=person;
  if([name,...aliases].some(label=>/[|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|^\/.*\/[a-z]*$/iu.test(label)))
    throw Error('人物和别名须为普通词，不能包含正则或控制字符');
  const owners=castIndex([],people);
  const unique=new Map<string,string>();
  for(const label of [name,...aliases]){
    const key=nameKey(label);
    if(owners.get(key)===name && !unique.has(key))unique.set(key,label);
  }
  if(!unique.has(nameKey(name)))throw Error('人物名称与其他角色冲突，请先核对别名');
  const names=[...unique.values()];
  const mentions=castMentions(owners);
  const relevant=new Set(draft.entries.filter(e=>e.keys.some(k=>owners.get(nameKey(k))===name)||mentions(e.label).has(name)||mentions(e.content).has(name)));
  const description=person.description || name;
  const focused={...draft,title:name,cast:description};
  // Check private evidence against the public fields before narrowing the book.
  const {book,card,backstage}=compileNovel({...focused,entries:draft.entries.filter(e=>e.scope==='幕后'||relevant.has(e))},slices);
  checkSpoilers(backstage,[],name,visualTraits,names.join('、'));
  const relevantIds=new Set([...relevant].map(e=>e.uid));
  card.data.extensions.jiuguanBackstage=backstage.filter(e=>relevantIds.has(e.uid));
  const entries=Object.values(book.entries).filter(e=>e.uid!==2).map(e=>({
    ...e,id:e.uid,key:e.uid===1?names:e.key,keys:e.uid===1?names:e.key,enabled:true,insertion_order:e.order,
    position:'before_char' as const,use_regex:false,
    extensions:e.extensions ?? {},
  }));
  const data={...card.data,description,creator_notes:'小说改编 · 单人角色卡',
    extensions:{...card.data.extensions,jiuguanMedia:{visualTraits},aliases:names.slice(1)},
    character_book:{...book,entries}};
  return {...card,description,data};
}

/** Only editable public fields belong in a session module. No source excerpts,
 * private extension data, generated IDs or activation/generation controls. */
export function characterModuleDraft(card:ReturnType<typeof compileCharacterCard>){
  const {aliases,jiuguanMedia}=card.data.extensions;
  return {name:card.name,aliases,visualTraits:jiuguanMedia.visualTraits,
    entries:card.data.character_book.entries.map(({comment,content,keys,constant},index)=>({
      comment,content,keys,constant:index!==0 && constant,
    }))};
}
