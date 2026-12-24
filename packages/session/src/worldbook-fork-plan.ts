import { createHash } from 'node:crypto';
import { parseWorldBook, entryToLorebookRow } from '../../core/public/worldbook-reading.ts';
import { isSafeAssetFileName } from '../../core/public/revisioned-assets.ts';

type Row = {id:number;book:string;[key:string]:unknown};
const fields = ['uid','key','comment','content','selective','depth','constant','use_regex','triggers','probability','useProbability','active'] as const;
const sha = (value:unknown) => 'sha256:'+createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Build a read-only replacement plan. Caller must re-read under the session's idle/CAS
 * fence, compare planDigest again and journal the independent asset/session transaction. */
export function planWorldbookForkRebind(input: {originalFile:string;copyFile:string;originalRaw:string;rows:readonly Row[]}):
  {rowIds:number[];count:number;planDigest:string} {
  if(!input || !isSafeAssetFileName(input.originalFile) || !isSafeAssetFileName(input.copyFile)
    || input.originalFile===input.copyFile || !/\.json$/iu.test(input.originalFile) || !/\.json$/iu.test(input.copyFile)
    || typeof input.originalRaw!=='string' || Buffer.byteLength(input.originalRaw,'utf8')>16*1024*1024 || !Array.isArray(input.rows))
    throw new Error('worldbook-fork-plan-invalid');
  const entries=parseWorldBook(input.originalRaw).entries.map(entry=>entryToLorebookRow(entry));
  if(entries.length>4096 || entries.some(row=>row.book && row.book!==input.originalFile)) throw new Error('worldbook-fork-source-ambiguous');
  const current=input.rows.filter(row=>row.book===input.originalFile);
  if(input.rows.some(row=>row.book===input.copyFile) || current.length!==entries.length
    || current.some(row=>!Number.isSafeInteger(row.id)||row.id<1) || new Set(current.map(row=>row.id)).size!==current.length)
    throw new Error('worldbook-fork-source-mismatch');
  const fingerprint=(row:Record<string,unknown>)=>sha(fields.map(field=>row[field]??null));
  const expected=new Map<string,number>();
  for(const row of entries){const key=fingerprint(row);expected.set(key,(expected.get(key)??0)+1);}
  for(const row of current){const key=fingerprint(row),count=expected.get(key)??0;if(!count)throw new Error('worldbook-fork-source-mismatch');expected.set(key,count-1);}
  if([...expected.values()].some(count=>count!==0)) throw new Error('worldbook-fork-source-mismatch');
  const rowIds=current.map(row=>row.id).sort((a,b)=>a-b);
  return {rowIds,count:rowIds.length,planDigest:sha({originalFile:input.originalFile,copyFile:input.copyFile,
    originalRawDigest:sha(input.originalRaw),rows:current.map(row=>[row.id,fingerprint(row)]).sort((a,b)=>Number(a[0])-Number(b[0]))})};
}
