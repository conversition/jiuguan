import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {renameSync,lstatSync,readFileSync,writeFileSync,unlinkSync,linkSync,copyFileSync,constants,rmSync,mkdtempSync} from 'node:fs';
import {mkdir,mkdtemp,opendir,rm,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve,sep,win32} from 'node:path';
import {checkedLocalPath as checked,stripUnsafeVoiceCharacters,type createCosyVoiceRuntime} from './cosyvoice-runtime.ts';
import type {VoiceGpuGate} from './gpu-gate.ts';
import type {VoiceLibraryAssets} from './library-assets.ts';
import {asmrProfileId,asmrSampleId,validAsmrCandidate,validAsmrText,type AsmrCandidate,type LibraryProfile,type SampleInput,type VoiceLibraryStore} from './library-store.ts';
import type {VoiceSnapshotGate} from './snapshot-gate.ts';
import {readVoiceWavChunks} from './wav-chunks.ts';

export const lines={
  neutral:['日常活力','neutral','normal','今天阳光真好，吃过早饭我们一起去河边散步吧。','用贴近身边轻声撒娇、带点明快笑意与呼吸感的中文口语说，自然灵动。'],
  gentle:['温柔贴耳','neutral','gentle','累了就靠着我休息一会儿，等雨停了我再叫你。','用温柔贴近耳边、略带呼吸感与自然亲密笑意的中文轻声说。'],
  whisper:['轻喘耳语','neutral','whisper','唔……[breath]哈啊……[sigh]慢、慢一点嘛……[quick_breath]不要这样欺负人……[mn]唔嗯……','用贴近耳边、带着轻柔喘息和细腻呼吸起伏的中文气声娇喘与低语说，像在耳畔私语。'],
  happy:['兴奋俏皮','happy','normal','快看，我终于找到你喜欢的那家小店了，我们进去吧！','用清亮开心、带着一点撒娇笑意的中文语气说，轻快灵动不刺耳。'],
  sad:['低落委屈','sad','gentle','我还以为你会等我一起回家，没想到你已经走了。','用低落委屈、声音轻软微颤带轻叹息的中文语气说，自然流露。'],
} as const;
type Bucket=keyof typeof lines;
type Stage='queued'|'scanning'|'clustering'|'distilling'|'verifying'|'publishing'|'ready'|'failed'|'cancelled';
type Candidate={bucket:Bucket;file:string;promptText:string;features?:Record<string,number>};
type Manifest={rawClips?:Omit<Candidate,'bucket'>[];candidates:Candidate[];clustersFound:number;rejectedCount:number};
type Job={
  rawAccepted?:number;
  jobId:string;profileName:string;state:Stage;profile?:LibraryProfile;
  progress:{stage:Stage;detail:string;completed:number;total:number;clustersFound:number;acceptedCount:number;rejectedCount:number};
  skipped:{bucket:Bucket;label:string;reason:string}[];
  results:{bucket:Bucket;label:string;quality:number;mode:'instruct'|'zero_shot'}[];
};
type Prompt=Parameters<ReturnType<typeof createCosyVoiceRuntime>['synthesizeFromPrompt']>[0];
type Host={
  scratchRoot:string;dataRoot:string;gate:VoiceGpuGate;snapshot:VoiceSnapshotGate;
  analyzer:(files:string[],scratch:string,buckets:Bucket[],signal:AbortSignal,clustering:()=>void,root:string,rawLimit:number)=>Promise<Manifest>;
  synthesizer:(input:Prompt,signal:AbortSignal)=>Promise<Buffer>;
  transcriber:(files:string[],signal:AbortSignal)=>Promise<string[]>;
  postProcess?:(bytes:Buffer,signal:AbortSignal)=>Promise<Buffer>;
  prepareGpu?:(retouch?:boolean)=>Promise<void>;
  releaseSynth?:()=>Promise<void>;
  listProfiles:VoiceLibraryStore['listProfiles'];
  store:()=>Pick<VoiceLibraryStore,'publishChineseProfile'> & Partial<Pick<VoiceLibraryStore,'currentSample'|'asmrCandidates'|'reviseSample'>>;
  libraryAssets:(root:string)=>Promise<Pick<VoiceLibraryAssets,'publishWav'>>;
  assertOwned?:()=>void;
};
const invalid=()=>Error('voice-asmr-invalid');
const genericLeaf=/^(本編|本编|音声|音频|wav|mp3|flac|m4a|ogg|audio|voice|voices|tracks|main|full|se|sfx|disc\d+|cd\d+)$/iu;
const graphemes=new Intl.Segmenter('ja',{granularity:'grapheme'});
const nameKey=(name:string)=>name.normalize('NFKC').trim().toLowerCase();
export function suggestAsmrProfileName(folder:string,existingNames:Iterable<string>=[]){
  const parts=folder.replace(/^[\\/]{2}[^\\/]+[\\/]+/,'').split(/[\\/]/)
    .map(s=>stripUnsafeVoiceCharacters(s.replace(/[<>]/gu,'')).trim())
    .filter(s=>s&&s!=='.'&&s!=='..'&&!/^[a-z]:$/i.test(s));
  const leaf=parts.at(-1)??'ASMR角色档案',parent=parts.at(-2);
  const base=parent&&genericLeaf.test(leaf.normalize('NFKC'))?parent+' · '+leaf:leaf;
  const names=new Set<string>();
  for(const name of existingNames)names.add(nameKey(name));
  const segments=Array.from(graphemes.segment(base),part=>part.segment);
  for(let n=1;;n++){
    const suffix=n===1?'':' ('+n+')';
    // The library enforces 100 UTF-16 units. Never split a surrogate pair.
    let stem='';
    for(const char of segments){
      if(stem.length+char.length+suffix.length>100)break;
      stem+=char;
    }
    const name=(stem.trimEnd()||'ASMR角色档案')+suffix;
    if(!names.has(nameKey(name)))return name;
  }
}

