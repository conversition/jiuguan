import { createHash } from 'node:crypto';
import { extractVisual, fixed, publicVisual, visualKeys, visualValue, type VisualKey } from '../../core/public/visual.ts';
import type { CharacterStore } from '../../memory/public/db.ts';
import { isPlausibleNpcIdentityName as isPlausibleCharacterName } from '../../memory/public/character-identity.ts';

type Block = { source:'lore'|'card'; recordId:string; title:string; text:string; owner?:string };
type Seed = Block & {name:string; values:Partial<Record<VisualKey,string>>};
export function visualSeeds(blocks:Block[], roster:ReturnType<CharacterStore['list']>) {
  const seeds:Seed[]=[];
  for(const block of blocks) {
    const text=publicVisual(block.text).slice(0,6000);
    const title=publicVisual(block.title);
    if(!text || !title || !(/外貌|外观|衣着|发色|头发|发型|瞳|眸|眼睛|身高|体型|服饰|常服|穿着|长发|短发|饰品|hair|eyes|outfit|body_build/i.test(text)||visualKeys.some(k=>text.includes(k)))) continue;
    const names=[...text.matchAll(/(?:^|[\n，；【])\s*(?:姓名|角色名|名字)[】\s]*[:：]\s*([\p{L}·]{1,20})/gu)].map(m=>m[1]!);
    const explicit=block.owner||names[0];
    if(block.owner && names[0] && names[0]!==block.owner)continue;
    if(new Set(names).size>1)continue;
    const hint=explicit || title;
    const matches=roster.filter(c=>[c.name,...c.aliases].some(a=>a && (explicit?a===hint:hint.includes(a))));
    if(matches.length>1)continue;
    const name=matches[0]?.name || explicit || (block.source==='card'?title:
      /^([\p{L}·]{1,16}?)(?:的)?[ ·\-_:：]*(?:外貌|外观|人物档案|角色档案|人设|个人资料)$/u.exec(title)?.[1]);
    if(!name || !isPlausibleCharacterName(name) || /^(主角|角色|人物|玩家|全员|其他|默认)$/.test(name))continue;
    if(roster.some(c=>c.name!==name && c.name.length>1 && text.includes(c.name)))continue;
    const values=extractVisual(text);
    if(values.current_outfit && !values.base_outfit && !/current_outfit|当前穿着/.test(text)){
      values.base_outfit=values.current_outfit;
      delete values.current_outfit;
    }
    seeds.push({...block,text,name,values});
  }
  return seeds;
}
export const seedDigest=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function applyVisualSeeds(store:CharacterStore, session:string, instanceId:string, epoch:number, seeds:Seed[]) {
  if(!seeds.length)return 0;
  const rows=store.visualRows(session);
  let changed=0;
  for(const {name,source,recordId,values} of seeds){
    let row=rows.find(r=>r.name===name);
    const changes=visualKeys.flatMap(field=>{
      const value=visualValue(values[field]);
      const old=row?.cells[field];
      if(!value || old && (!fixed(field)||old.locked||['user','card','lore'].includes(old.source)||old.value===value))return [];
      return [{field,value,scope:fixed(field)?'profile' as const:'fact' as const,status:'confirmed' as const,sourceRefs:[{source,recordId}]}];
    });
    if(!changes.length)continue;
    const characterId=row?.characterId??store.ensureCharacter(session,{name,reuseByName:true}).characterId;
    const result=store.admit(session,{characterId,changes},{
      operationId:'visual:'+seedDigest([session,epoch,characterId,changes,store.project(session,characterId).entityVersion]),
      instanceId,historyEpoch:epoch,round:0,sourceKind:'migration',
    });
    if(!result.ok)throw new Error('visual-seed-admission-failed');
    if(!row){row={characterId,name,kind:'npc',cells:{}};rows.push(row);}
    for(const c of changes)row.cells[c.field]={value:c.value,source,locked:false};
    changed+=changes.length;
  }
  return changed;
}

export function parseVisualResponse(raw:string, seeds:Seed[]) {
  const data:unknown=JSON.parse(raw);
  if(!Array.isArray(data)||data.length!==seeds.length)throw new Error('visual-response-invalid');
  return seeds.map((seed,i)=>{
    const item=data[i];
    if(!item||item.index!==i)throw new Error('visual-response-order');
    const values:Seed['values']={};
    for(const field of visualKeys){
      const value=visualValue(item[field]);
      if(value && value===item[field] && seed.text.includes(value))values[field]=value;
    }
    return {...seed,values};
  });
}
