import React,{useEffect,useRef,useState} from 'react';
import {byPerformanceTime,type ScreenplayAct,type ScreenplayH3Clip,type ScriptBeat} from '../../../packages/core/public/screenplay.ts';
import {resolveSelection,selectionLabel} from '../../../packages/core/public/beat-selection.ts';
import {artIntervals,intersectsBeat,matchStill,selectionArt} from '../../../packages/core/public/art-coverage.ts';
import type {MediaScope} from '../../../packages/core/public/video.ts';
import {interpretCue,emotions,deliveries,type Advice,type VoiceScore,type ScoreLine} from '../../../packages/core/public/voice-performance.ts';
import {authFetch} from './authClient.ts';
import {createVoiceClient,type VoiceJob} from './voiceClient.ts';
import {baseLabel,voiceJobTime,progressLabel,voiceJobRenderDescription,voiceJobErrorDescription} from './voiceJobPresentation.ts';
import {speakerBinding} from './screenplaySync.ts';
import {voiceSelection,missingVoiceIndices,type VoiceTarget} from './voiceSelection.ts';
import type {ActImage} from './useActArt.ts';
import {SavedImage} from './ComfyArt.tsx';
import {sessionArtUrl} from './artClient.ts';
import type {Media,useStageMedia} from './ScreenplayMedia.tsx';
import {scoreRequest,matchesLine,pendingJob,voiceScratch as scratch,voiceDraftKey,type VoiceSettings as Settings} from './voiceScoreClient.ts';
import './voice-score.css';

type ReferenceProps={
  scope:MediaScope;act:ScreenplayAct;media:ReturnType<typeof useStageMedia>&Pick<Media,'clips'>;
  target?:VoiceTarget;images?:ActImage[];openArt?:(id?:string)=>void;openScript?:(clipKey?:string)=>void;
};
type Props=ReferenceProps&{initial:string;onScore:(score:VoiceScore)=>void;onDrafts?:(n:number)=>void;onLine?:(id:string)=>void;showFill?:boolean};
const voice=createVoiceClient(authFetch);
const seconds=(ms:number)=>(ms/1000).toFixed(2)+' s';
const person=(b:ScriptBeat)=>b.kind==='narration'?'旁白':b.speaker||'待分角';
const labels={happy:'开心',neutral:'自然',angry:'生气',sad:'悲伤',gentle:'温柔',whisper:'耳语',normal:'正常'};
const expression=(v:Pick<Advice,'emotion'|'delivery'>)=>[v.emotion?labels[v.emotion]:'随剧本',v.delivery?labels[v.delivery]:'随剧本'].join(' / ');
const message=(e:unknown)=>e instanceof Error?e.message:'操作未完成，请刷新任务';
const jobNote=(j:VoiceJob)=>j.status==='ready'?'可试听':j.status==='waiting-resource'?'等待资源':
  j.status==='waiting-runtime'?'等待声音服务':j.status==='waiting-source'?'等待素材':pendingJob(j)?progressLabel(j):
    voiceJobErrorDescription(j.errorCode)??(j.status==='failed'?'生成失败':'候选已失效');
function useRecording(id?:string,mix=false,prior?:{scope:MediaScope;version:number;beatId:string;jobId:string}){
  const [data,set]=useState<{id:string;url?:string;error?:string;wave?:number[];length?:number}>();
  useEffect(()=>{
    if(!id){set(undefined);return;}
    const c=new AbortController();
    let url:string|undefined;
    void (async()=>{
      async function getMix(){
        const r=await authFetch('/api/media/'+encodeURIComponent(id!),{signal:c.signal});
        if(!r.ok)throw Error('已发布混音无法读取');
        return r.blob();
      }
      const blob=await (prior?scoreRequest(prior.scope,'audio',{version:prior.version,beatId:prior.beatId,jobId:prior.jobId},c.signal):
        mix?getMix():voice.asset(id,c.signal));
      c.signal.throwIfAborted();
      url=URL.createObjectURL(blob);
      set({id,url});
      if(mix||typeof AudioContext==='undefined')return;
      const ctx=new AudioContext();
      try{
        const audio=await ctx.decodeAudioData(await blob.arrayBuffer());
        const samples=audio.getChannelData(0);
        const wave=Array.from({length:112},(_,i)=>{
          let peak=0;
          for(let j=Math.floor(samples.length*i/112);j<samples.length*(i+1)/112;j++)peak=Math.max(peak,Math.abs(samples[j]!));
          return Math.max(3,Math.min(100,Math.sqrt(peak)*110));
        });
        if(!c.signal.aborted)set({id,url,wave,length:Math.round(audio.duration*1000)});
      }finally{void ctx.close();}
    })().catch(e=>{if(!c.signal.aborted)set({id,url,error:url?'波形读取失败，仍可尝试试听':message(e)});});
    return ()=>{c.abort();if(url)URL.revokeObjectURL(url);};
  },[id,mix]);
  return data?.id===id?data:undefined;
}

