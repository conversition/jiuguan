import {createHash} from 'node:crypto';
import {exactCharacterTag as characterTag} from './danbooru-catalog.ts';
export {characterTag};
import { castIndex,castMentions,nameKey } from '../../packages/core/public/screenplay.ts';
import { extractVisual,fixed,publicVisual,stripPrivateMarkup,publicVisualEntry,visualSpoiler as spoiler,visualKey,visualKeys,visualValue,type VisualRow,type VisualKey } from '../../packages/core/public/visual.ts';
import type { CharacterVisualModule,VisualAnchor } from '../../packages/core/public/art.ts';
import { isPlausibleNpcIdentityName } from '../../packages/memory/public/character-identity.ts';

type Person=Omit<VisualRow,'cells'>&{aliases:string[];visualTraits?:string};
type Settings={
  card?:{name:string;description:string;visualTraits:string};
  entries?:{key:string;comment:string;content:string;fields?:string|null}[];
  blocked?:(text:string)=>boolean;
};
const colors:Record<string,string>={
  黑:'black',白:'white',红:'red',橙:'orange',黄:'yellow',金:'gold',银:'silver',蓝:'blue',绿:'green',灰:'grey',
  青:'aqua',碧:'green',紫:'purple',粉:'pink',棕:'brown',褐:'brown',栗:'brown',茶:'brown',琥珀:'amber',
};
const clothes={
  连帽衫:'hoodie',卫衣:'sweatshirt',水手服:'serafuku',校服:'school_uniform',制服:'uniform',连衣裙:'dress',外套:'jacket',大衣:'coat',斗篷:'cape',
  长袍:'robe',衬衫:'shirt',风衣:'trench_coat',百褶裙:'pleated_skirt',短裙:'miniskirt',长裙:'long_skirt',牛仔裤:'jeans',短裤:'shorts',长靴:'boots',
  西装:'suit',毛衣:'sweater',T恤:'t-shirt',礼服:'dress',和服:'kimono',盔甲:'armor',裙:'skirt',袍:'robe',
};
const props={
  耳机:'headphones',眼镜:'glasses',发夹:'hairclip',发带:'hairband',发饰:'hair_ornament',耳环:'earrings',耳坠:'earrings',项链:'necklace',围巾:'scarf',
  蝴蝶结:'bow',手表:'wristwatch',帽子:'hat',项圈:'collar',手套:'gloves',背包:'backpack',胸针:'brooch',玉坠:'pendant',
};
const traits={
  双马尾:'twintails',侧马尾:'side_ponytail',马尾:'ponytail',麻花辫:'braid',丸子头:'hair_bun',齐刘海:'blunt_bangs',
  白皙:'pale_skin',苍白:'pale_skin',黝黑:'dark_skin',小麦色:'tan',高挑:'tall',纤细:'slim',娇小:'petite',苗条:'slim',健壮:'muscular',魁梧:'muscular',
  异色瞳:'heterochromia',锐利的眼神:'sharp_eyes',温柔的目光:'gentle_eyes',垂眼:'looking_down',
};
const tint='(?:深|浅|淡|亮|暗|冰|天|海|乌|雪|墨|酒|樱|宝石)?(?:'+Object.keys(colors).join('|')+')(?:色)?(?:的)?';
const details:Partial<Record<VisualKey,RegExp>>={
  identity_gender:/少女|少年|女孩|男孩|女性|男性|女人|男人|青年女子|青年男子/u,
  hair_style:new RegExp('(?:'+tint+')?(?:及腰长发|长直发|长卷发|齐肩短发|双马尾|马尾辫?|短卷发|长发|短发|卷发|直发|麻花辫|丸子头|齐刘海|侧马尾)|'+tint+'(?:头发|秀发|发)|(?:silver|black|red|white|blue|blonde) (?:long |short )?hair','iu'),
  eye_traits:new RegExp(tint+'(?:双眼|眼睛|眼眸|瞳孔|眸子?|瞳)|(?:blue|green|red|golden) eyes|锐利的眼神|温柔的目光|异色瞳|垂眼','iu'),
  body_build:/(?:皮肤|肌肤|肤色)?(?:白皙|苍白|黝黑|小麦色)|(?:身材|身形|体型)?(?:高挑|纤细|娇小|苗条|健壮|魁梧|修长|瘦削)/u,
  current_outfit:new RegExp('(?:身穿|穿着|披着|身着|穿上|穿了)?(?:一件|一袭|一套)?(?:'+tint+')?(?:宽松|修身|短款|长袖|无袖)?(?:'+Object.keys(clothes).join('|')+')','iu'),
  signature_props:new RegExp('(?:'+tint+')?(?:头戴式)?(?:'+Object.keys(props).join('|')+')','u'),
};
function features(text:string){
  const fields=extractVisual(text);
  for(const key of visualKeys){
    const re=details[key];
    if(!re||fields[key])continue;
    const hits=text.match(new RegExp(re.source,re.flags+'g'));
    if(hits)fields[key]=[...new Set(hits)].join('、');
  }
  return fields;
}

