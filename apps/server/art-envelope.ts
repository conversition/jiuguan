import {z} from 'zod';
import {stylePolicySchema} from './art-style-policy.ts';
export {stylePolicySchema};

const id=z.string().min(1);
const text=z.string().optional();
const axis=z.number().int().min(0).max(1000);
export const layerSchema={
  role:z.enum(['primary','secondary','background']).optional(),
  depth:z.number().int().min(0).max(255).optional(),
};
export const presenceSchema=z.object({
  ...layerSchema,entityId:id,role:z.enum(['primary','secondary','background','offscreen']),
  focus:z.enum(['sharp','soft','defocused']),detail:z.enum(['full','recognizable','silhouette','none']),
  position:text,action:text,gaze:text,
  bbox:z.tuple([axis,axis,axis,axis]).refine(([l,t,r,b])=>r-l>=4&&b-t>=4).optional(),
});
export const fragmentSchema=z.object({
  id,source:z.enum(['style','group','shot','manual']),dependsOn:z.array(z.string()),text:z.string(),manual:z.boolean(),
});

// A compact group snapshot may omit the session editor's settings.
const character=z.object({
  id, name:text, aliases:z.array(z.string()).default([]),role:z.enum(['main','supporting','npc']).default('main'),
  enabled:z.boolean().default(true),confirmed:z.boolean().default(true),
  slot:z.enum(['auto','left','center','right','foreground','background']).default('auto'),
  danbooruTag:z.string().default(''),featureTags:z.array(z.string()).default([]),
  kreaAppearance:z.string().default(''),slots:z.object({
    identity:text,hair:text,eyes:text,build:text,outfit:text,accessories:text,
  }).default({}),
}).passthrough().transform(c=>({...c,name:c.name??c.id}));
const distance=z.number().positive();
const prop=z.object({name:text,position:text,material:text}).passthrough();
export const envelopeSchema=z.object({
  styleId:text,styleTrigger:text,style_trigger:text,stylePolicy:stylePolicySchema.optional(),precision:z.enum(['fine','quick']).optional(),
  canvas:z.object({width:z.number().int().nonnegative(),height:z.number().int().nonnegative()}).passthrough().optional(),
  set:z.object({roomShell:text,windowDirection:text,doorDirection:text,anchorProps:text,lightRig:text,
    lampTemperatureK:distance.optional(),contrastStops:z.number().optional(),
    props:z.record(id,prop).optional()}).passthrough().optional(),
  cast:z.array(character).optional(),
  camera:z.object({axis:text,movement:text,lensMm:distance.optional(),
    focusDistanceM:z.union([distance,z.array(distance)]).optional()}).passthrough().optional(),
}).passthrough();
export const deltaSchema=z.object({
  envelope:envelopeSchema.optional(),
  videoPrompt:z.string().max(12000).optional(),
  primary:text,action:text,framing:text,presence:z.array(presenceSchema).optional(),
  focalLengthMm:distance.optional(),focusDistanceM:distance.optional(),exposureDelta:z.number().optional(),
  manualOverrides:z.record(id,z.unknown()).optional(),
}).passthrough();

const shotEdit=z.object({shotId:id,delta:deltaSchema.optional(),replaceDelta:z.boolean().optional(),fragments:z.array(fragmentSchema).optional()});
export const compileSchema=z.object({
  replaceEnvelope:z.boolean().optional(),replaceDelta:z.boolean().optional(),
  groupId:id,envelope:envelopeSchema.optional(),shots:z.array(shotEdit).optional(),
  shotId:id.optional(),delta:deltaSchema.optional(),fragments:z.array(fragmentSchema).optional(),
  mode:z.enum(['single','move','cuts']).optional(),
  // A retry can name only failed shots without limiting a shared field update.
  polish:z.object({shotIds:z.array(id).optional(),instruction:text}).optional(),
});