const pickerScript=String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$owner = [System.Windows.Forms.Form]::new()
$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
try {
  $owner.ShowInTaskbar = $false
  $owner.Opacity = 0
  $owner.TopMost = $true
  $owner.Show()
  $owner.Activate()
  $dialog.ShowNewFolderButton = $false
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    [Console]::Write([Convert]::ToBase64String($utf8.GetBytes($dialog.SelectedPath)))
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`;
let pickerBusy=false;
export async function pickAsmrFolder(options:{
  spawn?:typeof spawn;platform?:NodeJS.Platform;timeoutMs?:number;
}={},abort?:AbortSignal){
  const unavailable=()=>Error('voice-asmr-picker-unavailable');
  if(process.env.JG_TEST_CREDENTIAL_LOCKDOWN==='1'||(options.platform??process.platform)!=='win32'||abort?.aborted)throw unavailable();
  if(pickerBusy)throw Error('voice-asmr-picker-busy');
  pickerBusy=true;
  try{
    const encoded=await new Promise<string>((resolve,reject)=>{
      const systemRoot=process.env.SystemRoot??'C:\\Windows';
      if(!/^[a-z]:[\\/]/i.test(systemRoot))throw unavailable();
      const exe=win32.join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
      const proc=(options.spawn??spawn)(exe,['-NoProfile','-NonInteractive','-STA','-Command',pickerScript],
        {shell:false,windowsHide:true,stdio:['ignore','pipe','ignore']});
      let output='',failure:Error|undefined,retry:ReturnType<typeof setTimeout>|undefined;
      // kill() only initiates termination. Keep the lock until the child and pipes close.
      const terminate=()=>{
        if(proc.exitCode!=null||proc.signalCode!=null)return;
        try{if(proc.kill('SIGKILL'))return;}catch{/* Retry a failed termination while still alive. */}
        if(proc.pid)retry=setTimeout(terminate,500);
      };
      const stop=(reason=unavailable())=>{
        if(failure)return;
        failure=reason;
        terminate();
      };
      const cancel=()=>stop();
      const timer=setTimeout(cancel,options.timeoutMs??120000);
      abort?.addEventListener('abort',cancel,{once:true});
      proc.on('error',()=>{if(proc.pid)cancel();else failure=unavailable();});
      proc.stdout!.on('error',cancel);
      proc.stdout!.on('data',(chunk:Buffer|string)=>{
        if(failure)return;
        // 2048 UTF-16 units fit in 6144 UTF-8 bytes, plus an optional CRLF on the wire.
        if(output.length+chunk.length>8194)return stop(invalid());
        output+=typeof chunk==='string'?chunk:chunk.toString('latin1');
      });
      proc.once('close',code=>{
        clearTimeout(timer);clearTimeout(retry);abort?.removeEventListener('abort',cancel);
        if(failure||code!==0||abort?.aborted)return reject(failure??unavailable());
        resolve(output.replace(/\r?\n$/,''));
      });
      if(abort?.aborted)cancel();
    });
    if(!encoded)return {cancelled:true} as const;
    const bytes=Buffer.from(encoded,'base64');
    if(bytes.length>6144||bytes.toString('base64')!==encoded)throw invalid();
    try{
      const folder=checked(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
      return {cancelled:false,folder,suggestedName:suggestAsmrProfileName(folder)} as const;
    }catch{throw invalid();}
  }finally{pickerBusy=false;}
}

const supported=/\.(wav|mp3|flac|m4a|ogg|aac|opus)$/i;
function contains(parent:string,path:string){
  const r=relative(parent,path);
  return !isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep);
}

async function scan(root:string,signal:AbortSignal){
  const files:string[]=[];
  let entries=0,total=0;
  async function walk(path:string,depth:number){
    for await(const entry of await opendir(checked(path))){
      signal.throwIfAborted();
      if(++entries>4096||entry.isSymbolicLink())throw invalid();
      const child=join(path,entry.name);
      if(entry.isDirectory()&&depth<4)await walk(child,depth+1);
      if(entry.isFile()&&supported.test(entry.name)){
        if(files.length>=256)throw invalid();
        const file=checked(child,true),size=lstatSync(file).size;
        total+=size;
        if(!size||size>2*1024**3||total>10*1024**3)throw invalid();
        files.push(file);
      }
    }
  }
  await walk(root,0);
  if(!files.length)throw invalid();
  return files.sort();
}

const cues=/\[(?:breath|quick_breath|sigh|mn|lipsmack|hissing|laughter|noise|cough|clucking|accent|vocalized-noise)\]|<\/?(?:strong|laughter)>/g;
function normalized(s:string){
  const plain=s.normalize('NFKC').replace(cues,'');
  if(/[<>\[\]\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(plain))return [];
  return [...plain.replace(/[^\p{L}\p{N}]/gu,'')];
}

function pcmLength(wav:Buffer){
  if(!Buffer.isBuffer(wav)||wav.length>600000)return 0;
  try{
    const {format,data}=readVoiceWavChunks(wav);
    return format.readUInt16LE(0)===1&&format.readUInt16LE(2)===1&&format.readUInt32LE(4)===24000&&
      format.readUInt16LE(14)===16&&format.readUInt16LE(12)===2&&format.readUInt32LE(8)===48000&&
      data.length<=12*48000&&data.length%2===0&&data.some(byte=>byte!==0)?data.length:0;
  }catch{return 0;}
}

function validRate(wav:Buffer,text:string,bucket?:string){
  if(typeof text!=='string'||text.length>4096)return false;
  const size=pcmLength(wav);
  if(!size)return false;
  // An explicit bucket is authoritative, even if the text contains a cue.
  const slow=bucket==='whisper'||(bucket===undefined&&/\[(?:breath|quick_breath|sigh|mn|lipsmack|hissing)\]/.test(text));
  const rate=normalized(text).length*48000/size;
  return rate>=(slow ? .7 : 2.2)&&rate<=7.2;
}

// Ordered character overlap penalizes repetitions and extra hallucinated words.
export function quality(wav:Buffer,text:string,heard:string,bucket?:string){
  if(!validRate(wav,text,bucket)||typeof heard!=='string'||heard.length>4096)return 0;
  const a=normalized(text),b=normalized(heard);
  if(b.length>2*a.length)return 0;
  let row=Array<number>(b.length+1).fill(0);
  for(const ch of a){
    const next=[0];
    for(let i=0;i<b.length;i++)next.push(ch===b[i]?row[i]!+1:Math.max(row[i+1]!,next[i]!));
    row=next;
  }
  return row[b.length]!/Math.max(a.length,b.length);
}

function expose(staging:string,library:string,digest:string,created:string[]){
  if(!/^[a-f0-9]{64}$/.test(digest))throw invalid();
  const filename=digest+'.wav';
  const from=checked(join(staging,'voice','sources','library',filename),true);
  verifiedWav(dirname(from),digest);
  const target=join(checked(library),filename);
  try{linkSync(from,target);created.push(target);}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=='EEXIST'||
      lstatSync(checked(target,true)).size!==lstatSync(from).size||
      !readFileSync(target).equals(readFileSync(from)))throw error;
  }
  return target;
}

function verifiedWav(library:string,digest:string){
  if(!/^[a-f0-9]{64}$/.test(digest))throw invalid();
  const path=checked(join(library,digest+'.wav'),true);
  if(lstatSync(path).size>600000)throw invalid();
  const bytes=readFileSync(path);
  if(createHash('sha256').update(bytes).digest('hex')!==digest)throw invalid();
  return bytes;
}

function cleanStage(path:string){
  // A committed revision must never be rolled back by a later cleanup error.
  try{rmSync(checked(path),{recursive:true,maxRetries:4});}
  catch{console.warn('voice-asmr-staging-cleanup-failed');}
}

/** Called synchronously inside the revision transaction for both editor and retouch.
 * Removing the default only retires the compatibility copy. Revisions stay pinned. */
export function commitAsmrDefault(root:string,voiceId:string,digest:string|null,commit:()=>void){
  if(!asmrProfileId.test(voiceId))throw invalid();
  const sources=checked(join(root,'sources')),compat=join(sources,voiceId+'.wav');
  const existing=lstatSync(compat,{throwIfNoEntry:false});
  if(existing)checked(compat,true);
  const stage=mkdtempSync(join(sources,'.asmr-')),backup=join(stage,'previous.wav');
  let preserve=false;
  try{
    if(digest){
      const next=join(stage,'next.wav');
      writeFileSync(next,verifiedWav(join(sources,'library'),digest),{flag:'wx'});
      if(existing)linkSync(compat,backup);
      renameSync(next,compat);
    }else if(existing)renameSync(compat,backup);
    try{commit();}
    catch(error){
      try{
        if(existing)renameSync(backup,compat);
        else if(digest)unlinkSync(compat);
      }catch(restoreError){
        preserve=true;
        throw new AggregateError([error,restoreError],'voice-asmr-default-restore-failed');
      }
      throw error;
    }
  }finally{if(!preserve)cleanStage(stage);}
}

function safeText(value:unknown,max:number){
  if(!validAsmrText(value,max)||/[\[\]\p{Cs}]/u.test(value.normalize('NFKC')))throw invalid();
  return value.trim();
}

export class AsmrDistillService {
  private jobs=new Map<string,Job>();
  isBusy(){return this.active.size>0||this.retouches.size>0;}
  private active=new Map<string,AbortController>();
  private tail=Promise.resolve();
  constructor(private host:Host){}
  list(){return [...this.jobs.values()].reverse();}
  forgetProfile(voiceId:string){
    for(const [id,job] of this.jobs)if(job.state==='ready'&&job.profile?.id===voiceId)this.jobs.delete(id);
  }
  get(id:string){return this.jobs.get(id);}
  cancel(id:string){
    this.active.get(id)?.abort();
    const job=this.get(id);
    if(job?.state==='queued'){
      job.state=job.progress.stage='cancelled';
      job.progress.detail='已取消';
    }
    return job;
  }
  private retouches=new Set<Promise<unknown>>();
  async stop(){for(const id of this.active.keys())this.cancel(id);await Promise.allSettled([...this.retouches,this.tail]);}
  retouch(voiceId:string,sampleId:string,body:unknown,abort=AbortSignal.timeout(600000),authorize=()=>{}){
    if(this.active.size>=8)throw invalid();
    const id=randomUUID(),controller=new AbortController();
    this.active.set(id,controller);
    const signal=AbortSignal.any([controller.signal,abort]);
    const work=this.redraw(voiceId,sampleId,body,signal,authorize).finally(()=>{
      this.active.delete(id);
      this.retouches.delete(work);
    });
    this.retouches.add(work);
    return work;
  }

  private async redraw(voiceId:string,sampleId:string,body:unknown,signal:AbortSignal,authorize:()=>void){
    if(!asmrProfileId.test(voiceId)||!asmrSampleId.test(sampleId)||
      !body||typeof body!=='object'||Array.isArray(body)||
      Object.keys(body).some(k=>!['candidateIndex','referenceText','instructText','expectedRevision'].includes(k)))throw invalid();
    const {candidateIndex=0,instructText,referenceText,expectedRevision}=body as Record<string,unknown>;
    if(expectedRevision!==undefined&&(!Number.isSafeInteger(expectedRevision)||Number(expectedRevision)<1))throw invalid();
    if(!Number.isInteger(candidateIndex)||Number(candidateIndex)<0||Number(candidateIndex)>2)throw invalid();
    const h=this.host;
    return h.snapshot.runMutation(async lease=>{
      const check=()=>{signal.throwIfAborted();lease.assert();h.assertOwned?.();authorize();};
      check();
      const store=h.store(),sample=store.currentSample?.(sampleId);
      const c=store.asmrCandidates?.(voiceId).find(x=>x.sampleId===sampleId&&x.candidateIndex===candidateIndex);
      if(sample?.voiceId===voiceId&&expectedRevision!==undefined&&sample.revision!==expectedRevision)throw Error('voice-library-revision-conflict');
      if(!sample||sample.voiceId!==voiceId||sample.status!=='ready'||sample.language!=='zh-CN'||!c||
        !validAsmrCandidate(c)||!store.reviseSample)throw invalid();
      const instruction=safeText(instructText===undefined?c.lastInstruct:instructText,512);
      // Stored sample text can also come from the metadata editor.
      const requested=referenceText===undefined?sample.referenceText:referenceText;
      const text=c.bucket==='whisper'&&requested===lines.whisper[3]?lines.whisper[3]:safeText(requested,100);
      if(!/\p{Script=Han}/u.test(text))throw invalid();
      const sources=checked(join(h.dataRoot,'voice','sources')),library=checked(join(sources,'library'));
      const bytes=verifiedWav(library,c.audioDigest);
      if(pcmLength(bytes)<3*48000)throw invalid();
      checked(dirname(h.scratchRoot));
      await mkdir(h.scratchRoot,{recursive:true});
      const dir=await mkdtemp(join(checked(h.scratchRoot),'asmr-retouch-'));
      try{
        const promptAudioPath=join(checked(dir),'prompt.wav');
        await writeFile(promptAudioPath,bytes,{flag:'wx'});
        const wav=await h.gate.run(async()=>{
          check();
          await h.prepareGpu?.(true);
          let raw:Buffer;
          try{
            check();
            raw=await h.synthesizer({mode:'instruct',text,promptAudioPath,
              instructText:'You are a helpful assistant. '+instruction+'<|endofprompt|>'},signal);
          }finally{await h.releaseSynth?.();}
          check();
          if(!validRate(raw,text,c.bucket))throw Error('voice-asmr-quality');
          const file=join(checked(dir),'zh-'+c.bucket+'0.wav');
          await writeFile(file,raw,{flag:'wx'});
          const [heard]=await h.transcriber([file],signal);
          if(!heard||quality(raw,text,heard,c.bucket)<.55)throw Error('voice-asmr-quality');
          return h.postProcess?h.postProcess(raw,signal):raw;
        },signal);
        check();
        if(!validRate(wav,text,c.bucket))throw invalid();
        const staging=mkdtempSync(join(checked(sources),'.asmr-'));
        const created:string[]=[];
        try{
          const assets=await h.libraryAssets(staging);
          const {digest}=await assets.publishWav(wav);
          check();
          expose(staging,library,digest,created);
          return store.reviseSample(sampleId,sample.revision,{...sample,audioDigest:digest,referenceText:text},
            {...c,lastInstruct:instruction});
        }catch(error){
          for(const file of created)unlinkSync(file);
          throw error;
        }finally{cleanStage(staging);}
      }finally{
        try{await rm(checked(dir),{recursive:true,force:true,maxRetries:4});}
        catch{console.warn('voice-asmr-retouch-cleanup-failed');}
      }
    });
  }

  suggestName(folder:string,current?:Job){
    const names=this.list().filter(job=>job!==current&&this.active.has(job.jobId)&&job.state!=='cancelled').map(job=>job.profileName);
    let cursor:string|undefined;
    do{
      const page=this.host.listProfiles({limit:200,cursor});
      for(const profile of page.items)names.push(profile.name);
      cursor=page.nextCursor??undefined;
    }while(cursor);
    if(current&&!names.some(name=>nameKey(name)===nameKey(current.profileName)))return current.profileName;
    return suggestAsmrProfileName(folder,names);
  }
  start(body:unknown){
    if(!body||typeof body!=='object'||Array.isArray(body))throw invalid();
    const {folder,profileName,mode,buckets=['neutral'],includeZeroShotFallback=true}=body as Record<string,unknown>;
    if(mode!==undefined&&mode!=='dual_track'&&mode!=='full_emotions')throw invalid();
    if(profileName!=null&&(typeof profileName!=='string'||profileName.length>100||
      stripUnsafeVoiceCharacters(profileName)!==profileName||/[<>]/u.test(profileName)))throw invalid();
    const name=profileName?.trim()??'';
    if(typeof folder!=='string'||
      typeof includeZeroShotFallback!=='boolean'||!Array.isArray(buckets)||
      !buckets.length||buckets.length>5||new Set(buckets).size!==buckets.length||
      buckets.some(k=>typeof k!=='string'||!Object.hasOwn(lines,k))||this.active.size>=8)throw invalid();
    // Legacy callers may still request a custom subset without a mode.
    const selected:Bucket[]=mode==='full_emotions'?Object.keys(lines) as Bucket[]:mode==='dual_track'?['neutral']:buckets;
    const root=checked(folder);
    if(contains(root,this.host.scratchRoot)||contains(root,join(this.host.dataRoot,'voice'))||
      contains(this.host.scratchRoot,root)||contains(join(this.host.dataRoot,'voice'),root))throw invalid();
    const jobId=randomUUID(),controller=new AbortController();
    const job:Job={jobId,profileName:name||this.suggestName(root),state:'queued',results:[],skipped:[],
      progress:{stage:'queued',detail:'等待处理',completed:0,total:selected.length,clustersFound:0,acceptedCount:0,rejectedCount:0}};
    if(this.jobs.size>=64){
      const expired=this.list().reverse().find(j=>!this.active.has(j.jobId));
      if(expired)this.jobs.delete(expired.jobId);
    }
    this.jobs.set(jobId,job);
    this.active.set(jobId,controller);
    this.tail=this.tail.then(()=>this.run(job,root,selected,includeZeroShotFallback,controller.signal,!name));
    return job;
  }

  private async run(job:Job,root:string,buckets:Bucket[],fallback:boolean,abort:AbortSignal,autoName:boolean){
    const signal=AbortSignal.any([abort,AbortSignal.timeout(3600000)]);
    const h=this.host,p=job.progress;
    function stage(state:Stage,detail:string){job.state=p.stage=state;p.detail=detail;}
    const gpu=<T>(work:()=>Promise<T>)=>h.gate.run(async()=>{
      h.assertOwned?.();
      await h.prepareGpu?.();
      signal.throwIfAborted();
      return work();
    },signal);
    let scratch:string|undefined,warning='';
    try{
      signal.throwIfAborted();
      stage('scanning','扫描录音并提取语音片段');
      const files=await scan(root,signal);
      signal.throwIfAborted();
      checked(dirname(h.scratchRoot));
      await mkdir(h.scratchRoot,{recursive:true});
      const dir=scratch=await mkdtemp(join(checked(h.scratchRoot),'asmr-'));
      const report=await gpu(()=>h.analyzer(files,dir,buckets,signal,()=>stage('clustering','筛选主讲人并分析语气'),root,5));
      signal.throwIfAborted();
      if(!Array.isArray(report.candidates)||report.candidates.length>buckets.length*3||
        ![report.clustersFound,report.rejectedCount].every(n=>Number.isSafeInteger(n)&&n>=0))throw invalid();
      const names=new Set<string>();
      for(const c of report.candidates){
        if(!buckets.includes(c.bucket)||typeof c.file!=='string'||!new RegExp('^'+c.bucket+'-?[0-2]\\.wav$').test(c.file)||
          names.has(c.file))throw invalid();
        names.add(c.file);
        safeText(c.promptText,512);
      }
      stage('clustering','按主讲人和语气选样');
      p.clustersFound=report.clustersFound;
      p.rejectedCount=report.rejectedCount;
      const golden:{bucket:Bucket;wav:Buffer}[]=[];
      // One lease per round. No nested admissions. Release the synthesizer
      // before starting a fresh Whisper process, including on cancellation.
      const pending=new Map(buckets.map(key=>[key,report.candidates.filter(c=>c.bucket===key)]));
      function skip(bucket:Bucket,reason:string){
        job.skipped.push({bucket,label:lines[bucket][0],reason});
        pending.delete(bucket);
        p.completed++;
      }
      for(const [key,choices] of pending){
        if(choices.length>3)throw invalid();
        if(!choices.length)skip(key,'没有匹配的清晰日语参考');
      }
      for(let attempt=0;attempt<3&&pending.size;attempt++){
        const mode=attempt&&fallback?'zero_shot':'instruct';
        await gpu(async()=>{
          const batch:{bucket:Bucket;wav:Buffer;file:string}[]=[];
          try{
            for(const [bucket,choices] of pending){
              signal.throwIfAborted();
              const [label,,,text,instruction]=lines[bucket];
              const candidate=choices[attempt]??choices[0]!;
              const promptAudioPath=checked(join(dir,candidate.file),true);
              stage('distilling',label+(attempt?' · 重试':' · 合成中文'));
              const wav=await h.synthesizer({text,mode,promptAudioPath,...(mode==='instruct'?
                {instructText:'You are a helpful assistant. '+instruction+'<|endofprompt|>'}:{promptText:safeText(candidate.promptText,512)})},signal);
              signal.throwIfAborted();
              if(!validRate(wav,text,bucket)){p.rejectedCount++;continue;}
              const file=join(checked(dir),'zh-'+bucket+attempt+'.wav');
              await writeFile(file,wav,{flag:'wx'});
              batch.push({bucket,wav,file});
            }
          }finally{await h.releaseSynth?.();}
          signal.throwIfAborted();
          if(batch.length){
            stage('verifying','校验中文和语速');
            const transcripts=await h.transcriber(batch.map(x=>x.file),signal);
            signal.throwIfAborted();
            if(transcripts.length!==batch.length)throw invalid();
            for(const [i,{bucket,wav}] of batch.entries()){
              const score=quality(wav,lines[bucket][3],transcripts[i]!,bucket);
              if(score<.55){p.rejectedCount++;continue;}
              const output=h.postProcess?await h.postProcess(wav,signal):wav;
              if(!validRate(output,lines[bucket][3],bucket))throw invalid();
              golden.push({bucket,wav:output});
              job.results.push({bucket,label:lines[bucket][0],mode,quality:score});
              p.acceptedCount++;
              pending.delete(bucket);
              p.completed++;
            }
          }
          for(const [key,choices] of pending){
            if(attempt+1>=Math.max(fallback?2:1,Math.min(3,choices.length)))skip(key,'中文回听或语速未达标');
          }
        });
      }
      if(!golden.length)throw Error('no-speech');
      signal.throwIfAborted();
      stage('publishing','保存中文档案');
      await h.snapshot.runMutation(async lease=>{
        h.assertOwned?.();
        checked(h.dataRoot);
        const store=h.store();
        await h.libraryAssets(h.dataRoot);
        const sources=checked(join(h.dataRoot,'voice','sources'));
        const library=checked(join(sources,'library'));
        signal.throwIfAborted();
        const staging=mkdtempSync(join(sources,'.asmr-'));
        let staged=true;
        try{
          // Stage on the destination volume. The snapshot lease allows other
          // writers, so never infer ownership from a preflight existence test.
          const assets=await h.libraryAssets(staging);
          const id='voice_asmr_'+randomUUID().replaceAll('-','');
          const primary=golden.find(x=>x.bucket==='neutral')??golden.find(x=>x.bucket==='gentle')??golden[0]!;
          const samples:SampleInput[]=[];
          const candidates:(AsmrCandidate & {sampleIndex:number})[]=[];
          for(const [sampleIndex,item] of golden.entries()){
            const choices=report.candidates.filter(c=>c.bucket===item.bucket).slice(0,3);
            for(const [candidateIndex,c] of choices.entries()){
              signal.throwIfAborted();
              const file=checked(join(dir,c.file),true);
              const stat=lstatSync(file);
              if(stat.nlink!==1||stat.size>600000)throw invalid();
              const bytes=readFileSync(file);
              if(pcmLength(bytes)<3*48000)throw invalid();
              const promptText=safeText(c.promptText,512);
              const {digest}=await assets.publishWav(bytes);
              candidates.push({bucket:item.bucket,sampleIndex,candidateIndex,audioDigest:digest,promptText,lastInstruct:lines[item.bucket][4]});
            }
            signal.throwIfAborted();
            const [,emotion,delivery,referenceText]=lines[item.bucket];
            const asset=await assets.publishWav(item.wav);
            samples.push({voiceId:id,referenceText,audioDigest:asset.digest,language:'zh-CN',track:'zh-refined',
              emotion,delivery,status:'ready',isDefault:item===primary});
          }
          signal.throwIfAborted();
          const raw=report.rawClips===undefined?[]:report.rawClips;
          if(!Array.isArray(raw)||raw.length>5)throw invalid();
          for(const [index,clip] of raw.entries()){
            signal.throwIfAborted();
            if(typeof clip.file!=='string'||!/^raw-[0-4]\.wav$/.test(clip.file)||clip.file!==`raw-${index}.wav`)throw invalid();
            const file=checked(join(dir,clip.file),true);
            const stat=lstatSync(file);
            if(stat.nlink!==1||stat.size>600000)throw invalid();
            const bytes=readFileSync(file),size=pcmLength(bytes);
            if(size<3*48000||size>10*48000)throw invalid();
            const marker='[ASMR原声·喘息拟声]';
            const text=clip.promptText===''?'':safeText(clip.promptText,512);
            const referenceText=text&&text.length+marker.length+1<=512?marker+' '+text:marker;
            if(!validAsmrText(referenceText))throw invalid();
            const {digest}=await assets.publishWav(bytes);
            samples.push({voiceId:id,audioDigest:digest,referenceText,language:'ja',track:'ja-original',
              emotion:null,delivery:null,status:'ready',isDefault:false});
          }
          signal.throwIfAborted();
          lease.assert();h.assertOwned?.();
          // A profile may have been created or renamed during GPU work.
          if(autoName)job.profileName=this.suggestName(root,job);
          // No await between exposing immutable files and committing SQLite.
          const created:string[]=[];
          try{
            for(const {audioDigest} of [...samples,...candidates])expose(staging,library,audioDigest,created);
            for(const sample of samples){
              const from=checked(join(library,sample.audioDigest+'.wav'),true);
              if(sample.isDefault){
                const path=join(checked(sources),id+'.wav');
                const compat=join(staging,'default.wav');
                copyFileSync(from,compat,constants.COPYFILE_EXCL);
                linkSync(compat,path);
                created.push(path);
              }
            }
            rmSync(checked(staging),{recursive:true,maxRetries:4});
            staged=false;
            job.profile=store.publishChineseProfile(id,job.profileName,samples,candidates);
            job.rawAccepted=raw.length;
          }catch(error){
            const failures:unknown[]=[];
            for(const path of created.reverse())try{unlinkSync(path);}catch(e){failures.push(e);}
            if(failures.length)throw Error('publish-cleanup');
            throw error;
          }
        }finally{
          if(staged)try{rmSync(checked(staging),{recursive:true,maxRetries:4});}
          catch{throw Error('publish-cleanup');}
        }
      });
    }catch(error){
      if(error instanceof Error&&error.message==='publish-cleanup')warning=' 发布回滚清理失败，请检查声音库目录。';
      else if(error instanceof Error&&error.message==='voice-asmr-resident')p.detail='请先在声音工坊释放 VoiceStudio 显存，再重新提纯。';
      else if(p.stage==='publishing')p.detail='保存失败，请检查声音库和可用磁盘空间。';
      else if(!signal.aborted)p.detail=error instanceof Error&&error.message==='no-speech'?'没有通过校验的参考，请更换清晰日语录音。':
        p.stage==='scanning'?'扫描或语音分析失败，请检查目录、链接、文件数量和 CUDA 模型。':p.detail+'失败，请检查本地模型与显存。';
    }finally{
      if(scratch)try{await rm(checked(scratch),{recursive:true,force:true,maxRetries:4});}catch{warning+=' 临时目录清理失败。';}
      this.active.delete(job.jobId);
      if(job.profile)stage('ready','已生成中文档案'+warning);
      else if(signal.aborted)stage('cancelled','已取消'+warning);
      else stage('failed',p.detail+warning);
    }
  }
}

export function asmrRoute(service:AsmrDistillService,method:string,path:string,body:unknown){
  const base='/api/voice/asmr-distill/jobs';
  if(path===base&&method==='GET')return {status:200,body:{jobs:service.list()}};
  if(path===base&&method==='POST'){
    try{return {status:202,body:{job:service.start(body)}};}
    catch{return {status:400,body:{code:'voice-asmr-invalid'}};}
  }
  const parts=path.slice(base.length+1).split('/');
  const id=parts[0]!;
  const job=method==='GET'&&parts.length===1?service.get(id):
    method==='POST'&&parts.length===2&&parts[1]==='cancel'?service.cancel(id):undefined;
  return job?{status:200,body:{job}}:{status:404,body:{code:'voice-asmr-missing'}};
}

export function localAnalysis(project:string){
  async function execute<T>(dir:string,params:object,abort:AbortSignal,onCluster?:()=>void){
    abort.throwIfAborted();
    if(process.env.JG_TEST_CREDENTIAL_LOCKDOWN==='1')throw invalid();
    const src=JSON.parse(readFileSync(join(project,'tools/voice/config.local.json'),'utf8')).sources;
    const paths=Object.fromEntries(['ffmpeg','ffprobe','analysisRuntimeSite','analysisDependencies','vadOrtPythonPath',
      'speakerModel','expressionModel','whisperModel','vadModel'].map(k=>[k,resolve(project,src[k])]));
    const model=src.dereverbModel??(typeof src.rvcRoot==='string'&&src.rvcRoot+'/assets/uvr5_weights/onnx_dereverb_By_FoxJoy/vocals.onnx');
    let dereverbModel:string|undefined;
    if(src.enableDereverb===true&&model&&!('verify' in params)){
      if(typeof model!=='string'||model.split(/[\\/]/).includes('..')||!model.toLowerCase().endsWith('.onnx'))throw invalid();
      try{dereverbModel=checked(resolve(project,model),true);}
      catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    }
    const input=JSON.stringify({enableDereverb:!!dereverbModel,dereverbModel,...paths,...params,parent:process.pid,scratch:dir,device:'cuda',maxClipsPerBucket:3});
    if(Buffer.byteLength(input)>1048576)throw invalid();
    const signal=AbortSignal.any([abort,AbortSignal.timeout(3600000)]);
    return new Promise<T>((done,reject)=>{
      const proc=spawn(checked(resolve(project,src.analysisPython),true),['-I','-B','-X','utf8',checked(join(project,'apps/voice-worker/asmr_analyze.py'),true)],
        {cwd:checked(dir),windowsHide:true,env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,USERPROFILE:process.env.USERPROFILE,
          TEMP:dir,TMP:dir,NUMBA_CACHE_DIR:join(dir,'numba'),NUMBA_CACHE_LOCATOR_CLASSES:'UserProvidedCacheLocator',
          HF_HUB_OFFLINE:'1',MODELSCOPE_OFFLINE:'1',CUDA_VISIBLE_DEVICES:process.env.CUDA_VISIBLE_DEVICES}});
      let output='',diagnostic='';
      let killed=false;
      const kill=()=>{
        if(killed)return;
        killed=true;
        // bind_worker owns descendants via a kill-on-close Windows Job.
        if(proc.pid&&proc.exitCode===null)proc.kill('SIGKILL');
      };
      signal.addEventListener('abort',kill,{once:true});
      proc.stdin.on('error',kill);
      let failed=false;
      proc.on('error',()=>{failed=true;});
      proc.stderr.on('data',chunk=>{
        diagnostic=(diagnostic+chunk).slice(-4096);
        if(diagnostic.includes('JG_CLUSTER')){onCluster?.();onCluster=undefined;}
      });
      proc.stderr.on('error',kill);
      proc.stdout.on('error',kill);
      let bytes=0;
      proc.stdout.setEncoding('utf8').on('data',chunk=>{
        bytes+=Buffer.byteLength(chunk);
        if(bytes>1048576)kill();
        if(!killed)output+=chunk;
      });
      proc.on('close',code=>{
        signal.removeEventListener('abort',kill);
        if(failed||killed||code!==0||signal.aborted||output.length>1048576)return reject(invalid());
        try{done(JSON.parse(output));}catch{reject(invalid());}
      });
      proc.stdin.end(input);
    });
  }
  const analyzer:Host['analyzer']=(filePaths,dir,buckets,signal,cluster,folder,rawLimit)=>execute<Manifest>(dir,{filePaths,buckets,folder,rawLimit},signal,cluster);
  const transcriber:Host['transcriber']=async(verify,signal)=>(await execute<{texts:string[]}>(dirname(verify[0]!),{verify},signal)).texts;
  return {analyzer,transcriber};
}