export function resolveAnchors(input:Settings & {
  scene:string;people:Person[];rows:VisualRow[];historical?:boolean;speakers?:string[];includeMain?:boolean;
}):VisualAnchor[]{
  const clean=(s:string)=>spoiler.test(s)||input.blocked?.(s)?'':publicVisual(s);
  const scene=publicVisual(input.scene);
  const owners=castIndex([],input.people);
  const registered=new Set<string>();
  for(const p of input.people){
    const key=nameKey(p.name);
    if(registered.has(key))owners.set(key,'');
    registered.add(key);
  }
  if(input.card&&(input.includeMain||scene.includes(input.card.name))&&!owners.has(nameKey(input.card.name)))
    owners.set(nameKey(input.card.name),input.card.name);
  const add=(raw:string)=>{
    const name=clean(raw.trim());
    if(name&&!visualKey(name)&&!owners.has(nameKey(name))&&isPlausibleNpcIdentityName(name))owners.set(nameKey(name),name);
  };
  // Reject a whole profile block when a spoiler may span multiple sentences.
  // Strip paired markup across profile boundaries, but retain standalone spoiler
  // headings until we can discard the entire affected profile, including later lines.
  const description=stripPrivateMarkup(input.card?.description);
  const cardHasSpoilers=spoiler.test(description)||input.blocked?.(description);
  const profiles=description
    .split(/(?=^(?:姓名|角色名|名字)[：:])/gmu)
    .filter(block=>!spoiler.test(block)&&!input.blocked?.(block));
  const cardAliases=new Map<string,string[]>();
  for(const block of profiles){
    const canonical=/^(?:姓名|角色名|名字)[：:]\s*([\p{L}·]{2,16})/u.exec(block)?.[1]??input.card?.name;
    if(!canonical)continue;
    const aliases=[...block.matchAll(/(?:别名|昵称|绰号|又名)[：:]\s*([\p{L}·、]{1,64})/gu)].flatMap(m=>m[1]!.split('、'));
    if(![canonical,...aliases].some(n=>scene.includes(n)))continue;
    add(canonical);
    const owner=owners.get(nameKey(canonical));
    if(!owner)continue;
    cardAliases.set(owner,aliases);
    for(const alias of aliases){
      const key=nameKey(alias);
      if(key)owners.set(key,owners.has(key)&&owners.get(key)!==owner?'':owner);
    }
  }
  for(const name of input.speakers??[])add(name);
  for(const m of scene.matchAll(/(?:^|[。！？，\n])\s*([\p{L}·]{2,12}?)(?=[：:]|说道|低声说|身穿|身着|穿着|披着|有着|的(?:头发|长发|发色|眼睛|瞳色))/gu))add(m[1]!);
  const settings=new Map<string,string[]>();
  for(const row of input.entries??[]){
    if(!publicVisualEntry(row,input.blocked))continue;
    const keys=String(row.key??'').split('|').map(k=>k.trim()).filter(Boolean);
    if(!keys.length)continue;
    const title=String(row.comment??'').trim();
    const published=/^(?:公开|public)(?:$|[\s：:·-]|外貌|外观|人设|人物档案|角色档案)/iu.test(title);
    if(keys.length===1&&scene.includes(keys[0]!)&&(title===keys[0]||published))add(keys[0]!);
    const explicit=published?undefined:/^([\p{L}·]{2,16}?)(?:的)?(?:外貌|外观|人设|角色档案|人物档案)$/u.exec(title)?.[1];
    if(explicit&&scene.includes(explicit))add(explicit);
    const labels=[...keys,...(explicit?[explicit]:[])];
    const matches=new Set(labels.map(k=>owners.get(nameKey(k))));
    if(matches.size!==1)continue;
    const owner=[...matches][0];
    if(!owner||!clean(owner)||(!explicit&&!published&&!labels.includes(title)))continue;
    const list=settings.get(owner)??[];
    list.push(row.content);
    settings.set(owner,list);
  }
  const mentioned=castMentions(owners);
  const names=mentioned(scene);
  if(input.includeMain&&input.card)names.add(input.card.name);
  if(input.includeMain)for(const person of input.people){
    if(person.kind!=='npc'||person.name===input.card?.name)names.add(person.name);
  }
  const ambiguous=[...owners].filter(([,name])=>!name).map(([key])=>key);
  const hiddenOwner=(text:string)=>ambiguous.some(alias=>nameKey(text).includes(alias));
  const card=input.card;
  const anchors:VisualAnchor[]=[];
  for(const name of names){
    if(!clean(name)||owners.get(nameKey(name))!==name||anchors.length>=10)continue;
    const person=input.people.find(p=>p.name===name);
    const row=person&&input.rows.find(r=>r.characterId===person.characterId);
    const aliases=[...new Set([...(person?.aliases??[]),...(cardAliases.get(name)??[])])].filter(a=>owners.get(nameKey(a))===name&&scene.includes(a)&&clean(a)).slice(0,5);
    const anchor:VisualAnchor={name,aliases,base:{},variants:{},source:person?'registry':'provisional',provisional:!person};
    function put(key:VisualKey,raw:string,source:string,locked=false){
      const stable=fixed(key)&&key!=='base_outfit'&&key!=='signature_props';
      if(!stable&&input.historical&&source!=='provisional')return;
      const bucket=stable?anchor.base:anchor.variants;
      const value=visualValue(clean(raw));
      if(!value||bucket[key])return;
      bucket[key]={value,source,locked};
    }
    for(const key of visualKeys){
      const field=row?.cells[key];
      // Cached lore may have been disabled or unbound since extraction. Re-index
      // it below, from the current public entries only.
      if(!field||(!field.locked&&(field.source==='lore'||field.source==='card'&&cardHasSpoilers)))continue;
      if(input.historical&&!field.locked&&['message','am'].includes(field.source))continue;
      put(key,field.value,field.source,field.locked);
    }
    function index(text:string,source:string,defaultOwner?:string){
      if(spoiler.test(text)||input.blocked?.(text))return;
      let owner=defaultOwner;
      for(const line of publicVisual(text).split(/[。\n！？，；]/u)){
        if(hiddenOwner(line)){owner=undefined;continue;}
        const hits=mentioned(line);
        const label=/^\s*([\p{L}·]{2,16})\s*[：:]/u.exec(line)?.[1];
        if(label&&!visualKey(label)&&!owners.has(nameKey(label))&&!/^(姓名|角色名|名字|别名|昵称|绰号|又名|Danbooru|二创|IP角色)$/iu.test(label)){
          owner=undefined;continue;
        }
        if(hits.size)owner=hits.size===1?[...hits][0]:undefined;
        else if(/^\s*(?:姓名|角色名|名字)\s*[:：]/u.test(line))owner=undefined;
        if(owner!==name||!clean(line))continue;
        const values=features(line.replace(/^.{1,16}?[：:](?=发色|发型|瞳色|穿着|服饰)/u,''));
        for(const k of visualKeys){
          const value=values[k];
          if(value)put(k==='current_outfit'&&source!=='provisional'?'base_outfit':k,value,source);
        }
        if(source!=='provisional'&&!anchor.characterTag){
          const tag=/(?:Danbooru|二创|IP角色)\s*[:：]\s*([^，,;\n]+)/iu.exec(line)?.[1];
          if(tag)anchor.characterTag=characterTag(tag);
        }
      }
    }
    if(person?.visualTraits)index(stripPrivateMarkup(person.visualTraits),'card',name);
    if(card){
      if(card.name===name)index(stripPrivateMarkup(card.visualTraits),'card',name);
      for(const block of profiles){
        const label=/^(?:姓名|角色名|名字)[：:]\s*([\p{L}·]{2,16})/u.exec(block)?.[1];
        if(label&&owners.get(nameKey(label))!==name)continue;
        index(block,'card',label?name:card.name);
      }
    }
    for(const entry of settings.get(name)??[]){
      if(!hiddenOwner(entry)&&[...mentioned(entry)].every(n=>n===name)&&
        ![...entry.matchAll(/(?:姓名|角色名|名字)[：:]\s*([\p{L}·]{2,16})/gu)].some(m=>owners.get(nameKey(m[1]!))!==name))
        index(entry,'worldbook',name);
    }
    for(const sentence of scene.split(/[。\n！？]/u))index(sentence,'provisional');
    if(!anchor.characterTag&&/\p{Script=Han}|_/u.test(name))anchor.characterTag=characterTag(name);
    if(!anchor.characterTag)delete anchor.characterTag;
    anchors.push(anchor);
  }
  return anchors;
}

