import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {prepareCuts,resolveVideoRefs,type Cut} from '../../packages/core/public/video-cuts.ts';
import {videoArtPreset,continuityPrompt,continuityRefs,referenceProblem,type MediaScope,type Asset,type Take,type LookMap,type LookSource,type VideoDraft,
  type ProductionOptions,type ProductionPlan,type ProductionState,type Coverage} from '../../packages/core/public/video.ts';
import {byPerformanceTime,type ScreenplayH3Clip,type ScriptBeat} from '../../packages/core/public/screenplay.ts';
import {windows} from './screenplay-h3.ts';
import {absoluteSpans,clipBeatSpans,executionSpans,intersectSpans,mergeRanges,spansForWindow,subtractRanges,type BeatSpan} from '../../packages/core/public/shot-groups.ts';
import {ensure,MediaError,type MediaAssets} from './media-assets.ts';
import type {ProgressSink} from './comfy-monitor.ts';
import type {Scene} from './video-runner.ts';

export const breathPlan=z.array(z.object({beatId:z.string().min(1).max(160),voiceId:z.string().min(1).max(160),
  sampleId:z.string().min(1).max(160),revision:z.number().int().positive()})).max(256);
export function voiceMixPath(assets:MediaAssets,s:MediaScope,identity:string,id:string){
  const a=assets.get(id);
  ensure(a.category==='audio'&&a.mime==='audio/wav'&&a.voiceMix===true&&a.identity===identity&&a.sessionId===s.sessionId&&
    a.partition===s.partition&&a.messageId===s.messageId&&a.revision===s.revision,'混音已失效，请在声音演绎中重新发布本幕混音');
  // A WAV can outlive publication (withdrawal, replacement or a concurrent edit
  // during publication). Only the current published pointer authorizes reuse.
  const {sessionId,partition,messageId,revision,sourceDigest}=s;
  const key=JSON.stringify({sessionId,partition,messageId,revision,sourceDigest,identity});
  const live=assets.db.prepare("SELECT 1 FROM voice_score WHERE scope=? AND json_extract(data,'$.mix.id')=?").get(key,id);
  ensure(live,'已发布混音已撤销或更换，请刷新本幕并重新选择音轨');
  return assets.path(a);
}
function voiceBlocker(status:string){
  switch(status){
    case 'waiting-resource':return '配音等待显存，请释放显存后在声音工坊重试配音，再检查并续做';
    case 'waiting-runtime':return '声音推理尚未启用，请在声音控制窗启用后续做';
    case 'waiting-source':return '配音等待会话恢复，请打开对应会话后续做';
    case 'ready':case 'queued':case 'running':return '';
    default:return '配音未完成，请在声音工坊检查任务，或选择无配音继续';
  }
}
export const productionOptions=z.object({
  framesOnly:z.boolean().optional(),
  mixId:z.string().uuid().optional(),breaths:breathPlan.optional(),
  pins:z.array(z.object({
    id:z.string().min(1).max(160),name:z.string().min(1).max(160),
    appearance:z.string().trim().max(700),outfit:z.string().trim().max(600)
  }).strict()).max(8).optional(),
  scripts:z.boolean(),styleId:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  voiceId:z.string().min(1).max(160).optional(),voiceJob:z.string().min(1).max(160).optional(),
  quality:z.enum(['preview','standard','refine']),ratio:z.enum(['16:9','9:16','1:1']),export:z.boolean(),inherit:z.boolean(),allowGaps:z.boolean()
}).strict().refine(o=>[o.mixId,o.voiceId,o.voiceJob].filter(Boolean).length<=1)
  .refine(o=>!o.framesOnly||!!o.styleId&&!o.scripts&&!o.export&&!o.inherit&&!o.pins?.length&&!o.breaths?.length&&!o.voiceId&&!o.voiceJob&&!o.mixId);
