import { z } from 'zod';

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@#-]{0,239}$/u);
const text = (max: number) => z.string().trim().min(1).max(max);
const refs = z.array(token).max(32);
const condition = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('location-is'), ref: token, value: text(256) }).strict(),
  z.object({ kind: z.literal('character-present'), ref: token, value: text(256) }).strict(),
  z.object({ kind: z.literal('event-confirmed'), ref: token, value: text(256) }).strict(),
  z.object({ kind: z.literal('after-round'), ref: token, value: z.number().int().nonnegative().max(1_000_000) }).strict(),
]);
const candidateSchema = z.object({
  name: text(128), aliases: z.array(text(128)).max(8),
  profile: z.array(z.object({ field: z.enum(['identity', 'appearance', 'personality', 'background', 'skills', 'goals', 'speechStyle']),
    value: text(4000), origin: z.enum(['extracted', 'authored']), evidenceRefs: refs }).strict()).max(24),
  relationships: z.array(z.object({ targetCharacterId: token, description: text(2000),
    status: z.enum(['established', 'proposed']), evidenceRefs: refs }).strict()).max(12),
  lore: z.object({ title: text(512), keywords: z.array(text(200)).min(1).max(32), content: text(16000) }).strict(),
  introduction: z.object({ hook: text(2000), motivation: text(2000), conditions: z.array(condition).max(8),
    knownRefs: refs, withheldRefs: refs }).strict(),
}).strict();
export type CharacterLearningCandidate = z.infer<typeof candidateSchema>;
export type CandidateValidationResult =
  | { status: 'valid'; candidate: CharacterLearningCandidate }
  | { status: 'invalid'; reason: 'json-invalid' | 'schema-invalid' | 'source-invalid' | 'identity-invalid' | 'character-not-found' };

/** Validates a saved response against host-authorized refs; grants no publication authority. */
export function validateCharacterLearningCandidate(input: {
  text: string; allowedRefs: readonly string[]; allowedCharacterIds: readonly string[];
}): CandidateValidationResult {
  if (typeof input.text !== 'string' || Buffer.byteLength(input.text, 'utf8') > 2_000_000) return { status: 'invalid', reason: 'json-invalid' };
  let raw: unknown;
  try { raw = JSON.parse(input.text); } catch { return { status: 'invalid', reason: 'json-invalid' }; }
  const result = candidateSchema.safeParse(raw);
  if (!result.success) return { status: 'invalid', reason: 'schema-invalid' };
  const c = result.data, allowed = new Set(input.allowedRefs), ids = new Set(input.allowedCharacterIds);
  const evidence = [...c.profile.flatMap(x => x.evidenceRefs), ...c.relationships.flatMap(x => x.evidenceRefs),
    ...c.introduction.knownRefs, ...c.introduction.withheldRefs,
    ...c.introduction.conditions.filter(x => x.kind === 'event-confirmed').map(x => x.ref)];
  if (evidence.some(ref => !allowed.has(ref)) || c.profile.some(x => x.origin === 'extracted' && !x.evidenceRefs.length)
    || c.relationships.some(x => x.status === 'established' && !x.evidenceRefs.length)) return { status: 'invalid', reason: 'source-invalid' };
  if (c.relationships.some(x => !ids.has(x.targetCharacterId))
    || c.introduction.conditions.some(x => x.kind === 'character-present' && !ids.has(x.ref))) return { status: 'invalid', reason: 'identity-invalid' };
  if (new Set(c.profile.map(x => x.field)).size !== c.profile.length) return { status: 'invalid', reason: 'schema-invalid' };
  return { status: 'valid', candidate: c };
}

/** Apply identical target/source constraints at preview, revision and publication. */
export function validateCharacterLearningCandidateForJob(input: {
  text:string;kind:string;instruction:unknown;allowedRefs:readonly string[];allowedCharacterIds:readonly string[];
  sources:unknown;
}): CandidateValidationResult {
  if(typeof input.text!=='string'||Buffer.byteLength(input.text,'utf8')>2_000_000)return {status:'invalid',reason:'json-invalid'};
  if(!['create-character','learn-worldbook','refresh-character','refresh-introduction'].includes(input.kind))return {status:'invalid',reason:'source-invalid'};
  if(input.kind==='learn-worldbook') {
    try { const value:unknown=JSON.parse(input.text);
      if(value && typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===1&&(value as {notFound?:unknown}).notFound===true)
        return {status:'invalid',reason:'character-not-found'};
    } catch { /* base validator provides json-invalid */ }
  }
  const validated=validateCharacterLearningCandidate(input);
  if(input.kind!=='learn-worldbook'||validated.status!=='valid')return validated;
  if(typeof input.instruction!=='string'||!input.instruction.trim()||input.instruction.trim().length>128||/[\r\n]/u.test(input.instruction)
    ||!Array.isArray(input.sources))return {status:'invalid',reason:'source-invalid'};
  const evidence=input.sources.filter((x):x is {kind:'lore';ref:string;text:string}=>
    !!x&&typeof x==='object'&&!Array.isArray(x)&&(x as any).kind==='lore'&&typeof (x as any).ref==='string'&&typeof (x as any).text==='string');
  const norm=(value:string)=>value.normalize('NFKC').trim().toLowerCase();
  const name=norm(validated.candidate.name),target=norm(input.instruction);
  const refs=new Set(validated.candidate.profile.flatMap(x=>x.evidenceRefs));
  if(![name,...validated.candidate.aliases.map(norm)].includes(target)
    ||!evidence.some(x=>refs.has(x.ref)&&norm(x.text).includes(target))
    ||!validated.candidate.profile.length||validated.candidate.profile.some(x=>x.origin!=='extracted'||!x.evidenceRefs.length||x.evidenceRefs.some(ref=>!evidence.some(e=>e.ref===ref))))
    return {status:'invalid',reason:'source-invalid'};
  return validated;
}
