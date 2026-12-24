import {castIndex,parseProseLine,type ScriptBeat} from '../../../packages/core/public/screenplay.ts';
import {verifyReading,type NovelDraft,type NovelSlice} from '../../../packages/core/public/novel.ts';

export async function readNovelSlice(load:()=>Promise<unknown>, text:string, signal:AbortSignal) {
  for(let attempt=0;;attempt++){
    signal.throwIfAborted();
    try {
      const result=await load();
      signal.throwIfAborted();
      return verifyReading(result,text,true);
    }catch(error){
      signal.throwIfAborted();
      if(attempt || !(error instanceof Error) || error.name==='AbortError')throw error;
      const {status,code,details}=error as Error & {status?:number;code?:string;details?:{reasonCode?:string}};
      // Only a malformed successful response or an explicit extraction error
      // can justify a second paid request. Transport/auth failures are final.
      if(status!==undefined && status!==502)throw error;
      if(!(code==='novel-output-invalid'||details?.reasonCode==='novel-output-invalid'||
        /novel-evidence-mismatch|引文无法定位或模型格式不符/u.test(error.message)||
        status===undefined && (['SyntaxError','ZodError'].includes(error.name)||error.cause instanceof SyntaxError)))throw error;
    }
  }
}

export function rehearsal(draft:NovelDraft,slice?:NovelSlice){
  const owners=castIndex([],draft.characters??[]);
  const heading=(slice?.chapter?.trim()||draft.title.trim()).replace(/[\r\n]+/gu,' ');
  const lines:string[]=[];
  const labels={action:'动作',sound:'音效',narration:'旁白',dialogue:'角色待定'};
  for(const raw of (slice?.text??draft.situation).split(/[\r\n\u2028\u2029]+/u)){
    const line=raw.trim();
    if(!line || line===slice?.chapter?.trim())continue;
    for(const part of parseProseLine(line,owners)){
      const speaker=part.speaker || labels[part.kind];
      lines.push(speaker+'：'+part.text);
    }
  }
  return lines.length?[heading||'场景待定',...lines].join('\n'):'';
}

export function rehearsalBeats(excerpt:string):ScriptBeat[]{
  let startMs=0;
  const beats:ScriptBeat[]=[];
  for(const line of excerpt.split(/\r?\n/u).slice(1)){
    const split=line.indexOf('：');
    const label=split<0?'动作':line.slice(0,split).trim();
    const text=line.slice(split+1).trim();
    if(!text)continue;
    const kind=label==='动作'?'action':label==='音效'?'sound':label==='旁白'?'narration':'dialogue';
    const durationMs=Math.max(1000,Math.round(Array.from(text).length*(kind==='dialogue'||kind==='narration'?2.4:1.4))*100);
    beats.push({id:'local_'+beats.length,kind,text,speaker:kind==='dialogue'?label:'',cue:'',durationMs,startMs});
    startMs+=durationMs;
  }
  return beats;
}
