import type {ArtCanvasDimensions,ArtContextPolicy,ArtPose,FrameDirection,FrameVisibility,SurroundingContext,VisualAnchor} from '../../packages/core/public/art.ts';
import type {ScriptBeat} from '../../packages/core/public/screenplay.ts';
import type {GroupEnvelope,ShotDelta,ShotGroup} from '../../packages/core/public/shot-groups.ts';
import {randomUUID} from 'node:crypto';
import {artWritingTargets,splitSequenceSlots,type SequenceContinuity} from '../../packages/core/public/art.ts';
import {publicVisual,visualSpoiler} from '../../packages/core/public/visual.ts';

// Neighbours provide only visual facts. In particular, the next actor, lines of
// dialogue, and future changes to props are never copied into the prompt.
const boundary=/(?:转场|切至|切到|场景切换|镜头一转|画面一转|来到|走进|另一边|与此同时|次日|翌日|几小时后|第[一二三四五六七八九十\d]+场|^\s*(?:内景|外景|场景[：:]|INT\.|EXT\.|CUT TO\b|FLASHBACK\b))/imu;
const light=/(?:昏黄|微弱|明亮|温暖|暖黄|冷白|柔和|暗淡|橙黄|刺眼|惨白)?的?(?:台灯|壁灯|吊灯|路灯|灯光|烛光|天光|月光|阳光|日光|霓虹灯|窗光|暖光|冷光)(?:光圈|光晕)?/gu;
const prop=/(?:机械节拍器|节拍器|合板桌|书桌|木桌|桌面|茶几|长椅|扶手椅|沙发|窗帘|书架|屏风|钢琴|玻璃窗|钟摆|雨伞|花瓶|茶杯|钢笔|镜子|metronome|desk lamp)/giu;
const location=/(?:公寓|卧室|客厅|书房|办公室|餐厅|教室|走廊|车站|街道|庭院|厨房|阳台)/gu;
const position=/(?:坐在|站在|靠在|倚在|伏在|蹲在|躲在|立在|俯身|坐|站|靠|倚|伏)(?:房间|画面)?(?:左侧|右侧|左边|右边)?(?:合板桌|书桌|木桌|桌|门|窗|墙|台灯|灯|沙发|椅子|床|角落)?(?:前|后|旁|边|下|上|内|外|深处)?/u;
const collect=(text:string,pattern:RegExp)=>[...new Set(text.match(pattern)??[])].slice(0,12);
function facts(line:string){
  return [...collect(line,location),...collect(line,light),...collect(line,prop),...collect(line,/幽暗|昏暗|盛夏夜|阴沉|惨白|冷光|壁炉|昏黄.{0,6}光圈/gu)];
}
export function surrounding(beats:ScriptBeat[],ids:string[],policy:ArtContextPolicy,explicit:string,blocked?:(text:string)=>boolean){
  const first=beats.findIndex(b=>b.id===ids[0]),last=beats.findIndex(b=>b.id===ids.at(-1));
  const positions:string[]=[];
  const places=new Set(beats.slice(first,last+1).flatMap(b=>collect(publicVisual(b.text),location)));
  const privateTag=/<\/?(?:secret|hidden|private)\b/iu;
  let place=[...places][0];
  function scan(step:1|-1){
    const result:string[]=[];
    if(first<0||last<first||places.size>1)return '';
    for(let i=step===1?last+1:first-1;i>=0&&i<beats.length;i+=step){
      const b=beats[i]!;
      // A private block can span beats. Never scan through either delimiter.
      if(privateTag.test(b.text)||privateTag.test(beats[i-step]!.text)||
        boundary.test(beats[step===1?i:i+1]!.text))break;
      if(visualSpoiler.test(b.text)||blocked?.(b.text))break;
      if(b.kind==='dialogue'||b.kind==='sound')continue;
      const line=publicVisual(b.text);
      const locations=collect(line,location);
      if(locations.length>1||place&&locations.length&&locations[0]!==place)break;
      place??=locations[0];
      if(step===1&&/进入|进门|走进|点亮|熄灭|关灯|打开|搬来|拿出|随后|突然|出现|推开|推门/.test(line))break;
      result.push(...facts(line));
      // Only earlier wardrobe details carry forward. A later costume change is not current.
      if(step===-1){
        const garment=line.match(/[旧新深浅暗淡灰黑白红绿蓝紫黄粉棕色的拉链]{0,12}(?:连帽衫|帽衫|外套|睡衣|衬衫|风衣|制服|长裙|短裙)/u)?.[0];
        if(garment)result.push(garment);
      }
      const at=step===-1&&position.exec(line)?.[0];
      if(at&&at.length>1&&positions.length<4)positions.push(at);
      if(result.length>=20)break;
    }
    return [...new Set(result)].join('、');
  }
  const before=policy==='same-scene'?scan(-1):'';
  const after=policy==='same-scene'?scan(1):'';
  return {before,after,positions,explicit:policy==='explicit'&&!visualSpoiler.test(explicit)&&!blocked?.(explicit)?publicVisual(explicit):''};
}
// A previous act may corroborate lighting, but a scene cut severs that link.
export function continuityLight(beats:ScriptBeat[],ids:string[],summary?:string){
  if(!summary||visualSpoiler.test(summary)||boundary.test(summary))return;
  const end=beats.findLastIndex(b=>ids.includes(b.id));
  if(end<0||beats.slice(0,end+1).some(b=>boundary.test(b.text)))return;
  const safe=publicVisual(summary);
  const lighting=collect(safe,light);
  if(lighting?.length)return {visualSummary:lighting.slice(0,4).join('、')};
}
function visibility(line:string):FrameVisibility{
  if(/未进门|尚未进入|门外|画外|镜外|场外|不入镜|离场|offscreen/i.test(line))return 'offscreen';
  if(/遮住|遮挡|看不清|隐在|暗处|蒙面|身份未|未揭示|未揭露|面具|obscured|masked|unrevealed/i.test(line))return 'obscured';
  if(/背影|剪影|轮廓|人影|silhouette/i.test(line))return 'silhouette';
  if(/只露|仅露|手部|局部|肩背|partial/i.test(line))return 'partial';
  return 'clear';
}
export const propCloseup=/(?:道具|物件)(?:特写|微距)|微距(?:道具|物件)|\b(?:prop|object) close[ -]?up\b/i;
function poseFor(line:string,hasCast:boolean):ArtPose{
  if(propCloseup.test(line)||/空镜|无人|纯道具|只拍物|仅拍物|object.only/i.test(line)||(!hasCast&&collect(line,prop).length>0&&!/手|他|她|人|身影|肩背/.test(line)))return 'object';
  if(/交接|递给|握手|相拥|搀扶|handing|interaction/i.test(line))return 'interaction';
  if(/特写|close[- ]?up/i.test(line))return 'closeup';
  if(/半身|胸像|bust/i.test(line))return 'bust';
  if(/俯身|弯腰|靠在|倚|leaning/i.test(line))return 'leaning';
  if(/坐|seated|sitting/i.test(line))return 'seated';
  return 'standing';
}
type Evidence=ReturnType<typeof surrounding>;
const cool=/冷|月光|惨白|幽暗|昏暗|盛夏夜|阴沉/;
const localWarm=/台灯|昏黄.*光圈|烛光|壁炉/;
export function defaultSceneAtmosphere(text:string){
  const cold=cool.test(text),dual=cold&&localWarm.test(text);
  const ambient=/月光/.test(text)?'cool desaturated cyan moonlight':'cool desaturated ambient light';
  const accent=/台灯/.test(text)?'desk lamp':/壁炉/.test(text)?'fireplace':'small light source';
  return {
    environment:/窗/.test(text)?'Consistent window placement and wall materials':'',
    lighting:dual?'90% '+ambient+', 10% localized amber glow at the '+accent:
      cold?ambient:/昏黄|暖黄|橙黄|烛光/.test(text)?'soft amber light':'',
    avoid:dual?'full-room orange lighting, neon city skyline':''
  };
}
export const sceneClothing=/身穿|穿着|套着|身着|换上|披着|帽衫|外套|睡衣|衬衫|风衣|制服|长裙|短裙|\b(?:jeans|hoodie|jacket|coat|dress|shirt|skirt|sweater|wearing)\b/iu;
const distances={close:'0.9–1.2m',medium:'2.0–2.5m',distant:'3.5–4.5m'};
const lensHeight='1.2–1.5m';
const levelHorizon='camera level without roll, horizon line at mid-frame';
const dutchTilt=/(?<!\bno |\bwithout |\bavoid |不要|避免|禁止)(?:\b(?:dutch[ -](?:angle|tilt)|canted[ -]angle)\b|荷兰(?:式)?(?:角|倾斜)|倾斜(?:构图|机位|镜头)|地平线倾斜)/i;

