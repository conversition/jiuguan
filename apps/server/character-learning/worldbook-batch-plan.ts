import { createHash } from 'node:crypto';
import { parseWorldBook } from '../../../packages/core/public/worldbook-reading.ts';
import { estimateTokens } from '../../../packages/prompt/public/assembly.ts';

export interface LearningBook { assetId:string; revision:string; raw:string }
export interface LearningFragment { ref:string; assetId:string; entryIndex:number; start:number; end:number; text:string }
export interface LearningBatch { index:number; fragments:LearningFragment[]; estimatedTokens:number }
export interface BookCoverage {assetId:string;sourceLayer:'entries'|'originalData.entries';rawEntries:number;activeLayerEntries:number;parsedEntries:number;droppedEntries:number;unselectedLayerEntries:number;eligibleEntries:number;complete:boolean}
export interface WorldbookBatchPlan { version:1; books:Array<{assetId:string;revision:string}>; coverage:{complete:boolean;books:BookCoverage[]}; totalEntries:number; batches:LearningBatch[]; digest:string }
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const token=/^[A-Za-z0-9][A-Za-z0-9._:/@#-]{0,239}$/u;

/** Enabled, nonempty entries from the selected parser layer are partitioned
 * without dropping text. Parser deduplication or an unselected source layer is
 * explicitly marked incomplete; consumers must never call it full coverage. */
export function planWorldbookBatches(books:readonly LearningBook[],maxTokens:number):WorldbookBatchPlan {
  if(!Array.isArray(books)||books.length<1||books.length>32||!Number.isSafeInteger(maxTokens)||maxTokens<512||maxTokens>32000)throw new Error('worldbook-batch-input-invalid');
  const seen=new Set<string>(), fragments:LearningFragment[]=[],coverage:BookCoverage[]=[];let entries=0,totalBytes=0;
  for(const book of books){
    if(!book||!token.test(book.assetId)||seen.has(book.assetId)||typeof book.revision!=='string'||!book.revision||book.revision.length>240||typeof book.raw!=='string')throw new Error('worldbook-batch-input-invalid');
    seen.add(book.assetId);totalBytes+=Buffer.byteLength(book.raw,'utf8');
    if(totalBytes>32*1024*1024||Buffer.byteLength(book.raw,'utf8')>4*1024*1024)throw new Error('worldbook-batch-source-limit');
    const parsed=parseWorldBook(book.raw);
    const object=JSON.parse(book.raw) as {entries?:unknown;originalData?:{entries?:unknown}};
    const arr=(value:unknown):any[]=>Array.isArray(value)?value:value&&typeof value==='object'?Object.values(value):[];
    const top=arr(object.entries),original=arr(object.originalData?.entries);
    const topIsActive=top.some(entry=>entry&&typeof entry.content==='string'&&entry.content.length>0);
    const active=topIsActive?top:original,unselected=topIsActive?original:top;
    const activeLayerEntries=active.length,parsedEntries=parsed.entries.length,droppedEntries=Math.max(0,activeLayerEntries-parsedEntries);
    const eligibleEntries=parsed.entries.filter(entry=>entry.enabled!==false&&entry.disable!==true&&!!entry.content?.trim()).length;
    coverage.push({assetId:book.assetId,sourceLayer:topIsActive?'entries':'originalData.entries',rawEntries:top.length+original.length,
      activeLayerEntries,parsedEntries,droppedEntries,unselectedLayerEntries:unselected.length,eligibleEntries,
      complete:droppedEntries===0&&unselected.length===0&&parsed.warnings.length===0});
    for(const [entryIndex,entry] of parsed.entries.entries()){
      if(entry.enabled===false||entry.disable===true||!entry.content?.trim())continue;
      if(++entries>4096)throw new Error('worldbook-batch-source-limit');
      const content=entry.content, ref=`lore:${sha(JSON.stringify([book.assetId,book.revision,entryIndex,content]))}`;
      let start=0;
      while(start<content.length){
        let lo=start+1,hi=content.length,best=start;
        while(lo<=hi){const mid=Math.floor((lo+hi)/2);
          const fragment={ref,assetId:book.assetId,entryIndex,start,end:mid,text:content.slice(start,mid)};
          if(estimateTokens(JSON.stringify([fragment]))<=maxTokens){best=mid;lo=mid+1;}else hi=mid-1;
        }
        if(best<content.length&&best>start&&/[\uD800-\uDBFF]/u.test(content[best-1]!)&&/[\uDC00-\uDFFF]/u.test(content[best]!))best--;
        if(best<=start)throw new Error('worldbook-batch-budget-too-small');
        fragments.push({ref,assetId:book.assetId,entryIndex,start,end:best,text:content.slice(start,best)});start=best;
        if(fragments.length>16384)throw new Error('worldbook-batch-source-limit');
      }
    }
  }
  const batches:LearningBatch[]=[];let current:LearningFragment[]=[];
  const flush=()=>{if(current.length){batches.push({index:batches.length,fragments:current,estimatedTokens:estimateTokens(JSON.stringify(current))});current=[];}};
  for(const fragment of fragments){if(current.length&&estimateTokens(JSON.stringify([...current,fragment]))>maxTokens)flush();current.push(fragment);}flush();
  if(!batches.length)throw new Error('worldbook-batch-empty');
  const base={version:1 as const,books:books.map(({assetId,revision})=>({assetId,revision})),coverage:{complete:coverage.every(book=>book.complete),books:coverage},totalEntries:entries,batches};
  return {...base,digest:`sha256:${sha(JSON.stringify(base))}`};
}
