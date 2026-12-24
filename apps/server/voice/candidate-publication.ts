import {createHash} from 'node:crypto';
import {link, lstat, readFile, realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {migrateVoiceLibrary,VoiceLibraryStore} from './library-store.ts';
import {migrateRenderV8} from './render-v8-store.ts';
import {VoiceLibraryAssets} from './library-assets.ts';
import {commitCandidateSample} from './candidate-commit.ts';
import {prepareVoiceCandidate,previewVoiceCandidate,type CandidatePreviewInput,type ConfirmedCandidateInput,type CandidateSource} from './candidate-reference.ts';
import type {VoiceSnapshotGate} from './snapshot-gate.ts';
import {commitTrialSample,migrateTrialLibrary,trialSourceKey,type TrialSource} from './trial-library.ts';

/** The host owns the process lock, authentication, and a gate shared with all
 * voice writers and snapshot capture. No migration occurs on construction. */
export class CandidatePublicationService {
  private busy=false;
  private readonly idleWaiters:Array<()=>void>=[];
  private constructor(private readonly dataRoot:string,private readonly ffmpeg:string,private readonly imports:CandidateSource,
    private readonly gate:VoiceSnapshotGate,private readonly db:DatabaseSync) {}
  static async open(config:{dataRoot:string;ffmpeg:string;imports:CandidateSource;gate:VoiceSnapshotGate}) {
    if(!config||!isAbsolute(config.dataRoot)||!isAbsolute(config.ffmpeg)||!config.imports||!config.gate)throw new Error('voice-publication-config-invalid');
    const dir=await realpath(join(config.dataRoot,'voice')),file=join(dir,'voice.sqlite'),stat=await lstat(file),actual=await realpath(file),r=relative(dir,actual);
    if(!stat.isFile()||stat.isSymbolicLink()||!r||r==='..'||r.startsWith('..'+sep)||isAbsolute(r))throw new Error('voice-publication-storage-invalid');
    const db=new DatabaseSync(actual);
    try {
      const appId=Number(db.prepare('PRAGMA application_id').get()?.application_id),version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
      if(appId!==1246189135||![5,6,7,8,9,10].includes(version))throw new Error('voice-publication-schema-unsupported');
      db.exec('PRAGMA busy_timeout=5000');
      return new CandidatePublicationService(config.dataRoot,config.ffmpeg,config.imports,config.gate,db);
    } catch(error) {db.close();throw error;}
  }
  private async exclusive<T>(work:()=>Promise<T>):Promise<T> {
    if(this.busy)throw new Error('voice-publication-busy');this.busy=true;
    try{return await work();}finally{this.busy=false;for(const done of this.idleWaiters.splice(0))done();}
  }
  /** Synchronous schema upgrade with an exclusive gate; if interrupted at v6,
   * the next explicit action resumes v6→v7 without rewriting old data. */
  private upgrade() {
    let lease:ReturnType<VoiceSnapshotGate['beginCapture']>;
    try {lease=this.gate.beginCapture();}catch{throw new Error('voice-publication-busy');}
    try {lease.assert();migrateVoiceLibrary(this.db);migrateRenderV8(this.db);lease.assert();} finally {lease.release();}
  }
  async createProfile(name:string) {
    if(typeof name!=='string'||!name.trim()||name.length>100||/[\u0000-\u001f]/u.test(name))throw new Error('voice-library-invalid');
    return this.exclusive(async()=>{this.upgrade();return this.gate.runMutation(async lease=>{lease.assert();return new VoiceLibraryStore(this.db).createDraftProfile(name);});});
  }
  async ensureImportProfile(jobId:string,name:string) {
    return this.exclusive(async()=>{this.upgrade();return this.gate.runMutation(async lease=>{lease.assert();return new VoiceLibraryStore(this.db).ensureImportProfile(jobId,name);});});
  }
  hasTrial(source:TrialSource){
    if(![8,9,10].includes(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)))return false;
    return !!this.db.prepare('SELECT 1 FROM voice_library_trial_sources WHERE source_key=?').get(trialSourceKey(source));
  }
  /** Only for trusted background orchestration: source and current mapping
   * are resolved by the host, never accepted from an HTTP request. */
  async publishTrial(source:TrialSource,verify:()=>Promise<{digest:string}>,assertCurrent:()=>void){
    return this.exclusive(async()=>{
      this.upgrade();
      if(![8,9,10].includes(Number(this.db.prepare('PRAGMA user_version').get()?.user_version))){
        let lease:ReturnType<VoiceSnapshotGate['beginCapture']>;
        try{lease=this.gate.beginCapture();}catch{throw new Error('voice-publication-busy');}
        try{lease.assert();migrateTrialLibrary(this.db);lease.assert();}finally{lease.release();}
      }
      const existing=this.db.prepare('SELECT 1 FROM voice_library_trial_sources WHERE source_key=?').get(trialSourceKey(source));
      if(existing)return null;
      return this.gate.runMutation(async lease=>{
        assertCurrent();const asset=await verify();
        if(asset.digest!==source.audioDigest)throw new Error('voice-trial-asset-changed');
        assertCurrent();lease.assert();return commitTrialSample(this.db,source);
      });
    });
  }
  async preview(input:CandidatePreviewInput) {
    return this.exclusive(()=>previewVoiceCandidate({dataRoot:this.dataRoot,ffmpeg:this.ffmpeg,imports:this.imports},input));
  }
  async publish(input:ConfirmedCandidateInput, beforeCommit?:()=>void) {
    return this.exclusive(async()=>{
      this.upgrade();
      if(!input || typeof input.voiceId!=='string' || !this.db.prepare('SELECT id FROM voice_packs WHERE id=? UNION ALL SELECT id FROM voice_library_drafts WHERE id=?').get(input.voiceId,input.voiceId))throw new Error('voice-candidate-commit-profile-missing');
      return prepareVoiceCandidate({dataRoot:this.dataRoot,ffmpeg:this.ffmpeg,imports:this.imports,gate:this.gate,commit:async(sample,provenance)=>{
        beforeCommit?.();
        const stored=commitCandidateSample(this.db,sample,provenance);
        // A draft becomes bindable after its first explicitly confirmed sample.
        // A crash after linking but before promotion is safe to retry: existing
        // target is accepted only if its bytes match the same fixed digest.
        const draft=this.db.prepare('SELECT 1 FROM voice_library_drafts WHERE id=?').get(sample.voiceId);
        if(draft){
          const asset=await (await VoiceLibraryAssets.open(this.dataRoot)).verify(sample.audioDigest);
          const target=join(this.dataRoot,'voice','sources',`${sample.voiceId}.wav`);
          try{await link(asset.path,target);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
          const stat=await lstat(target),actual=await realpath(target),root=await realpath(join(this.dataRoot,'voice','sources')),r=relative(root,actual);
          if(!stat.isFile()||stat.isSymbolicLink()||!r||r==='..'||r.startsWith('..'+sep)||isAbsolute(r)||stat.size>10*1024*1024
            ||createHash('sha256').update(await readFile(actual)).digest('hex')!==sample.audioDigest)throw new Error('voice-publication-reference-conflict');
          beforeCommit?.();
          new VoiceLibraryStore(this.db).promoteDraftProfile(sample.voiceId,stored.sampleId,sample.audioDigest);
        }
        return stored;
      }},input);
    });
  }
  isBusy(){return this.busy;}
  async drain(){while(this.busy)await new Promise<void>(done=>this.idleWaiters.push(done));}
  close(){if(this.busy)throw new Error('voice-publication-busy');this.db.close();}
}