export type ProductionHooks={
  script:(scope:MediaScope,ids:string[],signal:AbortSignal,spans:BeatSpan[],windows:BeatSpan[][])=>Promise<string>;
  still:(scope:MediaScope,clip:string,role:'first'|'last',style:string,signal:AbortSignal,report:ProgressSink,aspectPreset:typeof videoArtPreset[Take['ratio']])=>Promise<string>;
  voiceJob:(scope:MediaScope,voiceId:string,signal:AbortSignal)=>Promise<string>;
  audioStatus:(scope:MediaScope,id:string)=>string;
  validateAudio?:(s:MediaScope,id:string)=>Promise<void>;
  preflight:(s:MediaScope,o:ProductionOptions)=>Promise<void>;
};
type Snapshot={scene:Scene;assets:Asset[];takes:Take[];cast:LookSource[];looks:LookMap;drafts:Record<string,VideoDraft>};
type Host={scene:(s:MediaScope)=>Scene;hydrate?:(s:MediaScope,scene:Scene)=>Promise<unknown>;take:(s:MediaScope,id:string)=>Take|undefined;snapshot:(s:MediaScope)=>Snapshot;dispatch:(body:object,signal:AbortSignal)=>Promise<any>;hooks?:ProductionHooks};
type Run={progress?:ProductionState['progress'];s:MediaScope;state:ProductionState;cancel:AbortController};
const digest=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex');
const ordered=(scene:Scene)=>[...scene.clips].sort((a,b)=>a[1].startMs-b[1].startMs);
const clips=(source:Snapshot)=>prepareCuts(ordered(source.scene).map(([key,clip])=>({key,clip})),
  source.scene.act,source.assets,source.takes,source.cast,{projection:source.scene.projection});
function draft(source:Snapshot,cut:Cut,o:ProductionOptions):VideoDraft{
  const d=source.drafts[cut.key]??{engine:'h3',strict:false,audio:false,preset:'close',ratio:o.ratio,resolution:'720p',
    prompt:cut.clip.prompt,manualRefs:false,refs:cut.refs.filter(r=>r.role!=='last')};
  return {...resolveVideoRefs(d,cut),quality:o.framesOnly?d.quality:o.quality};
}
function missingFrames(d:VideoDraft,source:Snapshot){
  const roles:('first'|'last')[]=[];
  if(!d.refs.some(r=>r.role==='first')&&!(d.preset==='turn'&&d.refs.some(r=>source.assets.some(a=>a.id===r.id&&a.category==='video'))))roles.push('first');
  if(['pair','rebound'].includes(d.preset)&&!d.refs.some(r=>r.role==='last'))roles.push('last');
  return roles.filter(role=>d.frameState?.[role].mode!=='empty');
}