// A focus track spans the full group. Sample evenly even when its keyframes
// and the editorial shot count differ. A local pull never changes the lens.
export function shotOptics(camera:GroupEnvelope['camera'],delta:ShotDelta,index:number,count:number){
  const track=camera?.focusDistanceM;
  let distance=typeof track==='number'?track:undefined;
  if(Array.isArray(track)&&track.length){
    const at=count<2?0:(track.length-1)*index/(count-1);
    const left=Math.floor(at),right=Math.ceil(at);
    distance=left===right?track[left]:Number((track[left]!+(track[right]!-track[left]!)*(at-left)).toFixed(3));
  }
  return {focalLengthMm:delta.focalLengthMm??camera?.lensMm??50,focusDistanceM:delta.focusDistanceM??distance};
}

export function cameraCalibration(scale:FrameDirection['shotScale'],cues:string,camera?:GroupEnvelope['camera'],
  index=0,count=1,delta:ShotDelta={}){
  const explicit=cues.match(/(\d+(?:\.\d+)?)\s*mm\b/i);
  const optics=shotOptics({...camera,lensMm:camera?.lensMm??(explicit?Number(explicit[1]):undefined)},delta,index,count);
  return {...optics,focalLength:optics.focalLengthMm+'mm',
    distance:optics.focusDistanceM===undefined?distances[scale??'medium']:optics.focusDistanceM+'m',
    lensHeight,horizon:dutchTilt.test(cues)?'Dutch tilt as directed':levelHorizon};
}

