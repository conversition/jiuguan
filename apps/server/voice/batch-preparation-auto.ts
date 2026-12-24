import type {VoiceBatchPreparation} from './batch-preparation.ts';

type ImportFile={jobId:string;fileId:string;uploadStatus:string;analysisStatus:string};
type ImportHost={listFiles(options:{limit:number;cursor?:string}):{items:ImportFile[];nextCursor:string|null}};

/** Restart-safe discovery: successful and failed items are checkpointed by
 * VoiceBatchPreparation. The cursor is only a scan hint and may restart at 0. */
export function createBatchPreparationAuto(host:{imports:ImportHost;preparation:VoiceBatchPreparation;canDispatch():boolean}) {
  let cursor:string|undefined,files:ImportFile[]|null=null,nextCursor:string|null=null,index=0,offset=0,digest:string|undefined,active=false,stopped=false,blocked:string|null=null,rescanRequested=false;
  const reset=()=>{cursor=undefined;files=null;index=0;offset=0;digest=undefined;};
  const nextFile=()=>{index++;offset=0;digest=undefined;};
  return {
    async tick(){
      if(stopped||blocked||active||host.preparation.isBusy()||!host.canDispatch())return {started:false,blocked};
      active=true;
      try{
        if(!files){const page=host.imports.listFiles({limit:50,cursor});files=page.items;nextCursor=page.nextCursor;index=0;}
        while(index<files.length){
          if(stopped||!host.canDispatch())return {started:false,blocked};
          const file=files[index]!;
          if(file.uploadStatus!=='complete'||file.analysisStatus!=='needs-review'){nextFile();continue;}
          const state=host.preparation.pageState(file.jobId,file.fileId,offset,digest);digest=state.analysisDigest;
          if(!state.mapped){nextFile();continue;}
          if(state.needsWork){const result=await host.preparation.preparePage({jobId:file.jobId,fileId:file.fileId,offset,analysisDigest:digest},()=>{});
            if(result.nextOffset===null)nextFile();else offset=result.nextOffset;
            return {started:true,jobId:file.jobId,fileId:file.fileId,results:result.results};}
          if(state.nextOffset===null)nextFile();else offset=state.nextOffset;
          return {started:false,blocked}; // bound CPU and SQLite work to one page per tick
        }
        cursor=nextCursor??undefined;files=null;index=0;return {started:false,blocked};
      }catch(error){
        if(error instanceof Error&&['voice-batch-preparation-mapping-changed','voice-batch-preparation-stale','voice-import-analysis-stale'].includes(error.message)){offset=0;digest=undefined;return {started:false,blocked:null};}
        blocked=error instanceof Error&&/^voice-[a-z-]+$/u.test(error.message)?error.message:'voice-batch-preparation-unavailable';
        return {started:false,blocked};
      }finally{active=false;if(rescanRequested){rescanRequested=false;reset();}}
    },
    blocked(){return blocked;},
    retry(){blocked=null;if(active){rescanRequested=true;return;}reset();},
    stop(){stopped=true;host.preparation.stop();},
    isBusy(){return active||host.preparation.isBusy();},
  };
}
