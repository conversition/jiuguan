/** Automatic dispatch of anonymous acoustic similarity proposals for completed
 * imported files. This is not speaker identification or emotion recognition. */
type ImportFile={jobId:string;fileId:string;relativePath:string;uploadStatus:string;analysisStatus:string};
type ImportHost={listFiles(options:{limit:number;cursor?:string}):{items:ImportFile[];nextCursor:string|null}};
type SpeakerJob={status:string;id:string};
type SpeakerHost={getForImport(jobId:string,fileId:string):SpeakerJob|null;getForImportForAuto?(jobId:string,fileId:string):SpeakerJob|null;start(jobId:string,fileId:string):Promise<SpeakerJob>;isBusy():boolean};
export type StyleHint={emotion:'happy'|'sad'|'angry'|null;delivery:'normal'|'gentle'|'whisper'|null;
  source:'folder-label'|'unknown';conflict:boolean};
const labels:Record<string,Partial<Pick<StyleHint,'emotion'|'delivery'>>>=Object.freeze({
  '自然':{delivery:'normal'},'normal':{delivery:'normal'},'neutral':{delivery:'normal'},
  '温柔':{delivery:'gentle'},'gentle':{delivery:'gentle'},'耳语':{delivery:'whisper'},'whisper':{delivery:'whisper'},
  '兴奋':{emotion:'happy'},'高兴':{emotion:'happy'},'excited':{emotion:'happy'},'happy':{emotion:'happy'},
  '悲伤':{emotion:'sad'},'难过':{emotion:'sad'},'sad':{emotion:'sad'},'生气':{emotion:'angry'},'愤怒':{emotion:'angry'},'angry':{emotion:'angry'},
});

/** Treat only exact directory names as user-provided hints. A single label
 * leaves the other dimension unknown; contradictory labels remain unresolved. */
export function directoryStyleHint(relativePath:string,mode:'single-profile'|'profile-folders'='single-profile'):StyleHint {
  if(typeof relativePath!=='string'||!relativePath||relativePath.length>2048||relativePath.includes('\0'))throw new Error('voice-auto-analysis-path-invalid');
  const parts=relativePath.replaceAll('\\','/').split('/');
  if(parts.some(part=>!part||part==='.'||part==='..'||part.includes(':')))throw new Error('voice-auto-analysis-path-invalid');
  const emotion=new Set<NonNullable<StyleHint['emotion']>>(),delivery=new Set<NonNullable<StyleHint['delivery']>>();
  if(mode!=='single-profile'&&mode!=='profile-folders')throw new Error('voice-auto-analysis-path-invalid');
  // Exclude the selected root and, in library mode, the role directory.
  for(const part of parts.slice(mode==='profile-folders'?2:1,-1)){
    const name=part.normalize('NFKC').trim().toLowerCase();const label=Object.hasOwn(labels,name)?labels[name]:undefined;
    if(label?.emotion)emotion.add(label.emotion);if(label?.delivery)delivery.add(label.delivery);
  }
  return {emotion:emotion.size===1?[...emotion][0]!:null,delivery:delivery.size===1?[...delivery][0]!:null,
    source:emotion.size||delivery.size?'folder-label':'unknown',conflict:emotion.size>1||delivery.size>1};
}

/** Host supplies singleton resources and explicit admission. Each tick inspects
 * one bounded page, starts at most one job, and never retries failed/interrupted
 * work without explicit user action. Restart re-discovers unfinished files. */
export function createSpeakerAutoAnalysis(host:{imports:ImportHost;speaker:SpeakerHost;canDispatch():boolean}) {
  let cursor:string|undefined,files:ImportFile[]|null=null,nextCursor:string|null=null,index=0,active=false,stopped=false,rescanRequested=false;
  const errors=new Map<string,string>();
  const maxErrors=1024;
  // Configuration applies to every file. Pause once, rather than repeatedly
  // probing a missing model across the entire library.
  let blocked:string|null=null;
  const retriesDuringDispatch=new Set<string>();
  const key=(jobId:string,fileId:string)=>`${jobId}\0${fileId}`;
  const reset=()=>{cursor=undefined;files=null;nextCursor=null;index=0;};
  return {
    async tick(){
      if(stopped||active||blocked||errors.size>=maxErrors||host.speaker.isBusy()||!host.canDispatch())return {started:false};
      active=true;
      try {
        if(!files){const page=host.imports.listFiles({limit:50,cursor});files=page.items;nextCursor=page.nextCursor;index=0;}
        while(index<files.length){
          if(stopped||!host.canDispatch())return {started:false};
          const file=files[index]!;
          if(file.uploadStatus!=='complete'||file.analysisStatus!=='needs-review'||errors.has(key(file.jobId,file.fileId))){index++;continue;}
          try {
            // Existing failed/interrupted/cancelled jobs are not implicitly retried.
            if((host.speaker.getForImportForAuto??host.speaker.getForImport).call(host.speaker,file.jobId,file.fileId)){index++;continue;}
            const job=await host.speaker.start(file.jobId,file.fileId);
            index++;
            if(job.status!=='running'&&job.status!=='queued') {
              errors.set(key(file.jobId,file.fileId),`voice-speaker-auto-${job.status==='cancelled'?'cancelled':'not-started'}`);
              if(errors.size>=maxErrors)return {started:false};
              continue;
            }
            return {started:true,jobId:file.jobId,fileId:file.fileId};
          }catch(error){
            const code=error instanceof Error&&/^voice-speaker-(?:coordinator|queue)-[a-z-]+$/u.test(error.message)?error.message:'voice-speaker-auto-unavailable';
            if(code.endsWith('-busy'))return {started:false};
            errors.set(key(file.jobId,file.fileId),code);
            index++;
            if(code==='voice-speaker-coordinator-needs-configuration')blocked=code;
            if(blocked||errors.size>=maxErrors)return {started:false};
          }
        }
        cursor=nextCursor??undefined;files=null;index=0;
        return {started:false};
      }finally{active=false;if(rescanRequested){rescanRequested=false;for(const pending of retriesDuringDispatch)errors.delete(pending);retriesDuringDispatch.clear();blocked=null;reset();}}
    },
    hint(relativePath:string,mode:'single-profile'|'profile-folders'='single-profile'){return directoryStyleHint(relativePath,mode);},
    error(jobId:string,fileId:string){return errors.get(key(jobId,fileId))??blocked??(errors.size>=maxErrors?'voice-speaker-auto-capacity':null);},
    retry(jobId:string,fileId:string){const k=key(jobId,fileId);errors.delete(k);blocked=null;if(active){retriesDuringDispatch.add(k);rescanRequested=true;}else reset();},
    stop(){stopped=true;},
    isBusy(){return active||host.speaker.isBusy();},
  };
}