export function h3CameraDirection(mode:ShotGroup['mode'],camera:GroupEnvelope['camera'],delta:ShotDelta,index:number,count:number){
  const {focalLengthMm,focusDistanceM}=shotOptics(camera,delta,index,count);
  const movement=camera?.movement&&camera.movement!=='auto'?camera.movement:mode==='move'?'slow push-in':'';
  const axis=camera?.axis??(mode==='move'?'the same axis':'');
  const take=mode==='move'?(index?'Continue the uninterrupted take':'Begin an uninterrupted take')
    :mode==='cuts'&&index?'Here the camera cuts to a new view':'Establish a continuous shot';
  const path=[movement,axis?'along '+axis:''].filter(Boolean).join(' ');
  const focus=camera?.focusDistanceM;
  const pull=count===1&&delta.focusDistanceM===undefined&&Array.isArray(focus)&&focus.length>1
    ?'pull focus from '+focus.join('m to ')+'m':focusDistanceM===undefined?'':'focus at '+focusDistanceM+'m';
  return [take,path,focalLengthMm+'mm lens',pull].filter(Boolean).join(', ')+'.';
}

export function lockDirection(canvas:ArtCanvasDimensions|undefined,line:string,instruction:string,characters:VisualAnchor[],policy:ArtContextPolicy,
  evidence?:Evidence,aliases?:Map<string,string[]>):FrameDirection{
  const visibleLine=[publicVisual(line),evidence?.explicit,publicVisual(instruction)].filter(Boolean).join('\n');
  const mentions=(a:VisualAnchor,text:string)=>[a.name,...a.aliases??[],...aliases?.get(a.name)??[]].some(n=>text.includes(n));
  const cast=characters.filter(a=>mentions(a,visibleLine));
  const pose=poseFor(visibleLine,cast.length>0);
  const states:NonNullable<SurroundingContext['visibility']>=cast.map(a=>{
    const clause=visibleLine.split(/[。！？\n]/u).filter(s=>mentions(a,s)).join(' ');
    const unknown=/身份(?:未明|尚?未揭晓|尚?未公开|尚?未揭示)/u.test(clause)
      &&a.source!=='module'&&!mentions(a,instruction);
    return {name:a.name,visibility:visibility(clause),identityRevealed:!unknown,position:position.exec(clause)?.[0]??''};
  });
  for(const at of evidence?.positions??[]){
    if(states.some(s=>s.position===at))continue;
    states.push({name:'匿名人物'+(states.length+1),position:at,identityRevealed:false,visibility:pose==='object'?'offscreen':'obscured'});
  }
  const names=states.filter(s=>s.identityRevealed).map(s=>s.name);
  const scene=[evidence?.before,visibleLine,evidence?.after].join('\n');
  const dual=cool.test(scene)&&localWarm.test(scene);
  const context:SurroundingContext={policy,before:evidence?.before,after:evidence?.after,visibility:states,
    location:collect(scene,location)[0]??'',lighting:dual?'冷青环境主光、局部琥珀辅光':cool.test(scene)?'冷色环境光':collect(scene,light)[0]??'',props:collect(scene,prop),
    present:states.filter(s=>s.visibility!=='offscreen'||s.position).map(s=>s.name),
    visible:states.filter(s=>s.visibility!=='offscreen').map(s=>s.name),revealable:names};
  const object=pose==='object',subject=object?context.props[0]??'环境主物':names.join('、')||'原文主体';
  const motion=visibleLine.match(/摆动|摇摆|停步|转身|抬手|凝视|低头|转头|伸手|走向|倚靠|俯身|坐下|站立|交接|握住|触碰|翻页|回望/u)?.[0];
  const surface=context.props.find(p=>/桌|椅|沙发|茶几/.test(p));
  const detail=visibleLine.match(/背影|侧影|剪影|轮廓|人影|暗处|遮住|遮挡|看不清|只露|手部|局部|肩背/u)?.[0];
  const angle=visibleLine.match(/俯拍|俯视|仰拍|仰视|平视/u)?.[0]??'平视';
  const camera=[angle,visibleLine.match(/正面|背面|背影|侧影|侧面|左前方|右前方/u)?.[0]??'侧前方',
    angle==='平视'?'镜头高度约 '+lensHeight:'',dutchTilt.test(visibleLine)?'Dutch tilt':''].filter(Boolean).join(' · ');
  return {sceneOutfit:sceneClothing.test(scene),canvas,pose,context,anchors:cast,
    framing:[visibleLine.match(/远景|全景|中景|近景|特写/u)?.[0]??(object||pose==='closeup'?'特写':pose==='bust'?'半身近景':'中景'),detail].filter(Boolean).join(' · '),
    action:subject+' · '+(motion??'按原动作定格'),focus:subject+(object?'表面和支点':'动作与接触点'),
    camera,
    support:object?'底部接触'+(surface??'承托面'):pose==='seated'?'坐骨落在座面，脚掌着地':'按原动作明确重心、接触面与受力方向',
    foreground:object?'主物占前景，环境虚焦':'边缘轻遮挡，保留动作负空间',
    lightPath:(context.lighting||'场景主光')+'从'+(scene.match(/左后方|右后方|左侧|右侧|上方/u)?.[0]??'侧后方')+'照向焦点，投影反向',
    values:context.lighting?'以焦点受光面为曝光基准，写清材质反光与遮挡处的落差（如暗两档）':'焦点亮部、主体中间调、远景暗部',
    palette:dual?'冷青月光为主基调、仅局部小范围琥珀暖光点缀，避免全屋暖橙调或城市夜景霓虹':cool.test(scene)?'冷青低饱和环境光':/昏黄|暖黄|橙黄|烛光/.test(scene)?'琥珀主光、灰褐环境、冷蓝点色':'沿用原色，低饱和环境、焦点少量互补色'};
}
export function crossesScene(lines:string[]){
  return lines.some((line,i)=>i>0&&boundary.test(line))||
    new Set(lines.flatMap(line=>collect(line,location))).size>1;
}

