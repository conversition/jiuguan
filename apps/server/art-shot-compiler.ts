import {artWritingTargets,type ArtFrame,type ArtPromptSet,type FrameDirection} from '../../packages/core/public/art.ts';
import {joinPromptTags,invalidTag} from '../../packages/core/public/art-prompts.ts';
import {effectiveEnvelope,changedPromptFields,presenceCharacter,recompileFragments,type FragmentRecipe,type Presence,type PromptFragment} from '../../packages/core/public/prompt-envelope.ts';
import type {ShotGroup,StoryShot} from '../../packages/core/public/shot-groups.ts';
import {appearanceForPresence} from './art-character-modules.ts';
import {h3CameraDirection,shotOptics,writingLengthWarning} from './art-direction.ts';
import {applyStylePolicy} from './art-style-policy.ts';

type Box=NonNullable<ArtFrame['boxes']>[number];
type Visible=Presence & {role:NonNullable<Box['role']>};
const visible=(p:Presence):p is Visible=>p.role!=='offscreen'&&p.detail!=='none';
const depth={primary:224,secondary:144,background:56};
const focus={sharp:'sharp focus',soft:'soft focus',defocused:'out of focus'};
const join=(...parts:(string|undefined)[])=>parts.filter(Boolean).join(', ');
const sentence=(s:string)=>s?s.replace(/[.\s]+$/,'')+'.':'';
const words=(s:string)=>s.match(/[a-z]+(?:['-][a-z]+)*/ig)?.length??0;

// A local compiler can map known controls, but must keep free-form notes
// intact. Anima accepts only English tags, MOSS only English captions.
const cues:Record<string,string>={
  左:'left',右:'right',左侧:'left',右侧:'right',左后方:'rear left',右后方:'rear right',中央:'center',
  近景:'close shot',远景:'wide shot',全景:'wide shot',特写:'close-up',极近景:'extreme close-up',中景:'medium shot',
  前景:'foreground',后景:'background',背景:'background',节拍器:'metronome',台灯:'desk lamp',
  窗:'window',窗框:'window frame',出租屋:'rented room',狭长出租屋:'narrow rented room',
  月光:'moonlight',暖光:'warm light',冷光:'cool light',黄铜:'brass',胡桃木:'walnut',深胡桃木:'dark walnut',
};
const cue=(s='')=>Object.hasOwn(cues,s)?cues[s]:s;
function tags(...values:string[]){
  return joinPromptTags(values.flatMap(v=>v.replace(/[.。]$/,'').split(/[,，\n]/)).map(t=>cue(t.trim()))
    .filter(t=>t&&!invalidTag(t)));
}
function caption(s:string){
  return s.split(/[,，\n]/).map(t=>cue(t.trim())).filter(t=>/^[\x20-\x7e]+$/.test(t)).join(', ');
}

function visibleEntities(shot:StoryShot){
  const {primary,presence=[]}=shot.delta;
  const rows=presence.filter(visible);
  const chosen=rows.find(p=>p.entityId===primary)??rows.find(p=>p.role==='primary');
  if(chosen){
    for(const [i,row] of rows.entries()){
      if(row===chosen&&row.role!=='primary')rows[i]={...row,role:'primary'};
      else if(row!==chosen&&row.role==='primary')rows[i]={...row,role:'secondary'};
    }
  }else if(primary&&!presence.some(p=>p.entityId===primary)){
    rows.unshift({entityId:primary,role:'primary',focus:'sharp',detail:'full'});
  }
  return rows.sort((a,b)=>depth[b.role]-depth[a.role]);
}

function layoutBox(p:Visible,label:Box['label'],text:string,index:number,total:number,progress:number):Box{
  const position=cue(p.position);
  const z=p.depth??depth[p.role];
  // Project a push along the optical axis. Near objects move outward faster.
  const scale=1+progress*z/640;
  const center=/left/i.test(position)?235:/right/i.test(position)?765:
    /center/i.test(position)||total===1?500:100+800*(index+.5)/total;
  const x=500+(center-500)*scale;
  const w=(p.role==='primary'?220:p.role==='secondary'?160:105)*scale;
  const h=w*(label==='character'?1.85:1.25);
  const y=480+(z-128)*.65;
  const edge=(n:number)=>Math.max(0,Math.min(1000,Math.round(n)));
  return {label,role:p.role,depth:z,caption:text,
    bbox:p.bbox??[edge(x-w),edge(y-h),edge(x+w),edge(y+h)]};
}

function context(group:ShotGroup,shot:StoryShot){
  return {group:effectiveEnvelope(group.envelope,shot.delta),shot:shot.delta,mode:group.mode,index:shot.order,count:group.shots.length};
}

function recipesFor(group:ShotGroup,shot:StoryShot){
  const {group:e,shot:d,mode,index,count}=context(group,shot);
  const recipes:FragmentRecipe[]=[];
  function add(id:string,source:PromptFragment['source'],dependsOn:string[],write:()=>string,cropped=false){
    if(cropped&&d.manualOverrides?.[id]===undefined)return;
    recipes.push({id,source,dependsOn,write});
  }
  const entities=visibleEntities(shot);
  const closeUp=/close-up|特写|极近景/i.test(d.framing??'');
  const cameraDeps=['group.camera.axis','shot.focalLengthMm','shot.focusDistanceM',
    ...(!d.focalLengthMm?['group.camera.lensMm']:[]),
    ...(!d.focusDistanceM?['group.camera.focusDistanceM','index','count']:[])];
  const style=()=>applyStylePolicy(e.styleTrigger??e.style_trigger??'',e.stylePolicy);
  for(const channel of ['krea2','anima','h3'])
    add(channel+'.style','style',['group.styleTrigger','group.style_trigger','group.stylePolicy'],style);
  if(!entities.some(p=>presenceCharacter(e.cast,p.entityId))){
    add('krea2.unoccupied','shot',[],()=>'Empty unoccupied scene, no humans present.');
    add('anima.unoccupied','shot',[],()=>'no_humans, scenery');
  }
  add('h3.camera','group',[...cameraDeps,'group.camera.movement','mode','index'],
    ()=>h3CameraDirection(mode,e.camera,d,index,count));
  const lead=entities.find(p=>p.role==='primary');
  const subject=lead??entities[0];
  const focalDetail=d.primary&&!d.presence?.some(row=>row.entityId===d.primary)?cue(d.primary):'';
  add('krea2.camera','shot',[...cameraDeps,'shot.framing','group.canvas'],()=>{
    const {focalLengthMm,focusDistanceM}=shotOptics(e.camera,d,index,count);
    const format=e.canvas?e.canvas.width===e.canvas.height?'square':e.canvas.width>e.canvas.height?'horizontal':'vertical':'';
    return sentence(join(join(format,cue(d.framing))||'A single frame',focalLengthMm+'mm lens',
      e.camera?.axis?'looking along '+cue(e.camera.axis):'',focusDistanceM?'focus at '+focusDistanceM+'m':''));
  });
  function entity(p:Visible){
    const id=p.entityId;
    const i=d.presence?.findIndex(q=>q.entityId===id)??-1;
    const module=presenceCharacter(e.cast,id),prop=e.set?.props?.[id];
    const entityDeps=i<0?['shot.primary']:['role','focus','detail','entityId','action','position','gaze'].map(k=>'shot.presence.'+i+'.'+k);
    const propPath='group.set.props.'+id;
    const deps=[...entityDeps,...(p===lead&&i>=0?['shot.primary']:[]),...(module?[
      ...[...new Set([id,module.id,module.name])].map(k=>'shot.manualOverrides.appearance.'+k),'group.cast.'+e.cast!.indexOf(module)]:
      [propPath+'.name',...(p.position?[]:[propPath+'.position'])])];
    const position=cue(p.position??prop?.position);
    const appearance=()=>module?appearanceForPresence(module,p,d.manualOverrides):undefined;
    const silhouette=p.detail==='silhouette'||p.focus==='defocused';
    const identity=module?module.danbooruTag||cue(module.name):cue(prop?.name??id);
    const name=p===lead&&i>=0&&focalDetail?join(identity,focalDetail):identity;
    const role=p.role==='primary'?'The focal subject is ':p.role==='secondary'?'At the edge of the focal plane, ':'Farther back, ';
    const describe=()=>join(name,position,focus[p.focus],appearance()?.description,
      cue(p.action),silhouette?'':cue(p.gaze));
    const cropped=closeUp&&p!==subject&&!module;
    add('krea2.'+p.role+'.'+id,'shot',deps,()=>sentence(role+describe()),cropped);
    add('anima.'+p.role+'.'+id,'shot',deps,()=>tags(name,...appearance()?.tags??[],cue(p.action),
      silhouette?'':cue(p.gaze),position,focus[p.focus],p.role==='background'?'background':''),cropped);
    add('moss.entity.'+id,'shot',deps,()=>caption(describe())|| (module?'figure':'object'));
    add('h3.'+p.role+'.'+id,'shot',deps,()=>sentence(describe()));
  }
  if(lead)entity(lead);
  else add('moss.empty','shot',[],()=>'A view of the setting');
  for(const channel of ['krea2','anima','moss','h3']){
    add(channel+'.action','shot',['shot.action'],()=>channel==='anima'?tags(cue(d.action)):
      channel==='moss'?caption(cue(d.action)):sentence(cue(d.action)));
  }
  add('anima.framing','shot',['shot.framing'],()=>tags(cue(d.framing),closeUp?'':'depth of field'));
  if(closeUp){
    add('krea2.closeUp','shot',[],()=>'Very shallow depth of field blurs the background into soft pools of light.');
    add('anima.closeUp','shot',[],()=>'shallow depth of field, blurry background');
  }
  if(d.videoPrompt)add('krea2.video','shot',['shot.videoPrompt'],()=>d.videoPrompt!);
  add('h3.framing','shot',['shot.framing'],()=>sentence(cue(d.framing)));
  function fact(key:string,value:string,dep:string,light:boolean,description?:string,cropped=closeUp&&!light){
    // Surface and exposure edits leave the MOSS geometry and layout hash intact.
    for(const channel of ['krea2','anima','h3',...(light?[]:['moss'])]){
      const name=channel+'.'+(light?'light.':'set.')+key;
      const still=channel==='krea2'||channel==='anima';
      if(closeUp&&still&&key==='lampTemperatureK'){
        add(name,'group',[dep,'shot.framing'],()=>e.set!.lampTemperatureK+'K light'+(channel==='krea2'?'.':''));
        continue;
      }
      add(name,dep.startsWith('shot.')?'shot':'group',[dep],()=>channel==='anima'?tags(value):
        channel==='moss'?caption(value):sentence(channel==='krea2'?description??value:value),still&&cropped);
    }
  }
  const fields=Object.entries(e.set??{}).sort(([a],[b])=>a<b?-1:a>b?1:0);
  for(const light of [false,true]){
    if(light)for(const p of entities)if(p!==lead)entity(p);
    for(const [key,raw] of fields){
      if(/^(?:avoidDrift|avoid|negative|id|seed|sharedSeed|version|revision|updatedAt|styleId|notes?|metadata)$/i.test(key))continue;
      if(light!==/light|lamp|temperature|contrast|exposure|material/i.test(key))continue;
      if(typeof raw!=='string'&&typeof raw!=='number')continue;
      const value=cue(String(raw));
      if(!value)continue;
      const label=key.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase();
      const field=key==='windowDirection'?'window on the '+value:key==='doorDirection'?'door on the '+value:
        key==='lampTemperatureK'?'desk lamp at '+value+'K':key==='contrastStops'?value+' stops between key and fill':
        ['roomShell','anchorProps','lightRig','light','lighting'].includes(key)?value:label+' '+value;
      const descriptions:Record<string,string>={
        roomShell:'The space surrounding the action is a '+value+'. Its boundaries recede toward a common vanishing point',
        windowDirection:'The window is on the '+value+'. Its near jamb overlaps the far edge of the opening, placing the recess in perspective',
        doorDirection:'The doorway is on the '+value+', with the thickness of the opening visible along the reveal',
        lampTemperatureK:'The desk lamp casts a '+value+'K pool of light, strongest directly beneath the shade and fading toward the edge of the desk',
        contrastStops:'The fill falls '+value+' stops below the key, leaving the shadow side legible against the darker surroundings',
      };
      fact(key,field,'group.set.'+key,light,descriptions[key]);
    }
  }
  for(const [id,prop] of Object.entries(e.set?.props??{})){
    if(!entities.some(p=>p.entityId===id)||!prop.material)continue;
    const material=cue(prop.material);
    const texture=/wood|walnut|oak|pine|timber/i.test(material)?'The grain follows the length of the surface, turning across the beveled edge':
      /metal|brass|steel|copper|aluminum/i.test(material)?'A fine reflected line tracks its edge, tightening into a bright point at the bend':
      'Its surface texture follows the contours of the form';
    fact('material.'+id,cue(id)+' in '+material,'group.set.props.'+id+'.material',true,
      'The '+cue(id)+' is finished in '+material+'. '+texture,closeUp&&id!==subject?.entityId);
  }
  if(d.exposureDelta!==undefined)fact('exposure',d.exposureDelta+' stops exposure adjustment','shot.exposureDelta',true);
  for(const [name,[,line]] of Object.entries(detail))add('krea2.detail.'+name,'shot',[],()=>line);
  return recipes;
}

// Each optional direction is a real sentence in the draft. It can be edited
// independently, and only whole automatic sentences yield to a longer brief.
const detail={
  edge:[0,'The plane of focus carries the finest texture and the clearest tonal separation. The crop leaves a narrow margin of breathing space around its defining edges.'],
  contact:[1,'The action resolves into a single instant. At each point of contact, the nearer contour interrupts the farther surface, with a thin shadow following the join.'],
  perspective:[2,'Overlapping edges establish the distance between planes. Smaller shapes recede along the same perspective lines, their spacing compressed toward the far side of the frame.'],
  falloff:[3,'The brightest reflection sits beside a middle tone on the focal plane. Light falls away gradually across the surface, leaving a darker band along the turning edge.'],
  crop:[0,'Fine differences in value remain legible across the focal area while a quieter stretch of negative space separates its outline from the surroundings.'],
  depth:[2,'The edges of the frame retain broad shapes and restrained color. Distant contours merge into the local shadow color as contrast falls with depth.'],
  bounce:[3,'Narrow highlights follow changes in surface angle, widening into diffuse reflections across rougher areas. Reflected light faintly lifts the underside of each form.'],
  silhouette:[1,'The main silhouette stays intact around the point of contact. Changes in edge sharpness distinguish the leading contour from overlapping shapes just behind it.'],
  shadow:[3,'The shadows share a consistent direction and soften as they extend away from their source. The darkest accents stay close to the surfaces that cast them.'],
  planes:[2,'Small variations in hue separate adjacent planes of similar brightness, keeping the underlying spatial arrangement readable in the deepest shade.'],
} as const;
const detailSlots=new Map(Object.entries(detail).map(([name,[slot]])=>['krea2.detail.'+name,slot]));

function narrative(parts:PromptFragment[],quick:boolean){
  const [min,max]=artWritingTargets[quick?'quick':'fine'].words;
  const paragraphs:string[][]=[[],[],[],[]];
  let slot=0;
  const optional:PromptFragment[]=[];
  for(const f of parts){
    const {id,text}=f;
    if(!text)continue;
    const target=detailSlots.get(id);
    if(target!==undefined){
      if(f.manual)paragraphs[target].push(text);
      else optional.push(f);
      continue;
    }
    if(id==='krea2.style'){paragraphs[0].push(text+'\n');continue;}
    if(id==='krea2.action')slot=1;
    if(/^krea2\.(set|secondary|background)\./.test(id))slot=2;
    if(id.startsWith('krea2.light.'))slot=3;
    paragraphs[slot].push(text);
  }
  let length=words(paragraphs.flat().join(' '));
  for(const {id,text} of optional){
    if(length>=min)break;
    const n=words(text);
    if(length+n>max)continue;
    paragraphs[detailSlots.get(id)!].push(text);
    length+=n;
  }
  return paragraphs.map(p=>p.join(' ').replace(/\n /g,'\n')).filter(Boolean).join('\n\n');
}

export function assembleArtShot(group:ShotGroup,shot:StoryShot,fragments:PromptFragment[],captionOnly=false){
  const {group:e,shot:d,mode,index,count}=context(group,shot);
  const manual=(key:string)=>typeof d.manualOverrides?.[key]==='string'?d.manualOverrides[key]:undefined;
  const channel=(prefix:string)=>fragments.filter(f=>f.id.startsWith(prefix+'.')||
    prefix==='krea2'&&f.manual&&!/^(anima|moss|h3)\./.test(f.id)).map(f=>{
      const override=manual(f.id);
      return override===undefined?f:{...f,manual:true,text:override};
    });
  const quick=e.precision==='quick';
  const positive=manual('positive')??manual('krea2')??narrative(channel('krea2'),quick);
  const anima=manual('anima')??joinPromptTags(channel('anima').map(f=>f.text));
  const h3=manual('h3')??channel('h3').map(f=>f.text).filter(Boolean).join(' ');
  const layout=channel('moss');
  const moss=manual('moss')??(join(...layout.map(f=>f.text))||'A single scene');
  const entities=visibleEntities(shot);
  const figure=(p:Presence)=>presenceCharacter(e.cast,p.entityId);
  const travel=count<2?0:index/(count-1);
  const movement=e.camera?.movement??(mode==='move'?'dolly-in':'hold');
  const progress=movement==='dolly-in'?travel:movement==='pull-out'?-travel:0;
  const boxes=captionOnly||entities.length===1&&!entities[0]!.bbox&&entities[0]!.depth===undefined?[]:entities.slice(0,8).map((p,i)=>
    layoutBox({...p,position:p.position??e.set?.props?.[p.entityId]?.position},
      figure(p)?'character':'object',layout.find(f=>f.id==='moss.entity.'+p.entityId)?.text??'object',
      i,Math.min(entities.length,8),progress)).sort((a,b)=>a.depth!-b.depth!);
  const baseNegative=manual('negative')??(entities.some(figure)?'':'1girl, 2girls, girl, woman, man, boy, human, person, figure, solo');
  const avoid=e.set?.avoidDrift;
  const negative=avoid?joinPromptTags([baseNegative,avoid]):baseNegative;
  const prompts:ArtPromptSet={positive,anima,negative,stylePolicy:e.stylePolicy,layout:{moss,boxes}};
  const direction:FrameDirection={...shotOptics(e.camera,d,index,count),canvas:e.canvas,anchors:[],
    action:d.action??'',focus:d.primary??entities[0]?.entityId??'',framing:d.framing??'',camera:e.camera?.axis,
    presence:[...entities,...d.presence?.filter(p=>!visible(p))??[]],manualOverrides:d.manualOverrides,
    pose:entities.some(p=>p.role==='primary'&&figure(p))?undefined:'object'};
  const warning=writingLengthWarning(positive,quick);
  return {shotId:shot.shotId,fragments,prompts,direction,h3,warnings:warning?[warning]:[]};
}

export function changedShotFields(group:ShotGroup,shot:StoryShot,previous?:ShotGroup){
  const old=previous?.shots.find(s=>s.shotId===shot.shotId);
  if(!previous||!old)return [''];
  const deferred=previous.deferredFields?.[shot.shotId]??[];
  return [...new Set([...deferred,...changedPromptFields(context(previous,old),context(group,shot))])];
}

export function compileArtShot(group:ShotGroup,shot:StoryShot,previous?:ShotGroup,captionOnly=false){
  const fragments=recompileFragments(shot.fragments??[],recipesFor(group,shot),changedShotFields(group,shot,previous));
  return assembleArtShot(group,shot,fragments,captionOnly);
}
