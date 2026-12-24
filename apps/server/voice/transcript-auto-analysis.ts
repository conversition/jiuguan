/** Bounded discovery of transcript candidates. Existing ledger entries are the
 * durable checkpoint: after restart discovery scans them again and never
 * implicitly restarts failed, interrupted or explicitly cancelled work. */
type ImportFile={jobId:string;fileId:string;uploadStatus:string;analysisStatus:string};
type Candidate={index:number;sourceDigest:string;startMs:number;endMs:number};
type CandidatePage={analysisDigest:string;items:Candidate[];nextOffset:number|null};
type ImportHost={listFiles(options:{limit:number;cursor?:string}):{items:ImportFile[];nextCursor:string|null};candidatePage(jobId:string,fileId:string,offset:number,digest?:string):CandidatePage;analysisRevisionToken(jobId:string,fileId:string):string};
type TranscriptHost={isBusy():boolean;capability():Promise<{available:boolean}>;existingCandidates(jobId:string,fileId:string,items:readonly Candidate[]):Set<number>;
  automaticBlockReason():string|null;start(jobId:string,fileId:string,index:number,assertAuthorization?:()=>void):Promise<{status:string}>};

export function createTranscriptAutoAnalysis(host:{imports:ImportHost;transcript:TranscriptHost;canDispatch():boolean}) {
  let cursor:string|undefined,files:ImportFile[]|null=null,nextCursor:string|null=null,fileIndex=0,offset=0,digest:string|undefined,active=false,stopped=false;
  let cached:{page:CandidatePage;revision:string}|null=null;
  const progress=new Map<string,{offset:number;digest:string;revision:string}>();
  const fileRevisions=new Map<string,string>();
  let loadedFile:string|undefined,progressRevision:string|undefined;
  const errors=new Map<string,string>();
  const key=(jobId:string,fileId:string,index:number)=>`${jobId}\0${fileId}\0${index}`;
  const nextFile=()=>{fileIndex++;offset=0;digest=undefined;cached=null;loadedFile=undefined;progressRevision=undefined;};
  function canStart(){return !stopped&&host.canDispatch();}
  return {
    async tick(){
      if(stopped||active||host.transcript.isBusy()||!host.canDispatch())return {started:false};
      active=true;
      try {
        const blocked=host.transcript.automaticBlockReason();if(blocked)return {started:false,blocked};
        if(!(await host.transcript.capability()).available)return {started:false,blocked:'voice-transcript-needs-configuration'};
        if(!canStart())return {started:false};
        if(!files){const page=host.imports.listFiles({limit:50,cursor});files=page.items;nextCursor=page.nextCursor;fileIndex=0;offset=0;digest=undefined;}
        while(fileIndex<files.length){
          if(!canStart())return {started:false};
          const file=files[fileIndex]!;
          if(file.uploadStatus!=='complete'||file.analysisStatus!=='needs-review'){nextFile();continue;}
          let page:CandidatePage,revision:string;
          try {
            revision=host.imports.analysisRevisionToken(file.jobId,file.fileId);
            const fileKey=`${file.jobId}\0${file.fileId}`;
            const priorRevision=fileRevisions.get(fileKey);
            if(priorRevision!==undefined&&priorRevision!==revision){
              for(const k of errors.keys())if(k.startsWith(`${fileKey}\0`))errors.delete(k);
              progress.delete(fileKey);offset=0;digest=undefined;cached=null;loadedFile=undefined;progressRevision=undefined;
            }
            fileRevisions.delete(fileKey);fileRevisions.set(fileKey,revision);
            if(fileRevisions.size>10000)fileRevisions.delete(fileRevisions.keys().next().value!);
            if(loadedFile!==fileKey){const saved=progress.get(fileKey);loadedFile=fileKey;
              if(saved&&saved.revision===revision){offset=saved.offset;digest=saved.digest;progressRevision=saved.revision;}
              else {progress.delete(fileKey);offset=0;digest=undefined;progressRevision=undefined;}}
            if(cached&&cached.revision!==revision){for(const k of errors.keys())if(k.startsWith(`${file.jobId}\0${file.fileId}\0`))errors.delete(k);nextFile();continue;}
            if(progressRevision&&progressRevision!==revision){progress.delete(fileKey);nextFile();continue;}
            page=cached?.page??host.imports.candidatePage(file.jobId,file.fileId,offset,digest);
            cached??={page,revision};
          }catch{nextFile();continue;}
          digest=page.analysisDigest;
          let existing:Set<number>;
          try{existing=host.transcript.existingCandidates(file.jobId,file.fileId,page.items.filter(item=>item.index>=offset));}catch{nextFile();continue;}
          for(const item of page.items){
            if(item.index<offset)continue;
            if(!canStart())return {started:false};
            const k=key(file.jobId,file.fileId,item.index);
            try {
              // Include cancelled jobs: an explicit cancellation must survive restarts.
              if(errors.has(k)||existing.has(item.index)){offset=item.index+1;continue;}
              const job=await host.transcript.start(file.jobId,file.fileId,item.index,()=>{if(!canStart())throw new Error('voice-transcript-busy');});
              offset=item.index+1;
              if(job.status==='running'||job.status==='queued'){
                const fileKey=`${file.jobId}\0${file.fileId}`;progress.delete(fileKey);progress.set(fileKey,{offset,digest:page.analysisDigest,revision});
                if(progress.size>10000)progress.delete(progress.keys().next().value!);
                nextFile();return {started:true,jobId:file.jobId,fileId:file.fileId,candidateIndex:item.index};
              }
              errors.set(k,'voice-transcript-auto-not-started');
            }catch(error){
              const code=error instanceof Error&&/^voice-transcript-[a-z-]+$/u.test(error.message)?error.message:'voice-transcript-auto-unavailable';
              if(code.endsWith('-busy'))return {started:false};
              errors.set(k,code);offset=item.index+1;
            }
            if(errors.size>1024)errors.delete(errors.keys().next().value!);
          }
          if(page.nextOffset!==null){offset=page.nextOffset;cached=null;progressRevision=revision;progress.set(`${file.jobId}\0${file.fileId}`,{offset,digest:page.analysisDigest,revision});return {started:false};}
          progress.delete(`${file.jobId}\0${file.fileId}`);
          nextFile();
        }
        cursor=nextCursor??undefined;files=null;fileIndex=0;return {started:false};
      } finally {active=false;}
    },
    error(jobId:string,fileId:string,index:number){return errors.get(key(jobId,fileId,index))??null;},
    blocked(){return host.transcript.automaticBlockReason();},
    retry(jobId:string,fileId:string,index:number){errors.delete(key(jobId,fileId,index));progress.delete(`${jobId}\0${fileId}`);cursor=undefined;files=null;fileIndex=0;offset=0;digest=undefined;cached=null;loadedFile=undefined;progressRevision=undefined;},
    stop(){stopped=true;},
    isBusy(){return active||host.transcript.isBusy();},
  };
}