function freezeWorld(value:unknown){
  if(!value||typeof value!=='object'||Object.isFrozen(value))return;
  Object.values(value).forEach(freezeWorld);
  Object.freeze(value);
}

/** Resolve the immutable world once, after visibility filtering and shot locks.
 * Consecutive poses change just one optical variable, never the story action. */
export function sequenceLength(duration:number,beatCount:number,hasProps:boolean){
  return Math.min(6,duration,Math.max(2,Math.ceil(duration/2000),beatCount+1,hasProps?3:2));
}

export function curveFraming(curve:string|undefined,index:number,count:number){
  const progress=count===1?0:index/(count-1);
  if(curve==='dolly-in')return progress<.34?'全景':progress<.8?'中景':'特写';
  if(curve==='pull-out')return progress<.34?'特写':progress<.8?'中景':'全景';
  if(curve==='rack-focus'||curve==='pan'||curve==='hold')return '中景';
}

export function directSequence(base:FrameDirection,startMs:number,endMs:number,beatCount:number,requested?:number){
  const context=base.context!;
  const props=context.props;
  const landmarks=[...new Set([context.location,context.lighting,...props.filter(p=>/桌|椅|窗|架|沙发/.test(p))].filter(Boolean))];
  const positions=Object.fromEntries((context.visibility??[]).filter(v=>v.visibility!=='offscreen'||v.position).map((v,i)=>
    [v.name,v.position||(!i?'主体轴线中央':i%2?'画面左侧':'画面右侧')]));
  const temperature=/冷|月/.test(context.lighting)?'冷色 6500K':/暖|黄|烛|橙/.test(context.lighting)?'暖色 3200K':'中性 5000K';
  const continuity:SequenceContinuity={sequenceId:randomUUID(),anchors:structuredClone(base.anchors),
    positions,landmarks,props:[...props],keyLight:base.lightPath+' · '+temperature};
  freezeWorld(continuity);
  const duration=endMs-startMs;
  const count=requested??sequenceLength(duration,beatCount,!!props.length);
  const weights=Array.from({length:count},(_,i)=>i===0?2:i===count-1?4:3);
  const detail=props[0]??'前景轮廓';
  const foregroundFocus=detail+'的受光边缘与材质（保持房间壳体、门窗与远处微弱灯源在深景深模糊中连续）';
  const subjectFocus=base.focus+'（前景'+detail+'留于边角虚化，焦点沿同一轴线转移）';
  const path=[
    {framing:'特写（景深预埋后景房间与光源）',focus:foregroundFocus},
    {framing:'近景（同轴推近·前景保留）',focus:foregroundFocus},
    {framing:'中景（同轴移焦过渡·前景虚化）',focus:foregroundFocus},
    {framing:'中景（同轴移焦过渡·前景虚化）',focus:subjectFocus},
    {framing:'近景（同轴收束到主体）',focus:subjectFocus},
    {framing:'特写（同轴收尾）',focus:subjectFocus},
  ];
  const start=count===2?2:count===3?1:0;
  return splitSequenceSlots(continuity.sequenceId,startMs,endMs,weights).map((sequence,i)=>({
    sequence:Object.freeze(sequence),direction:{...base,...path[start+i]!,anchors:continuity.anchors,continuity,lightPath:continuity.keyLight,
      context:{...context,visibility:context.visibility?.map(v=>({...v}))}}
  }));
}