// Subtract actual windows before consulting beat IDs. A beat can contain
// several cuts, and a padded H3 render must never fill a neighbouring hole.
function missingScripts(scene:Scene){
  const beats=scene.act.content.beats,projection=scene.projection;
  const timeline=mergeRanges(beats.map(b=>({startMs:b.startMs,endMs:b.startMs+b.durationMs})));
  const gaps=projection?.coverage.h3.gaps??subtractRanges(timeline,[...scene.clips.values()]
    .flatMap(c=>absoluteSpans(beats,clipBeatSpans(beats,c))));
  const planned=projection?.shots.flatMap(s=>s.groupId?
    s.cuts.flatMap(c=>c.ranges.map(r=>({...r,spans:s.spans,cutId:c.cutId}))):[])??[];
  const boundaries=planned.flatMap(r=>[r.startMs,r.endMs]);
  const groups:BeatSpan[][][]=[],forecast:{key:string;clip:ScreenplayH3Clip}[]=[];
  function add(spans:BeatSpan[],cutId?:string){
    const group=groups.at(-1);
    if(!group||group.length===5||group.flat().length+spans.length>512)groups.push([]);
    groups.at(-1)!.push(spans);
    const {startMs,endMs}=absoluteSpans(beats,spans)[0]!;
    forecast.push({key:'@forecast/'+forecast.length,clip:{cutId,startMs,durationMs:endMs-startMs,
      targetDurationMs:Math.max(4000,endMs-startMs),beatIds:[...new Set(spans.map(p=>p.beatId))],spans,summary:'',prompt:'待补写'}});
  }
  for(const gap of gaps){
    const points=[gap.startMs,...new Set(boundaries.filter(t=>gap.startMs<t&&t<gap.endMs).sort((a,b)=>a-b)),gap.endMs];
    for(let i=1;i<points.length;i++){
      const startMs=points[i-1]!,endMs=points[i]!;
      const window=planned.find(w=>w.startMs<=startMs&&endMs<=w.endMs);
      if(window){
        // An editorial window can deliberately contain several adjacent beats.
        add(intersectSpans(window.spans,spansForWindow(beats,{startMs,endMs})),window.cutId);
        continue;
      }
      const active=beats.flatMap(b=>{
        const start=Math.max(startMs,b.startMs),stop=Math.min(endMs,b.startMs+b.durationMs);
        return stop>start?[{...b,startMs:start,durationMs:stop-start}]:[];
      }).sort(byPerformanceTime);
      // The planner handles a maximum of five windows per request. Divide
      // connected performances before calling it, retaining original offsets.
      for(let j=0;j<active.length;){
        const first=j;
        let stop=active[j]!.startMs+active[j]!.durationMs;
        while(++j<active.length&&active[j]!.startMs<stop)stop=Math.max(stop,active[j]!.startMs+active[j]!.durationMs);
        const part=active.slice(first,j);
        ensure(part.length<=512,'一次最多补写 512 段');
        if(stop-part[0]!.startMs>75000){
          const spans=spansForWindow(beats,{startMs:part[0]!.startMs,endMs:stop},part.map(b=>b.id));
          for(const section of executionSpans(beats,spans))add(section);
        }else for(const range of windows(part,false)){
          const {start,stop}=range,beatIds=range.beats.map(b=>b.id);
          add(spansForWindow(beats,{startMs:start,endMs:stop},beatIds));
        }
      }
    }
  }
  return {groups,forecast,gaps};
}
function canInherit(cuts:Cut[],index:number,o:ProductionOptions){
  const prev=cuts[index-1]?.clip;
  return !!(o.inherit&&prev&&prev.startMs+prev.durationMs===cuts[index]!.clip.startMs);
}
// Only explicitly confirmed, named roles. An existing per-shot override always wins.
function pendingLocks(source:Snapshot,c:Cut,o:ProductionOptions){
  const locked=source.looks[c.key]??[];
  const beats=source.scene.act.content.beats.filter(b=>c.clip.beatIds.includes(b.id));
  return (o.pins??[]).filter(p=>!locked.some(l=>l.id===p.id)&&(
    beats.some(b=>b.speaker.trim()===p.name||b.text.includes(p.name))||
    c.clip.summary.includes(p.name)||c.clip.prompt.includes(p.name)));
}
// Only fill vacant frame slots on unrendered local clips. No script, TTS, video or export.
function imageTargets(source:Snapshot,cuts:Cut[],o:ProductionOptions){
  return cuts.filter(c=>{
    if(c.takes.some(t=>t.locked||t.output||t.status==='running'||t.status==='queued'))return false;
    const d=draft(source,c,o);
    return d.engine==='h3'&&missingFrames(d,source).length>0;
  });
}
export function planProduction(source:Snapshot,o:ProductionOptions){
  const {scene,takes,looks,assets}=source,beats=scene.act.content.beats;
  const cuts=clips(source);
  // Rebinding can keep the same winning asset ID while changing its interval.
  const artwork=assets.filter(a=>a.artId&&a.messageId===scene.act.messageId&&a.revision===scene.act.revision)
    .map(a=>[a.id,a.bindingVersion,a.preferred,a.beatIds,a.atMs,a.clipKey,a.frameRole,...(a.sequence?[a.sequence]:[])]);
  const context=[scene.projection?.shots,scene.identity,scene.act.messageId,scene.act.sourceDigest,scene.act.revision,ordered(scene),o,looks,artwork];
  if(o.framesOnly){
    const targets=imageTargets(source,cuts,o);
    const issues:string[]=[];
    let images=0;
    const inputs=targets.map(c=>{
      const d=draft(source,c,o),roles=missingFrames(d,source);
      const available=continuityRefs(d.refs,looks[c.key]??[],assets);
      if(available.length+roles.length>8||available.some(r=>!assets.some(a=>a.id===r.id)))
        issues.push('第 '+(cuts.indexOf(c)+1)+' 镜参考槽不足或素材已失效');
      images+=roles.length;
      return [c.key,d,roles];
    });
    if(!images)issues.push('没有缺帧的待拍本地镜头');
    if(!o.styleId)issues.push('请先选择画风');
    const signature=digest([context,inputs]);
    const plan:ProductionPlan={signature,images,issues,artGaps:scene.projection?.coverage.art.gaps,videos:0,reuse:0,newClips:0,scripts:0,missing:images,
      duration:Math.max(0,...beats.map(b=>b.startMs+b.durationMs)),audio:false};
    return {plan,groups:[]};
  }
  const {groups,forecast,gaps}=missingScripts(scene);
  // A provisional cut cannot own any shot-specific image or historical take.
  if(o.scripts)cuts.push(...prepareCuts(forecast,scene.act,scene.projection?assets:assets.filter(a=>!a.clipKey),
    [],source.cast,{projection:scene.projection}));
  cuts.sort((a,b)=>a.clip.startMs-b.clip.startMs);
  const issues:string[]=[];
  if(new Set(o.pins?.map(p=>p.id)).size!==(o.pins?.length??0))issues.push('重复锁定了同一人物');
  for(const p of o.pins??[]){
    if(!source.cast.some(c=>c.id===p.id&&c.name===p.name))issues.push('锁定人物已变更，请重新选择');
    if(!(p.appearance||p.outfit)||/[<>\r\n]|\[shot\s*\d|overall_soundscape:|non_diegetic_music:|base64,/iu.test(p.appearance+p.outfit))
      issues.push('请为 '+p.name+' 填写公开的单行外观或服饰');
  }
  if(!beats.length)issues.push('请先保存至少一段剧本');
  const audio=beats.some(b=>b.kind==='dialogue'||b.kind==='narration');
  if(groups.length&&!o.scripts)issues.push('仍有 '+gaps.map(g=>g.startMs/1000+'–'+g.endMs/1000+'s').join('、')+' 未编，请勾选自动补写或在分镜脚本定稿');
  if(o.breaths?.some(b=>!beats.some(beat=>beat.id===b.beatId))||new Set(o.breaths?.map(b=>b.beatId)).size!==(o.breaths?.length??0))
    issues.push('气声段落重复或已失效，请重新选择');
  if(!audio&&(o.voiceId||o.voiceJob))issues.push('本幕没有可配音的对白或旁白');
  let images=0,videos=0,reuse=0,inherited=0,cleared=0;
  const matched=new Set<string>();
  const artIds=new Set(assets.filter(a=>a.artId&&!a.frameRole).map(a=>a.id));
  const included:unknown[]=[];
  for(const [i,c] of cuts.entries()){
    if(c.takes.some(t=>t.status==='queued'||t.status==='running'))issues.push('第 '+(i+1)+' 镜已有任务');
    if(c.selected?.output){reuse++;continue;}
    if(c.takes.some(t=>t.output||t.locked)){issues.push('第 '+(i+1)+' 镜请先选片');continue;}
    const d=draft(source,c,o);
    included.push([c.key,d]);
    if(d.engine!=='h3'){issues.push('第 '+(i+1)+' 镜为云端草稿，请先选片或手动切换本地');continue;}
    videos++;
    const roles=missingFrames(d,source);
    if(d.frameState?.first.mode==='empty'&&d.preset!=='turn')cleared++;
    if(d.frameState?.last.mode==='empty'&&['pair','rebound'].includes(d.preset))cleared++;
    const locks=[...(looks[c.key]??[]),...pendingLocks(source,c,o)];
    if(locks.length>8)issues.push('第 '+(i+1)+' 镜超过 8 人，请单独处理');
    const refs=continuityRefs(d.refs,locks,assets);
    if(!d.prompt.trim()||continuityPrompt(d.prompt,locks).length>16000||refs.length+roles.length>8||refs.some(r=>!assets.some(a=>a.id===r.id)))issues.push('第 '+(i+1)+' 镜请检查提示词或参考槽');
    const slots=roles.map(role=>({role,id:'missing-'+role}));
    const reason=referenceProblem({...d,refs:[...refs,...slots]},[...assets,...slots.map(r=>({id:r.id,mime:'image/png',size:0}))]);
    if(reason)issues.push('第 '+(i+1)+' 镜 · '+reason);
    for(const ref of refs)if(ref.role!=='reference'&&(c.artIds??artIds).has(ref.id))matched.add(ref.id);
    for(const role of roles){
      if(role==='first'&&canInherit(cuts,i,o))inherited++;
      else images++;
    }
  }
  const missing=(o.styleId?0:images)+cleared;
  if(!o.styleId&&images)issues.push('缺少 '+images+' 个帧位，请选择画风库补图或手动补齐');
  const signature=digest([context,included,groups,forecast,images,inherited,videos,takes.map(t=>[t.id,t.status,t.selected,t.locked,t.output,t.inMs,t.outMs,t.fit])]);
  const plan:ProductionPlan={signature,issues,h3Gaps:gaps,artGaps:scene.projection?.coverage.art.gaps,images:o.styleId?images:0,scripts:groups.length,newClips:forecast.length,videos,reuse,missing,
    matchedImages:matched.size,inherited,
    duration:Math.max(0,...beats.map(b=>b.startMs+b.durationMs)),audio};
  return {plan,groups};
}

export class ActProduction {
  private active=new Map<string,Run>();
  constructor(private assets:MediaAssets,private host:Host){
    assets.db.exec('CREATE TABLE IF NOT EXISTS video_production(scope TEXT PRIMARY KEY,data TEXT NOT NULL)');
  }
  busyForArt(session:string,partition:string){
    return [...this.active.values()].some(({s})=>s.sessionId===session&&s.partition===partition);
  }
  busy(s:MediaScope){return this.active.has(JSON.stringify(s));}
  status(s:MediaScope):ProductionState|undefined{
    const key=JSON.stringify(s),live=this.active.get(key);
    if(live)return {...live.state,progress:live.progress};
    const raw=this.assets.db.prepare('SELECT data FROM video_production WHERE scope=?').get(key);
    if(!raw)return;
    const state=JSON.parse(String(raw.data)) as ProductionState;
    if(['running','stopping'].includes(state.status)){
      state.status='paused';state.detail='服务曾中断，请核对上次任务并重新预检，未自动重发';
    }
    return state;
  }
  deleteSession(id:string){
    for(const run of this.active.values())if(run.s.sessionId===id)run.cancel.abort();
    this.assets.db.prepare("DELETE FROM video_production WHERE json_extract(scope,'$.sessionId')=?").run(id);
  }
  private save(run:Run){
    if(run.cancel.signal.aborted)return;
    run.state.updated=Date.now();
    this.assets.db.prepare('INSERT OR REPLACE INTO video_production VALUES(?,?)').run(JSON.stringify(run.s),JSON.stringify(run.state));
  }
  stop(s:MediaScope){
    const run=this.active.get(JSON.stringify(s));
    ensure(run,'没有正在运行的整幕任务');
    run.state.status='stopping';this.save(run);return run.state;
  }
  async plan(s:MediaScope,o:ProductionOptions){
    const snapshot=this.host.snapshot(s);
    const {plan}=planProduction(snapshot,o);
    try{
      if(o.mixId)voiceMixPath(this.assets,s,snapshot.scene.identity,o.mixId);
      if(o.voiceJob&&this.host.hooks){
        await this.host.hooks.validateAudio?.(s,o.voiceJob);
        const reason=voiceBlocker(this.host.hooks.audioStatus(s,o.voiceJob));
        if(reason)plan.issues.push(reason);
      }
    }catch(e){plan.issues.push(e instanceof MediaError?e.message:'无法确认配音，请检查本幕音轨或先不配音');}
    return plan;
  }
  start(s:MediaScope,o:ProductionOptions,signature:string){
    ensure(this.host.hooks,'本机整幕服务未开启');
    const key=JSON.stringify(s);
    ensure(![...this.active.values()].some(r=>r.s.sessionId===s.sessionId),'本会话已有整幕任务');
    const initial=this.host.snapshot(s);
    const {plan,groups}=planProduction(initial,o);
    ensure(signature===plan.signature,'选片、参考或定稿已改变，请重新预检');
    ensure(!plan.issues.length,plan.issues[0]);
    if(o.mixId)voiceMixPath(this.assets,s,initial.scene.identity,o.mixId);
    const run:Run={s,cancel:new AbortController(),state:{id:randomUUID(),status:'running',step:'校验环境',options:o,
      started:Date.now(),updated:Date.now(),completed:0,total:o.framesOnly?imageTargets(initial,clips(initial),o).length:plan.videos+plan.reuse,rendered:0,scripts:0,images:0,failures:[]}};
    this.save(run);this.active.set(key,run);
    void this.produce(run,initial,groups,this.host.hooks,plan).catch(error=>{
      run.state.status=run.state.status==='stopping'?'paused':'failed';
      run.state.detail=error instanceof MediaError?error.message:'此阶段未完成，请检查服务与已有结果后再预检';
    }).finally(()=>{this.active.delete(key);if(!run.cancel.signal.aborted)this.save(run);}).catch(()=>{});
    return run.state;
  }
  private async produce(run:Run,initial:Snapshot,groups:BeatSpan[][][],hooks:ProductionHooks,approved:ProductionPlan){
    const {s,state,cancel:{signal}}=run,o=state.options;
    const known=new Set(initial.scene.clips.keys());
    const check=()=>{
      signal.throwIfAborted();
      if(o.mixId)voiceMixPath(this.assets,s,initial.scene.identity,o.mixId);
      ensure(state.status!=='stopping','已在检查点暂停，已完成的片段会保留');
    }
    const checkScene=()=>{
      check();
      const next=this.host.scene(s);
      ensure(next.identity===initial.scene.identity&&next.clips.size===known.size&&[...known].every(k=>next.clips.has(k)),'定稿列表已变化，请重新预检');
      return next;
    };
    const step=(message:string)=>{check();state.step=message;this.save(run);};
    const send=(data:object)=>{check();return this.host.dispatch({scope:s,...data},signal);};
    if(o.voiceJob)await hooks.validateAudio?.(s,o.voiceJob);
    check();
    if(approved.videos||o.framesOnly)await hooks.preflight(s,approved.images?o:{...o,styleId:undefined});
    for(const group of groups){
      checkScene();step('补写分镜 '+(state.scripts+1)+' / '+groups.length);
      const spans=group.flat();
      const id=await hooks.script(s,[...new Set(spans.map(p=>p.beatId))],signal,spans,group);
      const after=this.host.scene(s);
      for(const k of after.clips.keys())if(k.startsWith(id+':'))known.add(k);
      ensure([...known].some(k=>k.startsWith(id+':')),'新增分镜未能成为定稿，请核对选段');
      state.scripts++;this.save(run);
    }
    // Only the original options and the signed per-operation ceilings are
    // authorized. Never exchange a spare video or extraction for a new image.
    const pauseForReview=(plan:ProductionPlan)=>{
      state.status='paused';state.step='二次预检待确认';state.recheck=plan;
      state.detail='分镜、配图或所需操作已变化。已保留完成的结果，请核对新清单并重新确认。';
    };
    const rematch=async()=>{
      step('二次预检 · 核对现有配图与外观锁');
      await this.host.hydrate?.(s,checkScene());
      checkScene();
      const current=this.host.snapshot(s);
      const {plan}=planProduction(current,o);
      if(plan.issues.length||plan.scripts||plan.images>approved.images||plan.videos>approved.videos||
        (plan.inherited??0)>(approved.inherited??0)){
        pauseForReview(plan);
        return;
      }
      return current;
    };
    // Validate the projected locks before writing them to newly accepted clips.
    let source=await rematch();
    if(!source)return;
    for(const pin of o.pins??[]){
      const current=source;
      const targets=clips(current).filter(c=>!c.selected?.output&&pendingLocks(current,c,o).includes(pin)).map(c=>c.key);
      for(let i=0;i<targets.length;i+=500){
        step('锁定外观 · '+pin.name);
        await send({action:'continuity',continuity:{id:pin.id,clips:targets.slice(i,i+500),
          value:{appearance:pin.appearance,outfit:pin.outfit}}});
      }
    }
    if(o.voiceJob||o.voiceId){
      step('准备整幕配音');
      const id=o.voiceJob??await hooks.voiceJob(s,o.voiceId!,signal);
      state.voiceJob=id;this.save(run);
      for(let i=0;;i++){
        check();const status=hooks.audioStatus(s,id);
        if(status==='ready'){
          await hooks.validateAudio?.(s,id);
          break;
        }
        const blocker=voiceBlocker(status);
        if(blocker||i>=1800){
          state.status='paused';
          state.detail=blocker||'等待配音已满一小时，任务仍保留，请在就绪后续做';
          return;
        }
        const label=status==='queued'?'等待整幕配音排队':'正在合成整幕配音';
        if(state.step!==label)step(label);
        await delay(2000,undefined,{signal});
      }
      checkScene();
    }
    // Voice jobs can wait for the GPU for up to an hour. Refresh the projection
    // after that wait and load the locks as actually stored by the runner.
    if(o.pins?.length||state.voiceJob){
      source=await rematch();
      if(!source)return;
    }
    const orderedCuts=clips(source);
    const all=o.framesOnly?imageTargets(source,orderedCuts,o):orderedCuts;
    state.total=all.length;
    let previous:Take|undefined;
    let consecutive=0;
    for(const [index,cut] of all.entries()){
      checkScene();
      const label='第 '+(orderedCuts.indexOf(cut)+1)+' / '+orderedCuts.length+' 镜';
      if(cut.selected?.output){consecutive=0;state.completed++;previous=cut.selected;continue;}
      try{
        // A queued shot may have gained or lost a binding while a preceding
        // one rendered. Reuse any new picture, but never enlarge its job.
        const live=this.host.snapshot(s);
        const [updated]=prepareCuts([cut],live.scene.act,live.assets,live.takes,live.cast,{projection:live.scene.projection});
        const d=draft(live,updated!,o);
        const expected=missingFrames(draft(source,cut,o),source);
        const roles=missingFrames(d,live);
        if(roles.some(r=>!expected.includes(r))){
          pauseForReview(planProduction(live,o).plan);
          return;
        }
        ensure(d.engine==='h3','整幕仅支持本地 H3');
        for(const role of roles){
          let asset:Asset;
          if(role==='first'&&canInherit(all,index,o)){
            ensure(previous?.output,'上一镜尚未完成，未改为额外绘图');
            step(label+' · 提取上一镜末帧');
            asset=(await send({action:'endFrame',id:previous.id})).asset;
          }else{
            ensure(o.styleId,'需要补充关键帧');
            step(label+' · '+(role==='first'?'首帧':'尾帧')+'规划与绘制');
            const artId=await hooks.still(s,cut.key,role,o.styleId,signal,event=>{run.progress=event;},videoArtPreset[d.ratio])
              .finally(()=>{delete run.progress;});
            const image=this.assets.list(s.sessionId,s.partition).find(a=>a.artId===artId);
            ensure(image,'配图未归档，请核对记录');asset=image;state.images++;
          }
          ensure(!d.refs.some(r=>r.id===asset.id),'首尾帧需要独立的图片，请检查生成结果');
          d.refs.push({role,id:asset.id});
          if(d.frameState)d.frameState[role]={mode:'pinned',assetId:asset.id};
          // Commit a finished frame even when a pause arrived while it was rendering.
          signal.throwIfAborted();
          await this.host.dispatch({scope:s,action:'draft',draft:{...d,clip:cut.key}},signal);
        }
        if(o.framesOnly){checkScene();state.completed++;consecutive=0;this.save(run);continue;}
        checkScene();step(label+' · 本地视频');
        const result=await send({action:'generate',options:{...d,clip:cut.key}});
        const ready=this.host.take(s,result.id);
        ensure(ready?.output&&ready.selected,ready?.error??'视频未被选用');
        consecutive=0;previous=ready;state.rendered++;state.completed++;
      }catch(e){
        check();previous=undefined;
        state.failures.push(label+' · '+(e instanceof MediaError?e.message:'未完成，请检查服务和素材'));
        ensure(++consecutive<2,'连续两镜未完成，已停止后续调用，请检查失败原因后续做');
      }
      this.save(run);
    }
    checkScene();
    ensure(!state.failures.length,'部分镜头未完成，已保留成功版本，未合片');
    if(o.export){
      step('检查画面覆盖');
      const coverage=await send({action:'coverage'}) as Coverage;
      ensure(!coverage.black||o.allowGaps,'仍有 '+(coverage.black/1000).toFixed(2)+' 秒黑场，请确认后手动导出');
      step('合成 MP4');
      const result=await send({action:'export',signature:coverage.signature,allowGaps:o.allowGaps,format:{ratio:o.ratio,height:720,fps:30},audio:{mixId:o.mixId,jobId:state.voiceJob,breaths:o.breaths??[]}});
      state.output=result.asset.id;
    }
    state.step=o.framesOnly?'缺帧已补齐':'整幕制作完成';state.status='done';
  }
}