// Applied to each selected shot, never to the whole batch.
export function faceDirection(scene:string,anchors:VisualAnchor[],locks?:string[]){
  if(!/正脸|正面特写|面部特写|脸部特写|frontal portrait|close[- ]up (?:of |on )?(?:the )?face/iu.test(scene)
    ||/背影|背面|远景|手部特写|物件特写|from behind|wide shot/iu.test(scene))return;
  const visible=castMentions(castIndex([],anchors))(scene);
  const subjects=visible.size?anchors.filter(a=>visible.has(a.name)):anchors;
  const missing=subjects.filter(a=>!a.characterTag&&!a.base.hair_style&&!a.base.eye_traits&&!a.base.body_build
    &&!locks?.some(lock=>lock.startsWith(a.name+' / ')));
  if(missing.length||(!subjects.length&&!locks?.length))
    return (missing.map(a=>a.name).join('、')||'人物')+'缺少正脸外貌依据，本镜改用背影悬念构图，不绘制正脸。';
}

export function describe(slots:CharacterVisualModule['slots']){
  const tags=new Set<string>();
  function color(text:string){
    return Object.entries(colors).find(([cn])=>text.includes(cn))?.[1];
  }
  for(const [text,key] of [[slots.hair,'hair'],[slots.eyes,'eyes']] as const){
    if(!text)continue;
    const hue=color(text);
    if(hue)tags.add((hue==='gold'?(key==='hair'?'blonde':'yellow'):hue)+'_'+key);
    for(const word of text.match(/\b(?:silver|black|red|white|blue|blonde|green|golden) (?:long |short )?(?:hair|eyes)\b/gi)??[])
      tags.add(word.toLowerCase().replaceAll(' ','_'));
  }
  if(/长(?:直|卷)?发/.test(slots.hair??''))tags.add('long_hair');
  if(/短(?:卷)?发/.test(slots.hair??''))tags.add('short_hair');
  if(slots.hair?.includes('直发'))tags.add('straight_hair');
  if(slots.hair?.includes('卷发'))tags.add('wavy_hair');
  const all=Object.values(slots).join(' ');
  for(const [cn,en] of Object.entries(traits))if(all.includes(cn)&&!(cn==='马尾'&&/[双侧]马尾/.test(all)))tags.add(en);
  for(const [text,words] of [[slots.outfit,clothes],[slots.accessories,props]] as const){
    if(!text)continue;
    for(const m of text.matchAll(new RegExp('(?:'+tint+')?('+Object.keys(words).join('|')+')','gu'))){
      const tag=(words as Record<string,string>)[m[1]!]!;
      const hue=color(m[0]);
      tags.add(tag);
      if(hue)tags.add(hue+'_'+tag);
    }
  }
  const gender=slots.identity?.includes('女')?'female':/男|少年/.test(slots.identity??'')?'male':'';
  return {featureTags:[...tags],kreaAppearance:[gender,...tags].filter(Boolean).join(', ').replaceAll('_',' ')};
}

// Reuse the visibility and owner checks from the actual planning path.
export function suggestModules(input:Parameters<typeof resolveAnchors>[0]):CharacterVisualModule[]{
  return resolveAnchors({...input,includeMain:true}).map(a=>{
    const get=(k:VisualKey)=>a.base[k]?.value??a.variants[k]?.value;
    const slots={identity:get('identity_gender'),hair:get('hair_style'),eyes:get('eye_traits'),build:get('body_build'),
      outfit:get('current_outfit')??get('base_outfit'),accessories:get('signature_props')};
    return {
      id:'auto-'+createHash('sha256').update(a.name).digest('hex').slice(0,20),
      name:a.name,aliases:a.aliases??[],role:a.name===input.card?.name?'main':a.provisional?'npc':'supporting',
      confirmed:false,enabled:true,slot:'auto',slots,...describe(slots),
      danbooruTag:(a.characterTag??'').replace(/\\([()])/g,'$1').replaceAll(' ','_'),
    };
  });
}
