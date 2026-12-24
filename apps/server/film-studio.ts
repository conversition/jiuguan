import {randomUUID} from 'node:crypto';
import {lstatSync,mkdtempSync,rmSync,type BigIntStats} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {filmDuration,filmGaps,filmTracks,maxFilmClips,maxFilmMs,visualTrack,
  type FilmJob,type FilmProbe,type FilmProject,type FilmRequest,type FilmSource,type FilmState,
  type FilmVersion} from '../../packages/core/public/film.ts';
import type {Asset,MediaScope} from '../../packages/core/public/video.ts';
import {ensure,MediaError,type MediaAssets} from './media-assets.ts';
import {probeFilmSource,renderFilm} from './film-render.ts';
import {filmTimeline,type ActTimeline} from './film-timeline.ts';
import {voiceMixPath} from './video-production.ts';
import type {Scene} from './video-runner.ts';

const scope=z.object({
  sessionId:z.string().min(1).max(160),partition:z.enum(['nsf','nsfw']),messageId:z.number().int().positive(),
  sourceDigest:z.string().min(1).max(100),revision:z.number().int().positive()
}).strict();
const version=z.number().int().positive();
const time=z.number().int().min(0).max(maxFilmMs);
const gain=z.number().min(0).max(2),unit=z.number().min(0).max(1);
const track=z.object({muted:z.boolean(),gain}).strict();
const clip=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),assetId:z.string().uuid(),track:z.enum(filmTracks),
  startMs:time,durationMs:time.min(1),inMs:time,gain,fadeInMs:time,fadeOutMs:time,
  loop:z.boolean(),muted:z.boolean(),x:unit,y:unit,scale:unit.min(.1),opacity:unit
}).strict();
const project=z.object({
  name:z.string().trim().min(1).max(80),
  endMs:time.optional(),
  format:z.object({ratio:z.enum(['16:9','9:16','1:1']),height:z.union([z.literal(720),z.literal(1080)]),
    fps:z.union([z.literal(24),z.literal(25),z.literal(30)])}).strict(),
  tracks:z.object({picture:track,overlay:track,dialogue:track,ambient:track,foley:track,bgm:track}).strict(),
  clips:z.array(clip).max(maxFilmClips)
}).strict();
const request=z.discriminatedUnion('action',[
  z.object({action:z.literal('filmState'),scope,version:version.optional()}).strict(),
  z.object({action:z.literal('filmTimeline'),scope}).strict(),
  z.object({action:z.literal('filmProbe'),scope,assetId:z.string().uuid()}).strict(),
  z.object({action:z.literal('filmSave'),scope,project,expectedVersion:z.number().int().nonnegative()}).strict(),
  z.object({action:z.literal('filmRender'),scope,version,allowGaps:z.boolean()}).strict(),
  z.object({action:z.literal('filmStatus'),scope}).strict(),
  z.object({action:z.literal('filmCancel'),scope,id:z.string().uuid()}).strict()
]);
type Host={bin:()=>string;scene:(scope:MediaScope)=>Scene};
type Input=FilmProbe&{file:string;mime:string;stamp:string};
type Run={scope:MediaScope;job:FilmJob;controller:AbortController};
const keyOf=(s:MediaScope)=>JSON.stringify([s.sessionId,s.partition]);
const conflict='工程版本已变化，请先核对新版本。';
function stampOf(asset:Asset,stat:BigIntStats){
  ensure(Number(stat.size)===asset.size,'素材文件已变化，请重新导入');
  return [stat.size,stat.mtimeNs,stat.ino].join(':');
}

function checkTimeline(p:FilmProject){
  ensure(filmDuration(p)<=maxFilmMs,'单部影片最多一小时');
  const ids=new Set<string>();
  const ends=new Map<string,number>();
  for(const c of [...p.clips].sort((a,b)=>a.startMs-b.startMs)){
    ensure(!ids.has(c.id),'片段编号重复');
    ids.add(c.id);
    ensure(c.durationMs>=100||visualTrack(c.track)&&!c.inMs,'仅静帧支持短于 100 毫秒的片段');
    ensure(c.fadeInMs+c.fadeOutMs<=c.durationMs,'淡入与淡出合计不能超过片长');
    if(!visualTrack(c.track))continue;
    ensure(!c.loop,'画面轨不支持循环');
    ensure((ends.get(c.track)??0)<=c.startMs,'同一画面轨的片段不能重叠，请移动或放到叠加轨');
    ends.set(c.track,c.startMs+c.durationMs);
  }
}