function VoiceReference({act,scope,media,target,images=[],openArt,openScript,beat,start,end}:ReferenceProps&{
  beat?:ScriptBeat;start?:number;end?:number;
}){
  const beats=act.content.beats.slice().sort(byPerformanceTime);
  const ids=beat?[beat.id]:target?.beatIds??[];
  const selected=resolveSelection(beats,ids);
  const clips=media.clips??new Map<string,ScreenplayH3Clip>();
  const shots=[...clips].flatMap(([key,clip])=>(clip.shots?.length?clip.shots:[clip])
    .map(shot=>({key,...shot}))).sort((a,b)=>a.startMs-b.startMs).map((shot,i)=>({...shot,number:i+1}));
  const linked=(group:ScriptBeat[],key?:string)=>shots.filter(s=>(!key||s.key===key)&&group.some(b=>intersectsBeat(s,b)));
  const related=linked(selected.beats);
  const relevant=selectionArt(images.map(i=>i.row),act,clips,ids);
  const preferred=matchStill(relevant,act.messageId,act.revision,ids,selected.startMs,{beats,clips,sourceDigest:act.sourceDigest});
  // A clicked audition can be a performance aid for its own shot only.
  // It never enters the automatic picture selection or the film timeline.
  const audition=images.find(({row})=>row.id===target?.recordId&&row.frameRole&&row.clipKey===target?.clipKey&&
    related.some(s=>s.key===row.clipKey)&&row.beatIds?.some(id=>ids.includes(id))&&(row.bindingVersion??0)>=0);
  const picture=audition?.row??relevant.find(r=>r.id===target?.recordId)??relevant.find(r=>target?.clipKey&&r.clipKey===target.clipKey)??preferred??relevant[0];
  const image=images.find(i=>i.row===picture);
  const coverage=resolveSelection(beats,picture?.beatIds??[]);
  const linkedNumbers=linked(coverage.beats,picture?.clipKey).map(shot=>shot.number);
  const at=(ms:number)=>matchStill(media.records??[],act.messageId,act.revision,[],ms,{beats,clips,sourceDigest:act.sourceDigest});
  const time=(a:number,b:number)=>seconds(a)+' – '+seconds(b);
  const shotText=(s:typeof shots[number])=>'镜 '+s.number+' · '+time(s.startMs,s.startMs+s.durationMs);
  const cutPoints=start!==undefined&&end!==undefined?[...new Set(shots.flatMap(s=>[s.startMs,s.startMs+s.durationMs]))]
    .filter(ms=>start<ms&&ms<end).sort((a,b)=>a-b):[];
  return <section className="vs-reference" aria-label="分镜与表演参考">
    {image&&<button type="button" onClick={()=>openArt?.(image.row.id)} title={image.row.title}>
      <SavedImage key={image.row.id} row={image.row} partition={scope.partition} url={sessionArtUrl(scope.sessionId)} eager thumbnail/>
      图 {image.number} · {selectionLabel(beats,coverage)}
      {linkedNumbers.length>0&&<small>关联镜头 {linkedNumbers.join('、')}</small>}
    </button>}
    <div>
      <strong>{selectionLabel(beats,selected)}{image?' · '+image.row.title:' · 暂无对应配图'}</strong>
      {audition&&<small>本镜专用候选，仅供表演参考</small>}
      {selected.beats.map(b=>b.cue&&<small key={b.id}>剧本提示　{b.cue}</small>)}
      <small>剧本预计　{artIntervals(beats,ids).map(r=>time(r.startMs,r.endMs)).join('、')}</small>
      <small>关联镜头　{related.length?related.map(shotText).join('、'):'尚无定稿'}</small>
      <small>配音播放　{start===undefined?'无台词':end===undefined?seconds(start)+' 开口，待确认录音时长':time(start,end)}</small>
      {!!cutPoints.length&&<small role="status">录音跨越剪辑点　{cutPoints.map(ms=>{
        const shot=shots.find(s=>s.startMs<=ms&&ms<s.startMs+s.durationMs);
        const frame=at(ms);
        return seconds(ms)+' → '+(shot?'镜 '+shot.number:'镜外')+' · '+(frame?.title||'无匹配配图');
      }).join('、')}</small>}
      <div className="vs-actions">
        {openArt&&<button onClick={()=>openArt(image?.row.id)}>查看配图</button>}
        {openScript&&<button onClick={()=>openScript(related.find(s=>s.key===target?.clipKey)?.key??related[0]?.key)}>查看分镜</button>}
      </div>
    </div>
  </section>;
}

