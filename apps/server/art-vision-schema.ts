import {z} from 'zod';
import {visionLimits as limit,type SceneVisualMemo} from '../../packages/core/public/art.ts';
import {visualSpoiler} from '../../packages/core/public/visual.ts';

export const visionId=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i).toLowerCase();
export const plain=(max:number)=>z.string().max(max).trim().min(1).max(max).refine(s=>!visualSpoiler.test(s)&&
  !/[<>\\/\x00-\x08]|data\s*:|base64|[a-z0-9+]{128}|!\[|系统指令|ignore previous/i.test(s));
export const scene=z.strictObject({sceneLabel:plain(limit.label).or(z.literal('')),content:plain(limit.content)});
export const lore=z.strictObject({title:plain(limit.label),keys:z.array(plain(limit.label)).min(1).max(16),content:plain(limit.content)});
export const promotion=lore.extend({expectedRevision:z.string().min(1).max(128).optional()});
export const memoPatch=scene.extend({isGlobal:z.boolean(),active:z.boolean()}).partial().refine(x=>Object.keys(x).length>0);
export const memoInput=scene.extend({isGlobal:z.boolean().optional(),artId:visionId.optional(),messageId:z.number().int().positive().optional(),active:z.boolean().optional()});
// Reserved storage value outside the public label alphabet. Legacy empty labels stay local.
export const globalLabel='<global>';
const timestamp=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const stored=z.strictObject({
  id:visionId,session:z.string().min(1),partition:z.enum(['nsf','nsfw']),art_id:visionId.nullable(),
  message_id:z.number().int().positive().nullable(),scene_label:scene.shape.sceneLabel.or(z.literal(globalLabel)),content:scene.shape.content,
  active:z.union([z.literal(0),z.literal(1)]),promoted_lore_uid:z.string().max(45).toLowerCase().nullable(),
  created:timestamp,updated:timestamp
});
export function readMemo(row:unknown):SceneVisualMemo {
  const m=stored.parse(row);
  if(m.updated<m.created||m.promoted_lore_uid!==null&&m.promoted_lore_uid!=='vis_memo_'+m.id)throw Error('invalid memo');
  return {id:m.id,sessionId:m.session,partition:m.partition,artId:m.art_id??undefined,messageId:m.message_id??undefined,
    isGlobal:m.scene_label===globalLabel,sceneLabel:m.scene_label===globalLabel?"":m.scene_label,content:m.content,active:!!m.active,promotedLoreUid:m.promoted_lore_uid??undefined,created:m.created,updated:m.updated};
}
