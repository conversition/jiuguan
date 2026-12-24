import {effectiveEnvelope,presenceCharacter,type GroupEnvelope,type Presence,type ShotDelta} from '../../../packages/core/public/prompt-envelope.ts';
import type {ShotGroup,StoryShot} from '../../../packages/core/public/shot-groups.ts';

export type ApplyScope='shot'|'following'|'group'|'promote'|'inherit';
export type ShotEdit={envelope:GroupEnvelope;delta:ShotDelta};
export type ShotDraft={base:ShotEdit;edit:ShotEdit};

const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const same=(a:unknown,b:unknown)=>a===b||JSON.stringify(a)===JSON.stringify(b);

// Reapply only the fields changed in this editor. Another shot may have updated
// the shared set while this draft was parked. Lists are atomic per /compile.
function replay<T extends Record<string,unknown>>(target:T,before:T,after:T,clear=false):T {
  const next:Record<string,unknown>={...target};
  for(const key of new Set([...Object.keys(before),...Object.keys(after)])){
    const a=before[key],b=after[key],prior=target[key];
    if(same(a,b))continue;
    if(object(b)){
      const children=replay(object(prior)?prior:{},object(a)?a:{},b,clear);
      if(Object.keys(children).length)next[key]=children;
      else delete next[key];
    }else if(clear||b===undefined)delete next[key];
    else next[key]=b;
  }
  return next as T;
}

export const roles={
  primary:{focus:'sharp',detail:'full'},
  secondary:{focus:'soft',detail:'recognizable'},
  background:{focus:'defocused',detail:'silhouette'},
  offscreen:{focus:'defocused',detail:'none'},
} as const;

export function assignRole(rows:Presence[],entityId:string,role:Presence['role']):Presence[]{
  return rows.map(row=>{
    const next=row.entityId===entityId?role:role==='primary'&&row.role==='primary'?'secondary':undefined;
    return next?{...row,role:next,...roles[next]}:row;
  });
}

export function entities(envelope:GroupEnvelope,delta:ShotDelta,priorIds?:Set<string>):Presence[]{
  const rows=[...delta.presence??[]];
  const ids=new Set(rows.map(r=>r.entityId));
  function add(entityId:string,role:Presence['role']){
    if(ids.has(entityId))return;
    rows.push({entityId,role,...roles[role]});
    ids.add(entityId);
  }
  const represented=new Set(rows.map(r=>presenceCharacter(envelope.cast,r.entityId)).filter(Boolean));
  if(delta.primary&&!rows.some(r=>r.role==='primary')){
    const actor=presenceCharacter(envelope.cast,delta.primary);
    if(!actor||!represented.has(actor))add(delta.primary,'primary');
    if(actor)represented.add(actor);
  }
  // Only brand-new shared objects get default roles during a group edit.
  // Opening a shot or toggling the cast must not bring omitted props on screen.
  for(const id of Object.keys(envelope.set?.props??{}))
    add(id,priorIds&&!priorIds.has(id)?rows.length?'secondary':'primary':'offscreen');
  for(const actor of envelope.cast??[]){
    if(!represented.has(actor))add(actor.id,priorIds&&!priorIds.has(actor.id)&&!rows.length?'primary':'offscreen');
  }
  return rows;
}

function keys(envelope:GroupEnvelope){
  return [...Object.keys(envelope.set?.props??{}),...envelope.cast?.flatMap(c=>
    [c.id,c.name,...c.aliases??[],c.danbooruTag].filter(Boolean))??[]];
}

export function removeDeparted(before:GroupEnvelope,after:GroupEnvelope,delta:ShotDelta){
  const active=new Set(keys(after));
  const removed=new Set(keys(before).filter(k=>!active.has(k)));
  if(!removed.size)return delta;
  const next={...delta,presence:delta.presence?.filter(r=>!removed.has(r.entityId))};
  if(next.primary&&removed.has(next.primary))delete next.primary;
  return next;
}

export function shotEdit(group:ShotGroup,shot:StoryShot,draft?:ShotDraft):ShotEdit {
  const {envelope:_,...delta}=shot.delta;
  const base={envelope:effectiveEnvelope(group.envelope,shot.delta),delta};
  return draft?replay(base,draft.base,draft.edit):base;
}

/** Upper controls change only the affected envelope fields. Lower controls
 * always stay on the selected shot, including appearance and text overrides. */
export function shotCompileBody(group:ShotGroup,shot:StoryShot,edit:ShotEdit,scope:ApplyScope){
  const shared=scope==='group'||scope==='promote';
  const current=shotEdit(group,shot).envelope;
  const before=scope==='promote'||(scope==='following'&&same(current,edit.envelope))?group.envelope:current;
  const after=edit.envelope;
  const envelope=shared?replay(group.envelope,before,after):group.envelope;
  const shots=group.shots.flatMap(item=>{
    const active=item.shotId===shot.shotId;
    if(!active&&!shared&&(scope!=='following'||item.order<shot.order))return [];
    const local=scope==='inherit'||(active&&scope==='promote')?{}:replay(item.delta.envelope??{},before,after,shared);
    const effective=effectiveEnvelope(envelope,{envelope:local});
    const prior=shotEdit(group,item).envelope;
    const delta:ShotDelta={...removeDeparted(prior,effective,active?edit.delta:item.delta)};
    if(Object.keys(local).length)delta.envelope=local;
    else delete delta.envelope;
    // New set objects need a presence to be included by the compiler. Keep
    // deliberate omissions and roles on shots that already use this set.
    const priorIds=new Set(keys(prior)),ids=new Set(keys(after));
    const removed=new Set(keys(before).filter(id=>!ids.has(id)));
    const rows=entities(effective,delta,priorIds);
    const presence=rows.filter(r=>!priorIds.has(r.entityId)||delta.presence?.some(p=>p.entityId===r.entityId)||
      delta.primary===r.entityId||removed.has(r.entityId)).map(row=>{
      // A local removal of an inherited object hides it only for this shot.
      if(!shared&&removed.has(row.entityId))return {...row,role:'offscreen' as const,...roles.offscreen};
      return row;
    });
    if(presence.length&&!same(presence,delta.presence)){
      delta.presence=presence;
      delta.primary=presence.find(row=>row.role==='primary')?.entityId;
    }
    return same(delta,item.delta)?[]:[{shotId:item.shotId,replaceDelta:true,delta}];
  });
  return {groupId:group.groupId,...shared?{envelope,replaceEnvelope:true}:{},shots};
}
