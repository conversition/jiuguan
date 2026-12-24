import {importProfileId} from './library-store.ts';
import type {TrialSource} from './trial-library.ts';

type FileItem={jobId:string;fileId:string;uploadStatus:string;analysisStatus:string};
type Candidate={index:number;sourceDigest:string;startMs:number;endMs:number;status:string;assetDigest?:string};
type Suggestion={voiceId:string|null;emotion:'happy'|'sad'|'angry'|null;delivery:'normal'|'gentle'|'whisper'|null;conflict:boolean};
type Transcript={sourceDigest:string;startMs:number;endMs:number;modelDigest:string;status:string;result:{text:string;language:string|null;device:'cpu'|'cuda';transcriptSource:string;humanVerified:boolean}|null};
type Host={files(cursor?:string):{items:FileItem[];nextCursor:string|null};page(jobId:string,fileId:string,offset:number,digest?:string):{analysisDigest:string;items:Candidate[];nextOffset:number|null};
  suggestion(jobId:string,fileId:string):Suggestion;transcript(jobId:string,fileId:string,index:number):Transcript|null;
  revision(jobId:string,fileId:string):string;alreadyPublished(source:TrialSource):boolean;publish(source:TrialSource,assertCurrent:()=>void):Promise<unknown>;canDispatch():boolean};

/** Discovery cursors are hints, not checkpoints: trial source keys are durable
 * and make replay after a restart idempotent. Work per tick is bounded. */
export function createTrialAuto(host:Host){
  let cursor:string|undefined,files:FileItem[]|null=null,nextCursor:string|null=null,fileIndex=0,offset=0,digest:string|undefined,active=false,stopped=false,rescan=false;
  const errors=new Map<string,string>();
  const reset=()=>{cursor=undefined;files=null;fileIndex=0;offset=0;digest=undefined;};
  const nextFile=()=>{fileIndex++;offset=0;digest=undefined;};
  return {
    async tick(){
      if(active||stopped||!host.canDispatch())return {started:false};active=true;
      try{
        if(!files){const p=host.files(cursor);files=p.items;nextCursor=p.nextCursor;fileIndex=0;}
        while(fileIndex<files.length){
          if(stopped||!host.canDispatch())return {started:false};
          const file=files[fileIndex]!;
          if(file.uploadStatus!=='complete'||file.analysisStatus!=='needs-review'){nextFile();continue;}
          let page:ReturnType<Host['page']>,revision:string,suggestion:Suggestion;
          try{revision=host.revision(file.jobId,file.fileId);page=host.page(file.jobId,file.fileId,offset,digest);suggestion=host.suggestion(file.jobId,file.fileId);}
          catch{nextFile();continue;}
          digest=page.analysisDigest;
          if(suggestion.voiceId!==importProfileId(file.jobId)){nextFile();continue;}
          const selected=page.items.filter(item=>item.index>=offset).slice(0,8);
          for(const c of selected){
            offset=c.index+1;if(stopped||!host.canDispatch())return {started:false};
            if(c.status!=='needs-review'||!c.assetDigest)continue;
            let transcript:Transcript|null;try{transcript=host.transcript(file.jobId,file.fileId,c.index);}catch{continue;}
            const result=transcript?.result;
            if(!transcript||transcript.status!=='needs-review'||!result||result.transcriptSource!=='whisper-machine'||result.humanVerified!==false||result.device!=='cuda'||!result.text.trim()||result.text.trim().length>2000
              ||transcript.sourceDigest!==c.sourceDigest||transcript.startMs!==c.startMs||transcript.endMs!==c.endMs)continue;
            const source:TrialSource={voiceId:suggestion.voiceId,jobId:file.jobId,fileId:file.fileId,sourceDigest:c.sourceDigest,analysisDigest:page.analysisDigest,
              startMs:c.startMs,endMs:c.endMs,candidateIndex:c.index,audioDigest:c.assetDigest,referenceText:result.text.trim(),language:result.language,
              emotion:suggestion.conflict?null:suggestion.emotion,delivery:suggestion.conflict?null:suggestion.delivery,modelDigest:transcript.modelDigest,device:'cuda',
              validationOrigin:'auto-trial-v1',transcriptSource:'whisper-machine',humanVerified:false,speaker:'unknown',overlap:'unknown'};
            if(host.alreadyPublished(source))continue;
            const errorKey=JSON.stringify([file.jobId,file.fileId,c.index,page.analysisDigest,source.voiceId,source.audioDigest,source.modelDigest]);
            if(errors.has(errorKey))continue;
            const frozen=JSON.stringify([suggestion,transcript]);
            try{
              await host.publish(source,()=>{
                if(stopped||revision!==host.revision(file.jobId,file.fileId)||frozen!==JSON.stringify([host.suggestion(file.jobId,file.fileId),host.transcript(file.jobId,file.fileId,c.index)]))throw new Error('voice-trial-stale');
              });
            }catch(e){if(e instanceof Error&&['voice-trial-stale','voice-publication-busy','voice-batch-preparation-stale','voice-import-analysis-stale'].includes(e.message))return {started:false};
              errors.set(errorKey,e instanceof Error&&/^voice-[a-z-]+$/u.test(e.message)?e.message:'voice-trial-unavailable');if(errors.size>1024)errors.delete(errors.keys().next().value!);}
            return {started:true,jobId:file.jobId,fileId:file.fileId,candidateIndex:c.index};
          }
          if(page.nextOffset===null&&offset>=((page.items.at(-1)?.index??-1)+1)){nextFile();}
          else if(!selected.length&&page.nextOffset!==null)offset=page.nextOffset;
          return {started:false};
        }
        cursor=nextCursor??undefined;files=null;fileIndex=0;return {started:false};
      }finally{active=false;if(rescan){rescan=false;reset();}}
    },
    retry(){errors.clear();if(active)rescan=true;else reset();},stop(){stopped=true;},isBusy(){return active;},
  };
}