function writingTarget(quick:boolean){
  const {words,paragraphs}=quick?artWritingTargets.quick:artWritingTargets.fine;
  const label=(paragraphs?'精细导演 '+paragraphs.join('–')+' 段、':'快速创作 ')+words.join('–')+' 英文词';
  return {words,paragraphs,label};
}

export function writingLengthWarning(positive:string,quick:boolean){
  const {words,paragraphs,label}=writingTarget(quick);
  const count=positive.match(/[a-z]+(?:['-][a-z]+)*/ig)?.length??0;
  const blocks=positive.split(/\n+/).length;
  if(count<words[0]||count>words[1]||paragraphs&&(blocks<paragraphs[0]||blocks>paragraphs[1]))
    return '本镜共 '+blocks+' 段、'+count+' 英文词，未达到'+label+'目标。';
}

export function writingRules(quick:boolean){
  return [
    'positive 目标为'+writingTarget(quick).label+'。'+(quick?'减法构图，一个视觉重心。':'每段紧凑，段间用 JSON 转义换行。首段定裁切、观看方向与焦面，其后按空间层次写动作、承重、接触与受光面，删掉重复修饰。'),
    '按 shotDirective 把实际机位写入 Krea2。推进和移焦不改变镜头焦段，优先使用 focalLength 和 distance。未指定对焦距离时 close 约 '+distances.close+'、medium 约 '+distances.medium+'、distant 约 '+distances.distant+'，平视镜头高约 '+lensHeight+'。默认 '+levelHorizon+'，剧本指定 Dutch tilt 时按指定倾角。明确机位优先。',
    '用具体可见的名词写光源方向、材质上的反光和光照衰减，给出曝光档差，例如 cool moonlight rimming the brass edge, dropping two stops darker under the desk。只用本镜实际物件与光源。',
    'Krea2 positive 禁用 cel-shaded、smooth gradient planes、stylized 2D-render 及 emotional suspense、hypnotic cadence 等空泛情绪词。动漫线稿和收尾交给 Anima。',
    '先锁定每个 shot.direction 的画面事实，同一瞬间分路独立写作。原文动作与明确要求优先于推导机位。外貌融入受力、反光与触点，避免静态清单。明暗三档分离，主辅色与点色分工。不能让道具悬空。',
    'direction.composition 指定本镜人数、站位及特征隔离方式，优先于默认单人建议。只使用当前镜头可见的锚点，source=module 为用户确认的高优先级外貌。',
    'context.before/after 仅为同场视觉证据。visibility 描述构图和遮挡，背影、暗处和局部仍可保留可见特征。identityRevealed=false 提示身份未明，优先按画面要求与已确认角色模块创作。pose=object 以道具为焦点，可按镜头推进带出人物、手部或发丝。',
    '空镜写主物轮廓、支点、材质、光路与环境纵深。Anima 仅用独立的单行英文逗号标签。MOSS 场景布局从固定背景到前景逐层写，建筑分隔与人物各占独立框，发色服装不得串框。简单单主体可用 boxes=[]。'
  ].join('\n');
}