export function validateFilmProject(value:unknown){
  const parsed=project.parse(value);
  checkTimeline(parsed);
  return parsed;
}

// Project versions retain asset IDs only. Scope is the current entry ticket,
// while ownership of every source is rechecked independently at point of use.
export class FilmStudio {
  private active=new Map<string,Run>();
  busyForArt(session:string,partition:string){
    return [...this.active.values()].some(({scope})=>scope.sessionId===session&&scope.partition===partition);
  }
  private epochs=new Map<string,number>();
  constructor(private assets:MediaAssets,private host:Host,private plan:(s:MediaScope)=>Promise<ActTimeline>){
    assets.db.exec(`
      CREATE TABLE IF NOT EXISTS film_versions(
        session TEXT, partition TEXT, version INTEGER, summary TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(session,partition,version));
      CREATE TABLE IF NOT EXISTS film_jobs(session TEXT, partition TEXT, data TEXT NOT NULL, PRIMARY KEY(session,partition));
      CREATE TABLE IF NOT EXISTS film_probes(asset TEXT PRIMARY KEY, stamp TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS film_published_mix ON voice_score(json_extract(data,'$.mix.id'));
      CREATE TRIGGER IF NOT EXISTS film_probe_cleanup AFTER DELETE ON assets
        BEGIN DELETE FROM film_probes WHERE asset=OLD.id; END;
    `);
  }
  deleteSession(id:string){
    this.epochs.set(id,(this.epochs.get(id)??0)+1);
    for(const [key,run] of this.active)if(run.scope.sessionId===id){
      this.active.delete(key);
      run.controller.abort();
    }
    this.assets.db.prepare('DELETE FROM film_versions WHERE session=?').run(id);
    this.assets.db.prepare('DELETE FROM film_jobs WHERE session=?').run(id);
    // VideoRunner follows with MediaAssets.deleteSession, including film outputs.
  }
  private current(s:MediaScope){
    const row=this.assets.db.prepare('SELECT MAX(version) AS version FROM film_versions WHERE session=? AND partition=?')
      .get(s.sessionId,s.partition);
    return Number(row?.version??0);
  }
  private read(s:MediaScope,v:number):FilmProject{
    const row=this.assets.db.prepare('SELECT data FROM film_versions WHERE session=? AND partition=? AND version=?')
      .get(s.sessionId,s.partition,v);
    ensure(row,'没有这个工程版本');
    return project.parse(JSON.parse(String(row.data)));
  }
  private save(s:MediaScope,p:FilmProject,expected:number){
    ensure(this.current(s)===expected,conflict);
    const data=JSON.stringify(p);
    if(expected&&JSON.stringify(this.read(s,expected))===data)return {version:expected};
    const summary:FilmVersion={version:expected+1,name:p.name,created:Date.now(),durationMs:filmDuration(p),clips:p.clips.length};
    const result=this.assets.db.prepare('INSERT OR IGNORE INTO film_versions VALUES(?,?,?,?,?)')
      .run(s.sessionId,s.partition,summary.version,JSON.stringify(summary),data);
    ensure(result.changes===1,conflict);
    return {version:summary.version};
  }
  private kind(s:MediaScope,a:Asset):FilmSource['kind']|undefined{
    if(!a.sessionId)return !a.voiceMix&&!a.partition&&!a.messageId?'upload':undefined;
    if(a.sessionId!==s.sessionId||a.partition!==s.partition||!a.messageId||!a.identity)return;
    if(a.mime.startsWith('image/'))return 'still';
    if(a.mime.startsWith('video/'))return a.takeId?'take':'export';
    // Aligned dialogue for a cloud shot and retired mix files can remain in
    // the asset directory. Only a published voice-score pointer authorizes a mix.
    if(a.voiceMix&&a.mime==='audio/wav'&&a.revision&&this.assets.db.prepare(`
      SELECT 1 FROM voice_score WHERE json_extract(data,'$.mix.id')=?
        AND json_extract(scope,'$.sessionId')=? AND json_extract(scope,'$.partition')=?
        AND json_extract(scope,'$.messageId')=? AND json_extract(scope,'$.revision')=?
        AND json_extract(scope,'$.identity')=?`).get(a.id,s.sessionId,s.partition,a.messageId,a.revision,a.identity))
      return 'mix';
  }
  private source(s:MediaScope,id:string){
    const asset=this.assets.get(id);
    ensure(this.kind(s,asset),'请从当前会话、分区及已发布的混音中选择素材');
    const file=this.assets.path(asset);
    return {asset,file,stamp:stampOf(asset,lstatSync(file,{bigint:true}))};
  }
  private async probe(s:MediaScope,id:string,signal:AbortSignal,check:()=>void):Promise<Input>{
    signal.throwIfAborted();
    const {file,asset,stamp}=this.source(s,id);
    const row=this.assets.db.prepare('SELECT data FROM film_probes WHERE asset=? AND stamp=?').get(id,stamp);
    const info:FilmProbe=row?JSON.parse(String(row.data)):await probeFilmSource(this.host.bin(),file,asset.mime,signal);
    if(asset.voiceMix){
      // FFmpeg's container summary rounds to centiseconds. Keep the published
      // edit length when the probe confirms it within that rounding range.
      const published=this.assets.db.prepare("SELECT json_extract(data,'$.mix.durationMs') AS duration FROM voice_score WHERE json_extract(data,'$.mix.id')=?").get(id);
      const exact=Number(published?.duration);
      if(Number.isSafeInteger(exact)&&Math.abs(info.durationMs-exact)<=5)info.durationMs=exact;
    }
    if(!row){
      signal.throwIfAborted();
      check();
      ensure(this.source(s,id).stamp===stamp,'素材已变化，请重新读取');
      this.assets.db.prepare('INSERT OR REPLACE INTO film_probes VALUES(?,?,?)').run(id,stamp,JSON.stringify(info));
    }
    return {...info,mime:asset.mime,file,stamp};
  }
  private async inputs(s:MediaScope,p:FilmProject,signal:AbortSignal,check:()=>void){
    checkTimeline(p);
    const inputs=new Map<string,Input>();
    for(const c of p.clips){
      const source=inputs.get(c.assetId)??await this.probe(s,c.assetId,signal,check);
      inputs.set(c.assetId,source);
      ensure(visualTrack(c.track)?source.hasVideo:source.hasAudio,'素材与轨道类型不匹配');
      if(source.mime.startsWith('image/')){
        ensure(!c.inMs,'静帧不支持入点裁剪');
      }else{
        ensure(c.durationMs>=100,'音视频片段至少 100 毫秒');
        ensure(c.inMs<source.durationMs&&(c.loop||c.inMs+c.durationMs<=source.durationMs),'片段超出素材时长，请调整入点、时长或启用音频循环');
      }
    }
    return inputs;
  }
  private recheck(s:MediaScope,inputs:Map<string,Input>,identity:string){
    const owners=new Map<number,string>();
    for(const [id,input] of inputs){
      const {asset,stamp}=this.source(s,id);
      ensure(stamp===input.stamp,'素材已变化，请重新检查');
      if(asset.messageId&&asset.identity){
        const expected=asset.messageId===s.messageId?identity:owners.get(asset.messageId);
        ensure(!expected||expected===asset.identity,'同一幕的素材来源不一致');
        owners.set(asset.messageId,asset.identity);
      }
    }
    if(!owners.size)owners.set(s.messageId,identity);
    return [...owners].map(([messageId,identity])=>({messageId,identity}));
  }
  private async timeline(s:MediaScope,identity:string,signal:AbortSignal,check:()=>void){
    const {sessionId,partition,messageId,revision,sourceDigest}=s;
    const key=JSON.stringify({sessionId,partition,messageId,revision,sourceDigest,identity});
    const published=()=>this.assets.db.prepare("SELECT json_extract(data,'$.mix.id') AS id FROM voice_score WHERE scope=?").get(key)?.id;
    const durationMs=Math.max(0,...this.host.scene(s).act.content.beats.map(b=>b.startMs+b.durationMs));
    ensure(durationMs>=100&&durationMs<=maxFilmMs,'请检查本幕时长，单部影片最长一小时');
    const plan=await this.plan(s);
    signal.throwIfAborted();check();
    const current=published(),mixId=current?String(current):undefined;
    if(mixId)voiceMixPath(this.assets,s,identity,mixId);
    const inputs=new Map<string,Input>();
    const result=await filmTimeline(plan,durationMs,mixId,async id=>{
      const input=inputs.get(id)??await this.probe(s,id,signal,check);
      inputs.set(id,input);
      const asset=this.assets.get(id),kind=this.kind(s,asset);
      ensure(kind,'素材已失效，请刷新');
      const {name,size,mime,act,messageId,revision}=asset;
      const {hasAudio,hasVideo,durationMs}=input;
      return {id,name,size,mime,act,messageId,revision,kind,hasAudio,hasVideo,durationMs};
    });
    signal.throwIfAborted();check();
    ensure(published()===current,'发布音轨已变化，请重新预览');
    this.recheck(s,inputs,identity);
    return result;
  }
  private async state(s:MediaScope,requested:number|undefined,signal:AbortSignal,check:()=>void):Promise<FilmState>{
    const lookup=this.assets.db.prepare('SELECT stamp,data FROM film_probes WHERE asset=?');
    // A portable project intentionally leaves machine-specific probe stamps
    // behind. Rebuild only those needed for the selected saved version.
    const selected=requested??this.current(s);
    const needed=new Set(selected?this.read(s,selected).clips.map(c=>c.assetId):[]);
    for(const id of needed){
      if(lookup.get(id))continue;
      try{await this.probe(s,id,signal,check);}
      catch{signal.throwIfAborted();check();} // Missing sources remain editable.
    }
    // An unsaved draft or an undo step can refer to a previously probed asset
    // outside the current version. For those only stat cache hits.
    const catalog=this.assets.list(s.sessionId,s.partition);
    const cached=catalog.flatMap(asset=>{
      const row=lookup.get(asset.id);
      return row&&this.kind(s,asset)?[{asset,row}]:[];
    });
    const probes=new Map<string,FilmProbe|null>();
    for(let i=0;i<cached.length;i+=8){
      signal.throwIfAborted();
      await Promise.all(cached.slice(i,i+8).map(async({asset,row})=>{
        try{
          const stamp=stampOf(asset,await this.assets.inspect(asset));
          probes.set(asset.id,stamp===row.stamp?JSON.parse(String(row.data)):null);
        }catch{probes.set(asset.id,null);} // A damaged asset must not prevent opening a draft for repair.
      }));
    }
    signal.throwIfAborted();
    check();
    const versions=this.assets.db.prepare('SELECT summary FROM film_versions WHERE session=? AND partition=? ORDER BY version DESC')
      .all(s.sessionId,s.partition).map(row=>JSON.parse(String(row.summary)) as FilmVersion);
    const version=versions[0]?.version??0;
    const p=requested||version?this.read(s,requested??version):undefined;
    const used=new Set(p?.clips.map(c=>c.assetId));
    const sources:FilmSource[]=[];
    // Re-evaluate visibility and mix publication after asynchronous I/O.
    for(const asset of cached.length?this.assets.list(s.sessionId,s.partition):catalog){
      const kind=this.kind(s,asset);
      if(!kind)continue;
      const {id,name,size,mime,messageId,revision,act}=asset;
      const info=probes.get(id);
      if(info===null||used.has(id)&&!info)continue;
      if(used.has(id)){
        try{this.assets.get(id);}catch{continue;}
      }
      sources.push({id,name,size,mime,messageId,revision,act,kind,...info});
    }
    const outputs=this.assets.filmOutputs(s.sessionId,s.partition);
    return {version,versions,project:p,sources,outputs,job:this.status(s,outputs)};
  }
  private status(s:MediaScope,outputs?:FilmState['outputs']):FilmJob|undefined{
    const live=this.active.get(keyOf(s));
    if(live)return {...live.job};
    const row=this.assets.db.prepare('SELECT data FROM film_jobs WHERE session=? AND partition=?').get(s.sessionId,s.partition);
    if(!row)return;
    const job=JSON.parse(String(row.data)) as FilmJob;
    if(job.status==='running')return {...job,status:'failed',error:'服务曾中断，请核对历史成片后再导出'};
    if(job.outputId&&!(outputs??this.assets.filmOutputs(s.sessionId,s.partition)).some(o=>o.id===job.outputId))return;
    return job;
  }
  private persist({scope:s,job}:Run){
    this.assets.db.prepare('INSERT OR REPLACE INTO film_jobs VALUES(?,?,?)').run(s.sessionId,s.partition,JSON.stringify(job));
  }
  private async render(run:Run,p:FilmProject,check:()=>void,identity:string){
    const {scope:s,job,controller:{signal}}=run;
    let dir:string|undefined;
    try{
      const inputs=await this.inputs(s,p,signal,check);
      signal.throwIfAborted();
      check();
      this.recheck(s,inputs,identity);
      dir=mkdtempSync(join(this.assets.root,'film-'));
      const file=join(dir,'film.mp4');
      await renderFilm(this.host.bin(),p,inputs,file,signal,ms=>{
        if(!signal.aborted)job.progressMs=Math.max(job.progressMs,Math.min(job.durationMs,Math.round(ms)));
      });
      signal.throwIfAborted();
      check();
      const owners=this.recheck(s,inputs,identity);
      const name='合片-'+p.name.replace(/[\\/:"<>|?*\x00-\x1f]/g,'_')+'-v'+job.version+'.mp4';
      const output={id:randomUUID(),name,version:job.version,created:Date.now(),durationMs:job.durationMs};
      this.assets.archiveFilm(file,{sessionId:s.sessionId,partition:s.partition,owners,output});
      job.outputId=output.id;job.progressMs=job.durationMs;job.status='ready';
    }catch(e){
      job.status=signal.aborted?'cancelled':'failed';
      if(!signal.aborted)job.error=e instanceof MediaError?e.message:'合片未完成，请检查素材与本机 FFmpeg';
    }finally{
      if(dir)try{rmSync(dir,{recursive:true,force:true});}catch{/* A file lock cannot invalidate an archived movie. */}
      if(this.active.get(keyOf(s))===run){
        this.active.delete(keyOf(s));
        this.persist(run);
      }
    }
  }
  async command(body:unknown,signal=new AbortController().signal){
    const cmd:FilmRequest=request.parse(body),s=cmd.scope,key=keyOf(s);
    const epoch=this.epochs.get(s.sessionId);
    const identity=this.host.scene(s).identity;
    const check=()=>ensure(epoch===this.epochs.get(s.sessionId)&&identity===this.host.scene(s).identity,'会话或剧本已变化，请重新打开');
    signal.throwIfAborted();
    switch(cmd.action){
      case 'filmState':return this.state(s,cmd.version,signal,check);
      case 'filmTimeline':return this.timeline(s,identity,signal,check);
      case 'filmStatus':return {job:this.status(s)};
      case 'filmProbe':{
        const {durationMs,hasVideo,hasAudio}=await this.probe(s,cmd.assetId,signal,check);
        return {durationMs,hasVideo,hasAudio};
      }
      case 'filmSave':{
        ensure(cmd.expectedVersion===this.current(s),conflict);
        const inputs=await this.inputs(s,cmd.project,signal,check);
        signal.throwIfAborted();check();
        this.recheck(s,inputs,identity);
        return this.save(s,cmd.project,cmd.expectedVersion);
      }
      case 'filmCancel':{
        const run=this.active.get(key);
        ensure(run&&run.job.id===cmd.id,'此任务已结束或已更换');
        run.controller.abort();
        run.job.status='cancelled';
        return {job:{...run.job}};
      }
      case 'filmRender':{
        ensure(!this.active.has(key),'当前工程已有合片任务');
        ensure(!this.active.size,'本机已有合片在运行，请等待完成后重试');
        ensure(cmd.version===this.current(s),conflict);
        const p=this.read(s,cmd.version);
        checkTimeline(p);
        ensure(p.clips.some(c=>visualTrack(c.track)&&!p.tracks[c.track].muted&&c.opacity>0),'请先加入可见画面');
        ensure(cmd.allowGaps||!filmGaps(p).length,'主画面存在空档，请先明确允许黑场');
        const job:FilmJob={id:randomUUID(),status:'running',version:cmd.version,durationMs:filmDuration(p),progressMs:0};
        const run={scope:s,job,controller:new AbortController()};
        this.persist(run);
        this.active.set(key,run);
        // The renderer owns its cancellation signal. Closing the editor or the
        // response stream does not cancel a confirmed background export.
        void this.render(run,p,check,identity).catch(()=>{});
        return {job:{...job}};
      }
    }
  }
}