export default function VoiceScoreDesk({act,scope,media,initial,onScore,onDrafts,onLine,showFill,target,images,openArt,openScript}:Props){
  const {sessionId,partition,messageId}=scope;
  const {lines:beats,indices,first}=voiceSelection(act.content.beats,target?.beatIds??[]);
  const reference={act,scope,media,target,images,openArt,openScript};
  const duration=Math.max(...act.content.beats.map(b=>b.startMs+b.durationMs));
  const [index,go]=useState(()=>target?first:Math.max(0,beats.findIndex(b=>b.id===initial)));
  const currentLine=useRef<HTMLButtonElement>(null);
  const [score,update]=useState<VoiceScore>();
  const [jobs,history]=useState<VoiceJob[]>([]);
  const [digest,source]=useState('');
  const draftKey=voiceDraftKey(scope);
  const [drafts,revise]=useState<Record<string,Settings>>({});
  const [outdated,flag]=useState(false);
  const count=Object.keys(drafts).length;
  useEffect(()=>{
    if(!score||outdated)return;
    if(Object.keys(drafts).length)scratch.set(draftKey,{drafts,version:score.version});
    else scratch.delete(draftKey);
    onDrafts?.(Object.keys(drafts).length);
  },[drafts,score,draftKey,outdated]);
  useEffect(()=>{
    if(beats[index])onLine?.(beats[index]!.id);
    currentLine.current?.scrollIntoView({block:'nearest',inline:'nearest'});
  },[index]);
  const [busy,work]=useState(''),[note,say]=useState(''),[search,find]=useState('');
  const [version,reload]=useState(0);
  const controller=useRef(new AbortController()),stop=useRef(false);
  const [audition,listen]=useState<{version:number;url:string}>();
  const previewUrl=score&&score.version===audition?.version?audition.url:undefined;
  useEffect(()=>()=>{if(previewUrl)URL.revokeObjectURL(previewUrl);},[previewUrl]);
  const player=useRef<HTMLAudioElement>(null);
  const drag=useRef<{x:number;width:number;initial:number}>();
  const selected=(b:ScriptBeat)=>score?.lines.find(l=>l.beatId===b.id);
  const choices=(i:number)=>{
    const prior=score?.inherited?.find(l=>l.beatId===beats[i]?.id);
    return jobs.filter(j=>matchesLine(j,scope,digest,i)||prior&&j.id===prior.jobId&&j.messageId===messageId&&j.sessionId===sessionId&&j.partition===partition);
  };
  const chosen=(i:number)=>choices(i).find(j=>j.id===selected(beats[i]!)?.jobId);
  const name=(id?:string)=>media.profiles.find(p=>p.id===id)?.name??id??'原选角';
  const defaultId=(b:ScriptBeat)=>(b.kind==='narration'?media.bindings.find(p=>p.characterId==='@narrator')?.voiceId:
    speakerBinding(b.speaker,media.characters,media.bindings)?.voiceId)??media.profiles.find(p=>p.id==='tts_base')?.id;
  function params(i:number):Settings{
    const b=beats[i]!,line=selected(b),j=chosen(i),cue=interpretCue(b.cue??'');
    return drafts[b.id]??{...cue,voice:j?.performance?.solo?j.voiceId??'':'',instruction:'',
      emotion:j?.performance?j.performance.emotion:cue.emotion,delivery:j?.performance?j.performance.delivery:cue.delivery,
      startMs:line?.startMs??b.startMs,rate:line?.rate??cue.rate,pauseMs:line?.pauseMs??cue.pauseMs};
  }
  function patch(data:Partial<Settings>){
    const current=params(index);
    revise(old=>({...old,[beats[index]!.id]:{...current,...data}}));
  }
  function accept(s:VoiceScore){update(s);onScore(s);}
  function remember(j:VoiceJob){history(old=>[j,...old.filter(o=>o.id!==j.id)]);}
  useEffect(()=>{
    const c=new AbortController(),signal=c.signal;
    controller.current=c;
    work('读取本幕');say('');
    void (async()=>{
      const s=await scoreRequest(scope,'state',{},signal);
      signal.throwIfAborted();
      const cached=scratch.get(draftKey);
      if(cached){
        const conflict=cached.version!==s.version;
        flag(conflict);
        if(!conflict){revise(cached.drafts);say('已恢复本幕暂存的表演调整');}
        else revise({});
      }
      accept(s);
      if(!beats.length)return;
      const [preview,list]=await Promise.all([voice.source(sessionId,partition,messageId,{screenplay:act,signal}),
        voice.jobs(sessionId,partition,messageId,signal)]);
      signal.throwIfAborted();
      if(preview.paragraphs.length!==beats.length)throw Error('台词与剧本版本不一致，请重新打开本幕');
      source(preview.digest);history(list);
      for(const l of s.lines){
        if(list.some(j=>j.id===l.jobId))continue;
        const j=await voice.job(l.jobId,sessionId,partition,signal).catch(()=>null);
        signal.throwIfAborted();if(j)remember(j);
      }
    })().catch(e=>{if(!signal.aborted)say(message(e));}).finally(()=>{if(!signal.aborted)work('');});
    return ()=>c.abort();
  },[version]);
  const beat=beats[index];
  const takes=choices(index),line=beat&&selected(beat);
  const setting=beat?params(index):undefined;
  const take=takes.find(j=>j.id===(setting?.candidate??line?.jobId))??(!line?takes.find(j=>j.status==='ready'):undefined);
  const inherited=score?.inherited?.find(l=>l.beatId===beat?.id&&l.jobId===take?.id);
  const recording=useRecording(inherited?'prior/'+score!.version+'/'+inherited.jobId:take?.assetId,false,
    inherited?{scope,beatId:inherited.beatId,jobId:inherited.jobId,version:score!.version}:undefined);
  const mix=useRecording(score?.mix?.id,true);
  const rate=setting?.rate??1;
  useEffect(()=>{if(player.current&&rate>=.25&&rate<=4)player.current.playbackRate=rate;},[recording?.url,rate]);
  const pending=takes.find(pendingJob);
  useEffect(()=>{
    if(!pending||busy)return;
    const c=new AbortController();
    const t=setTimeout(()=>{void voice.job(pending.id,sessionId,partition,c.signal)
      .then(j=>{if(!c.signal.aborted)remember(j);}).catch(e=>{if(!c.signal.aborted)say(message(e));});},2200);
    return ()=>{clearTimeout(t);c.abort();};
  },[pending,busy]);
  if(!beat||!setting){
    if(!target)return <div className="sc-bar">本幕还没有对白或旁白，请在段落编辑中添加。</div>;
    const selection=resolveSelection(act.content.beats,target.beatIds);
    const after=beats.findIndex(v=>v.startMs>=selection.startMs);
    const before=after<0?beats.length-1:after-1;
    return <section className="vs-score vs-empty" aria-label="声音演绎工作台">
      <strong role="status">该选区没有需要朗读的台词</strong>
      <VoiceReference {...reference}/>
      <div className="vs-actions">
        {before>=0&&<button onClick={()=>go(before)}>查看上一句 · 第 {before+1} 句</button>}
        {after>=0&&<button onClick={()=>go(after)}>查看下一句 · 第 {after+1} 句</button>}
      </div>
    </section>;
  }
  const b=beat,p=setting;
  const locked=!!line?.locked,disabled=!!busy||locked||outdated;
  const actor=p.voice||defaultId(b);
  const external=media.engine==='edge_tts'||media.engine==='custom_openai';
  const canCreate=!!digest&&!media.loading&&media.engine!=='unknown';
  const others=beats.flatMap((v,i)=>!selected(v)&&v.id!==b.id&&v.kind===b.kind&&
    (b.kind==='narration'||b.speaker.trim()&&b.speaker.trim()===v.speaker.trim())&&!drafts[v.id]?.voice?[i]:[]);
  function useSameActor(){
    const changes=Object.fromEntries(others.map(i=>[beats[i]!.id,{...params(i),voice:p.voice,candidate:undefined}]));
    revise(old=>({...old,...changes}));
    say('已为同一人物的 '+others.length+' 句预选声线，只在当前工作台生效。');
  }
  const missing=missingVoiceIndices(beats,score?.lines??[]);
  const selectionMissing=missingVoiceIndices(beats,score?.lines??[],indices);
  const clip=(j:VoiceJob,v:ScriptBeat,d:Settings):ScoreLine=>({beatId:v.id,jobId:j.id,startMs:d.startMs,rate:d.rate,pauseMs:d.pauseMs,locked:false});
  const end=p.startMs+p.pauseMs+(recording?.length??0)/p.rate;
  const next=beats.slice(index+1).find(v=>(selected(v)?.startMs??v.startMs)>p.startMs);
  const over=!!recording?.length&&end>duration+1;
  const overlap=!!recording?.length&&next&&end>(selected(next)?.startMs??next.startMs)+(selected(next)?.pauseMs??0);
  const blocked=!score||!!busy||outdated;
  const profiles=media.profiles.filter(v=>v.canRender!==false&&(v.id===p.voice||v.name.toLowerCase().includes(search.trim().toLowerCase())));
  async function run(title:string,fn:(signal:AbortSignal)=>Promise<void>){
    if(busy)return;
    const {signal}=controller.current;
    stop.current=false;work(title);say('');
    try{await fn(signal);}catch(e){if(!signal.aborted)say(message(e));}finally{if(!signal.aborted)work('');}
  }
  async function save(l:ScoreLine|null,signal:AbortSignal){
    const updated=await scoreRequest(scope,'edit',{beatId:b.id,version:score!.version,line:l},signal);
    signal.throwIfAborted();accept(updated);
    revise(old=>{const copy={...old};delete copy[b.id];return copy;});
    say(l?l.locked?'已锁定选用版本':'已保存本句':'已撤下选用，候选仍在');
  }
  async function render(i:number,forceNew:boolean,signal:AbortSignal){
    const v=beats[i]!,d=params(i),id=d.voice||defaultId(v);
    if(!id)throw Error('第 '+(i+1)+' 句的'+person(v)+'还没有声线，请先选角');
    signal.throwIfAborted();
    const result=await voice.submit(sessionId,partition,messageId,id,{digest,paragraphs:[i]},undefined,act,
      {forceNew,performance:{emotion:d.emotion,delivery:d.delivery,solo:!!d.voice}});
    signal.throwIfAborted();
    if(!matchesLine(result.job,scope,digest,i))throw Error('任务属于其他段落，未选用');
    remember(result.job);
    return result;
  }
  function generate(force:boolean){
    if((force||external)&&!window.confirm((force?'重新生成并保留旧版。':'')+
      (external?'当前使用外部底音，本句会提交到对应服务。':'')+'继续吗？'))return;
    void run('提交本句',async signal=>{
      const {job,cached}=await render(index,force,signal);
      patch({candidate:job.id});
      say(cached?'已复用同参数候选':'已提交，试听满意后再选用');
    });
  }
  function inherit(){
    const prior=score?.reusable;
    if(!score||!prior||!window.confirm('核对 v'+prior.revision+' 的 '+prior.count+' 句录音和时间，保留 '+prior.locked+' 句原锁定。仅沿用仍匹配且未选用的句子，不生成或发布。'))return;
    void run('核对旧录音',async signal=>{
      const next=await scoreRequest(scope,'inherit',{version:score.version},signal);
      signal.throwIfAborted();
      accept(next);
      const added=next.lines.filter(l=>!score.lines.some(a=>a.beatId===l.beatId));
      for(const l of added){
        if(jobs.some(j=>j.id===l.jobId))continue;
        const j=await voice.job(l.jobId,sessionId,partition,signal).catch(()=>null);
        signal.throwIfAborted();if(j)remember(j);
      }
      say('已沿用 '+added.length+' 句，剩余 '+(beats.length-next.lines.length)+' 句待配。请试听后再发布。');
    });
  }
  function fill(onlySelection=false){
    const needed=onlySelection?selectionMissing:missing;
    if(!needed.length)return;
    if(score?.reusable&&!window.confirm('仍有 '+score.reusable.count+' 句旧录音可核对沿用。跳过沿用，按当前设置补缺可能重新合成。继续吗？'))return;
    if(!window.confirm((onlySelection?'仅对选区':'对整幕')+'按当前选角和分句设置补齐 '+needed.length+' 句，复用相同配置的缓存或生成并选用。遇到未分角或失败会停下。'
      +(external?'使用外部底音会提交所需台词。':'')+'继续吗？'))return;
    void run('补齐中',async signal=>{
      let current=score!;
      const sent:number[]=[];
      for(const [n,i] of needed.entries()){
        signal.throwIfAborted();
        if(stop.current)break;
        const v=beats[i]!,d=params(i);
        go(i);work('补齐中 · '+(n+1)+' / '+needed.length);
        const offered=choices(i).find(j=>j.id===d.candidate&&j.status==='ready'&&j.assetId&&
          j.voiceId===(d.voice||defaultId(v))&&j.performance?.solo===!!d.voice&&
          j.performance.emotion===d.emotion&&j.performance.delivery===d.delivery);
        const queued=choices(i).find(pendingJob);
        if(!offered&&queued)throw Error('本句已有任务，请先等候结果');
        // Leave headroom for manual creations in the same device's creation bucket.
        if(!offered){
          while(sent.length>=8&&Date.now()-sent[sent.length-8]!<60000&&!stop.current){
            work('补齐中 · 等待调用间隔 · '+(n+1)+' / '+needed.length);
            await new Promise(resolve=>setTimeout(resolve,600));
            signal.throwIfAborted();
          }
          if(stop.current)break;
          sent.push(Date.now());
        }
        let job=offered??(await render(i,false,signal)).job;
        while(pendingJob(job)&&!stop.current){
          if(job.status.startsWith('waiting-'))throw Error(jobNote(job)+'，条件满足后可继续补齐');
          await new Promise(resolve=>setTimeout(resolve,2000));
          signal.throwIfAborted();
          if(stop.current)break;
          job=await voice.job(job.id,sessionId,partition,signal);
          signal.throwIfAborted();remember(job);
        }
        if(stop.current)break;
        if(job.status!=='ready'||!job.assetId)throw Error('第 '+(i+1)+' 句未完成 · '+jobNote(job));
        current=await scoreRequest(scope,'edit',{version:current.version,beatId:v.id,line:clip(job,v,d)},signal);
        signal.throwIfAborted();accept(current);
        revise(old=>{const copy={...old};delete copy[v.id];return copy;});
      }
      say(stop.current?'已停止补齐，已提交的任务继续保留':'缺句已补齐，请逐句试听并检查时间');
    });
  }
  function preview(){
    void run('正在合成试听',async signal=>{
      const blob=await scoreRequest(scope,'preview',{version:score!.version},signal);
      signal.throwIfAborted();
      listen({version:score!.version,url:URL.createObjectURL(blob)});
      say('试听只包含已选用并保存的版本，缺句留白。');
    });
  }
  function publish(remove=false){
    if(count&&!remove&&!window.confirm('有 '+count+' 句暂存调整未选用或未保存，当前只发布已保存的编排。继续吗？'))return;
    if((remove||score?.mix)&&!window.confirm(remove?'撤销发布并保留逐句设置？':'以当前已选版本替换已发布混音？'))return;
    void run(remove?'正在撤销':'正在混音',async signal=>{
      const s=await scoreRequest(scope,'publish',{version:score!.version,remove},signal);
      signal.throwIfAborted();accept(s);say(remove?'已撤销发布':'已发布，可到段落编辑试排，或在视频制作中选用');
    });
  }
  function offer(){
    void run('等待单句建议',async signal=>{
      const proposal=await scoreRequest(scope,'advise',{beatId:b.id,instruction:p.instruction},signal);
      signal.throwIfAborted();patch({proposal});
    });
  }
  const clipLength=recording?.length??b.durationMs;
  const fit=Math.ceil(100*clipLength/(b.startMs+b.durationMs-p.startMs-p.pauseMs))/100;
  const badTime=p.rate<.25||p.rate>4||p.pauseMs<0||p.pauseMs>5000||p.startMs<0||p.startMs+p.pauseMs>=duration;
  function move(e:React.PointerEvent<HTMLButtonElement>){
    if(!drag.current||disabled)return;
    const {x,width,initial}=drag.current;
    patch({startMs:Math.min(duration-1,Math.max(0,Math.round(initial+(e.clientX-x)*duration/width)))});
  }
  const changedTake=take?.performance&&(take.performance.emotion!==p.emotion||take.performance.delivery!==p.delivery||
    take.performance.solo!==!!p.voice||p.voice&&p.voice!==take.voiceId);
  const ready=!!inherited||!!take?.assetId&&take.status==='ready';
  return <section className="vs-score" aria-label="声音演绎工作台" onPlayCapture={e=>{
    for(const el of e.currentTarget.querySelectorAll('audio'))if(el!==e.target)el.pause();
  }}>
    <header className="vs-top">
      <div><strong>本幕配音</strong><small>选用 {beats.length-missing.length} / {beats.length}　锁定 {score?.lines.filter(l=>l.locked).length??0}　{seconds(duration)}</small></div>
      <div className="vs-actions">
        <button onClick={()=>{reload(n=>n+1);media.refresh();}} disabled={!!busy}>刷新任务</button>
        {score?.reusable&&<button className="sc-primary" disabled={blocked} onClick={inherit}>核对沿用 v{score.reusable.revision} · {score.reusable.count} 句</button>}
        {busy.startsWith('补齐中')?<button onClick={()=>{stop.current=true;say('正在停止后续提交');}}>停止补齐</button>:
        <><button className={showFill?'sc-primary':undefined} disabled={blocked||!canCreate||!missing.length} onClick={()=>fill()}>{target?'整幕补缺':'只补缺句'} · {missing.length}</button>
          {target&&<button className="sc-primary" disabled={blocked||!canCreate||!selectionMissing.length} onClick={()=>fill(true)}>只补选区缺句 · {selectionMissing.length}</button>}</>}
        <button disabled={blocked||!score?.lines.length} onClick={preview}>整幕试听</button>
        <button className="sc-primary" disabled={blocked||!!missing.length} onClick={()=>publish()}>{score?.mix?'重新发布':'发布本幕混音'}</button>
      </div>
      {target&&<small>{selectionLabel(act.content.beats.slice().sort(byPerformanceTime),resolveSelection(act.content.beats,target.beatIds))} · {indices.length?indices.length+' 句':'该选区没有需要朗读的台词'}{!indices.includes(index)&&' · 正在查看选区外台词'}</small>}
      {outdated?<div role="alert" className="vs-actions">本幕编排已在其他窗口更新。暂存调整尚未覆盖新版。
        <button disabled={!!busy} onClick={()=>{const saved=scratch.get(draftKey);revise(saved?.drafts??{});flag(false);}}>载入暂存调整供核对</button>
        <button disabled={!!busy} onClick={()=>{scratch.delete(draftKey);revise({});flag(false);}}>放弃暂存</button></div>:
        count>0&&<div className="vs-actions"><small>{count} 句调整暂存在本页，切换后可恢复。试听和发布采用已保存的编排。</small>
        {drafts[b.id]&&<button disabled={!!busy} onClick={()=>revise(old=>{const copy={...old};delete copy[b.id];return copy;})}>撤销本句暂存</button>}</div>}
      {previewUrl&&<div className="vs-actions vs-mix"><strong>试混 · 缺句留白</strong>
        <audio key={previewUrl} src={previewUrl} controls preload="metadata" aria-label="试听未发布编排"/>
        <button onClick={()=>listen(undefined)}>收起试听</button></div>}
      {score?.mix&&<div className="vs-actions vs-mix"><strong>{score.changed?'有改动待发布':'已发布'} · {seconds(score.mix.durationMs)}</strong>
        {mix?.url&&<><audio key={mix.url} src={mix.url} controls preload="metadata" aria-label="试听已发布混音"/><a href={mix.url} download={'本幕配音-v'+scope.revision+'.wav'}>下载 WAV</a></>}
        <span>{mix?.error}</span><button disabled={blocked} onClick={()=>publish(true)}>撤销发布</button></div>}
      <small role="status">{[busy,note,media.error].filter(Boolean).join(' · ')||'试听与发布使用已选版本。未保存的调整仅留在本页，离开会停止后续补齐。'}</small>
    </header>
    <div className="vs-body">
      <nav aria-label="本幕台词">{beats.map((v,i)=>{
        const saved=selected(v),j=chosen(i),available=choices(i);
        return <button key={v.id} ref={i===index?currentLine:undefined} disabled={!!busy} aria-current={i===index?'step':undefined} onClick={()=>{go(i);say('');find('');}}>
          <small>{String(i+1).padStart(2,'0')}　{seconds(saved?.startMs??v.startMs)}　{saved?j?.status!=='ready'&&!score?.inherited?.some(a=>a.beatId===v.id&&a.jobId===saved.jobId)?'待核对':saved.locked?'已锁定':'已选用':
            available.some(pendingJob)?'生成中':available.some(j=>j.status==='ready')?'待选用':'待配音'}</small>
          <strong>{person(v)}{indices.includes(i)&&' · 选区'}</strong><span>{v.text}</span>
        </button>;
      })}</nav>
      <main key={b.id}>
        <div className="vs-actions"><strong>{person(b)}</strong><small>第 {index+1} 句　{seconds(b.startMs)} – {seconds(b.startMs+b.durationMs)}</small>
          {line&&<button disabled={!!busy} onClick={()=>void run('保存锁定',s=>save({...line,locked:!locked},s))}>{locked?'解锁':'锁定已选版本'}</button>}
          {line&&!locked&&<button disabled={!!busy} onClick={()=>void run('撤下选用',s=>save(null,s))}>撤下选用</button>}
        </div>
        <blockquote>{b.text}</blockquote>
        <VoiceReference {...reference} beat={b} start={p.startMs+p.pauseMs} end={recording?.length&&Number.isFinite(end)?end:undefined}/>
        <div className="vs-track" aria-label="本句在整幕中的位置">
          <i style={{left:b.startMs/duration*100+'%',width:b.durationMs/duration*100+'%'}}/>
          <button aria-label="拖动调整本句起点" title="拖动本句，或在下方输入起点" disabled={disabled}
            onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);drag.current={x:e.clientX,width:e.currentTarget.parentElement!.clientWidth,initial:p.startMs};}}
            onPointerMove={move} onLostPointerCapture={()=>{drag.current=undefined;}}
            onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();patch({startMs:Math.max(0,Math.min(duration-1,p.startMs+(e.key==='ArrowLeft'?-100:100)))});}}}
            style={{left:(p.startMs+p.pauseMs)/duration*100+'%',width:clipLength/Math.max(.25,rate)/duration*100+'%'}}>
            {recording?.wave&&<svg aria-hidden="true" viewBox="0 0 112 100" preserveAspectRatio="none">
              {recording.wave.map((h,i)=><rect key={i} x={i} y={(100-h)/2} width=".82" height={h}/>)}
            </svg>}
          </button>
        </div>
        <div className="vs-actions"><small>0 s　·　{seconds(p.startMs+p.pauseMs)} 开口{recording?.length?' → '+seconds(end):' · 暂按剧本时长占位'}　·　幕尾 {seconds(duration)}</small>
          <button disabled={disabled||!recording?.length||fit<.25||fit>4} onClick={()=>patch({rate:fit})}>适配段尾</button>
          <button disabled={disabled} onClick={()=>patch({startMs:b.startMs,pauseMs:0,rate:1})}>复位时间</button>
        </div>
        <div className="vs-grid">
          <label>起点 ms<input disabled={disabled} type="number" min="0" max={duration-1} step="1" value={p.startMs} onChange={e=>patch({startMs:Math.round(+e.target.value)})}/></label>
          <label>句前停顿 ms<input disabled={disabled} type="number" min="0" max="5000" value={p.pauseMs} onChange={e=>patch({pauseMs:Math.round(+e.target.value)})}/></label>
          <label>语速 ×<input disabled={disabled} type="number" min=".25" max="4" step=".01" value={rate} onChange={e=>patch({rate:+e.target.value})}/></label>
        </div>
        {(over||badTime||overlap||rate<.7||rate>1.4)&&<small role="alert">{badTime?'起点、停顿或语速超出范围':over?'超出幕尾，请提前开口或调整语速':overlap?'可能与下一句重叠，请核对时间':'大幅变速可能影响听感'}</small>}
        <div className="vs-actions"><strong>试听与选用</strong>
          <select aria-label="切换试听版本" value={take?.id??''} disabled={!!busy} onChange={e=>{
            const j=takes.find(j=>j.id===e.target.value);
            if(j)patch({candidate:j.id,...(j.performance?{voice:j.performance.solo?j.voiceId??'':'',emotion:j.performance.emotion,delivery:j.performance.delivery}:{})});
          }}>
            {!take&&<option value="">{line?'原录音已失效':'暂无候选'}</option>}
            {takes.map((j,i)=><option key={j.id} value={j.id}>{line?.jobId===j.id?'已选 · ':''}版本 {takes.length-i} · {name(j.voiceId)} · {score?.inherited?.some(l=>l.jobId===j.id)?'旧版沿用':jobNote(j)} · {voiceJobTime(j.createdAt)}</option>)}
          </select></div>
        {pending&&<small>{jobNote(pending)}</small>}
        {take?.referenceIssue&&<small role="alert">{take.referenceIssue.characterName} 第 {take.referenceIssue.segmentIndex+1} 段缺少匹配参考，请在声音工坊核对声线和表达。</small>}
        {take&&<small>{take.performance?expression(take.performance)+' · ':''}{inherited?'沿用自 v'+inherited.revision:voiceJobRenderDescription(take)??jobNote(take)} {recording?.error}</small>}
        {recording?.url&&<audio controls ref={player} key={recording.url} src={recording.url} aria-label="本句试听" onLoadedMetadata={e=>{if(!badTime)e.currentTarget.playbackRate=rate;}}/>}
        {changedTake&&<small>表演参数已变，需重新生成才会改变录音。保存时间会使用当前试听版。</small>}
        <div className="vs-actions">
          <button className="sc-primary" disabled={blocked||locked||!ready||badTime||over||!recording?.url} onClick={()=>void run('保存中',s=>save(clip(take!,b,p),s))}>
            {line&&line.jobId===take?.id?'保存本句时间':'选用此版及时间'}</button>
          {locked&&<small>已锁定，解锁后可调整。</small>}
        </div>
      </main>
      <aside>
        <strong>本句表演</strong>
        <small>{baseLabel(media.engine)} · {media.engine==='unknown'?'请刷新任务确认引擎':external?'生成会发送台词到外部服务':'本机合成'}。调整不会改变人物绑定。</small>
        <label>查找声线<input type="search" value={search} placeholder="输入档案名" disabled={disabled} onChange={e=>find(e.target.value)}/></label>
        <label>声线<select disabled={disabled} value={p.voice} onChange={e=>patch({voice:e.target.value})}>
          <option value="">{defaultId(b)?'默认 · '+name(defaultId(b)):'未分角，请选择'}</option>
          {p.voice&&!profiles.some(v=>v.id===p.voice)&&<option disabled value={p.voice}>{name(p.voice)} · 待核对</option>}
          {profiles.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}
        </select></label>
        {p.voice&&others.length>0&&<button disabled={disabled} onClick={useSameActor}>同角色未配句沿用 · {others.length}</button>}
        {media.hasMore&&<button disabled={media.loading} onClick={media.more}>载入更多档案</button>}
        <div className="vs-grid">
          <label>情绪<select value={p.emotion??''} disabled={disabled} onChange={e=>patch({emotion:e.target.value as Advice['emotion']||null})}>
            <option value="">随剧本</option>{emotions.map(v=><option key={v} value={v}>{labels[v]}</option>)}
          </select></label>
          <label>说话方式<select value={p.delivery??''} disabled={disabled} onChange={e=>patch({delivery:e.target.value as Advice['delivery']||null})}>
            <option value="">随剧本</option>{deliveries.map(v=><option key={v} value={v}>{labels[v]}</option>)}
          </select></label>
        </div>
        <small>根据同角色可用参考匹配，情绪以试听为准。</small>
        <label>表演要求<textarea rows={3} maxLength={500} value={p.instruction} disabled={disabled} placeholder="例如，停半拍，压低声音，慢慢说" onChange={e=>patch({instruction:e.target.value,proposal:undefined})}/></label>
        <div className="vs-actions">
          <button disabled={disabled||!p.instruction.trim()} onClick={()=>patch({...interpretCue(p.instruction),proposal:undefined})}>本地解析</button>
          <button disabled={disabled||!p.instruction.trim()} onClick={offer}>单句 AI 建议</button>
        </div>
        <small>AI 会发送本句台词、剧本提示与要求，手动采用。</small>
        {p.proposal&&<div className="vs-actions"><small>{expression(p.proposal)} · {p.proposal.rate}× · 停 {p.proposal.pauseMs} ms</small>
          <button disabled={disabled} onClick={()=>patch({...p.proposal,proposal:undefined})}>采用建议</button></div>}
        <div className="vs-actions">
          <button className="sc-primary" disabled={disabled||!!pending||!actor||!canCreate} onClick={()=>generate(false)}>生成候选</button>
          <button disabled={disabled||!!pending||!actor||!canCreate||!takes.length} onClick={()=>generate(true)}>重做本句</button>
        </div>
        <small>相同设置优先复用。重做会新增录音，保留旧版。</small>
      </aside>
    </div>
  </section>;
}
