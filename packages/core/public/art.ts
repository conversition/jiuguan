/** Local image generation. Never store provider credentials, raw workflows or source chat in these records. */
export {promptLimits,validateAnima} from './art-prompts.ts';
import type {Presence,StylePolicy} from './prompt-envelope.ts';
import type {BeatSpan} from './shot-groups.ts';
export type {GroupEnvelope,ShotDelta,Presence,StylePolicy,PromptFragment} from './prompt-envelope.ts';

export interface ArtCanvasDimensions {width:number; height:number}
export const ART_CANVAS_PRESETS=['recipe','auto','landscape-16-9','landscape-3-2','landscape-4-3','square',
  'portrait-3-4','portrait-2-3','portrait-9-16','paipi-landscape','paipi-portrait'] as const;
export type ArtCanvasPreset=typeof ART_CANVAS_PRESETS[number];
export const artDimensions:Record<Exclude<ArtCanvasPreset,'recipe'|'auto'>,[number,number]>={
  'landscape-16-9':[1280,720],'landscape-3-2':[1248,832],'landscape-4-3':[1152,864],square:[1024,1024],
  'portrait-3-4':[864,1152],'portrait-2-3':[832,1248],'portrait-9-16':[720,1280],
  'paipi-landscape':[1344,768],'paipi-portrait':[768,1344],
};
export function assertArtCanvas(value:unknown):asserts value is ArtCanvasDimensions {
  const {width,height}=(value??{}) as ArtCanvasDimensions;
  if (![width,height].every(n=>Number.isInteger(n)&&n>=256&&n<=2048&&n%16===0)||width*height>2097152)
    throw new Error('invalid-art-canvas');
}
export interface ArtCanvasSelection {aspectPreset?:ArtCanvasPreset; canvas?:ArtCanvasDimensions}
export interface VisualAnchorField {value:string; locked:boolean; source:string}
export interface VisualAnchor {
  name:string; aliases?:string[]; source:string; provisional:boolean;
  base:Record<string,VisualAnchorField>; variants:Record<string,VisualAnchorField>; characterTag?:string;
}
export type ArtPose='object'|'standing'|'seated'|'leaning'|'bust'|'closeup'|'interaction';
export type FrameVisibility='offscreen'|'obscured'|'silhouette'|'partial'|'clear';
export type ArtContextPolicy='strict'|'same-scene'|'explicit';
export const artWritingTargets={
  fine:{words:[220,350],paragraphs:[3,5]},
  quick:{words:[180,220],paragraphs:undefined},
} as const;
export type ArtPrecision=keyof typeof artWritingTargets;
export interface SurroundingContext {
  policy?:ArtContextPolicy;
  visibility?:{name:string;visibility:FrameVisibility;identityRevealed:boolean;position:string;maskedTerms?:string[]}[];
  location:string; lighting:string; present:string[]; visible:string[]; revealable:string[];
  props:string[]; before?:string; after?:string;
}
export interface SequenceContinuity {
  sequenceId:string; anchors:VisualAnchor[]; positions:Record<string,string>;
  landmarks:string[]; props:string[]; keyLight:string;
}
export interface ArtSequenceSlot {
  readonly sequenceId:string;
  /** Zero based, independent of board shot numbers and render order. */
  readonly slotIndex:number;
  readonly slotCount:number;
  readonly weight:number;
  readonly startMs:number;
  readonly endMs:number;
}
export interface ArtSequenceBinding extends ArtBinding {
  sequence:ArtSequenceSlot;
  preferred:boolean;
}
export function isArtSequenceSlot(value:unknown):value is ArtSequenceSlot {
  if(!value||typeof value!=='object')return false;
  const {sequenceId,slotIndex,slotCount,weight,startMs,endMs}=value as ArtSequenceSlot;
  return typeof sequenceId==='string'&&!!sequenceId.trim()&&sequenceId.length<=128&&
    Number.isInteger(slotCount)&&slotCount>=2&&slotCount<=6&&Number.isInteger(slotIndex)&&slotIndex>=0&&slotIndex<slotCount&&
    Number.isFinite(weight)&&weight>0&&Number.isSafeInteger(startMs)&&startMs>=0&&Number.isSafeInteger(endMs)&&endMs>startMs;
}

/** Round cumulative boundaries once, reserving at least one ms per remaining shot. */
export function splitSequenceSlots(sequenceId:string,startMs:number,endMs:number,weights:readonly number[]):ArtSequenceSlot[]{
  const slotCount=weights.length,total=weights.reduce((sum,w)=>sum+w,0);
  if(!isArtSequenceSlot({sequenceId,startMs,endMs,slotCount,slotIndex:0,weight:total})||
    endMs-startMs<slotCount||Array.from(weights).some(w=>!Number.isFinite(w)||w<=0))throw Error('invalid-art-sequence');
  let elapsed=0,cursor=startMs;
  return weights.map((weight,slotIndex)=>{
    elapsed+=weight;
    const left=slotCount-slotIndex-1;
    const boundary=startMs+Math.round((endMs-startMs)*(elapsed/total));
    const next=left?Math.min(endMs-left,Math.max(cursor+1,boundary)):endMs;
    const slot={sequenceId,slotIndex,slotCount,weight,startMs:cursor,endMs:next};
    cursor=next;
    return slot;
  });
}

export type ArtCompositionMode='auto'|'solo'|'pair'|'group';
export interface ArtRegexRule {
  id:string; label?:string; pattern:string; replacement:string; flags?:string; enabled:boolean;
}
export const visionLimits={label:80,content:1200,count:64,slot:256,tags:64,tag:128} as const;
export interface SceneVisualMemo {
  revision?:string;
  id:string; sessionId:string; partition:'nsf'|'nsfw'; artId?:string; messageId?:number;
  sceneLabel:string; content:string; active:boolean; created:number; updated:number; promotedLoreUid?:string; isGlobal?:boolean; lore?:ArtVisionFeedbackLoreCandidate;
}
export interface ArtVisionFeedbackCharacter {
  name:string; characterId?:string; entityVersion?:number; moduleId?:string; slots:Omit<CharacterVisualModule['slots'],'identity'>;
  kreaAppearance?:string; featureTags?:string[];
}
export interface ArtVisionFeedbackScene {sceneLabel:string;content:string}
export interface ArtVisionFeedbackLoreCandidate {title:string;keys:string[];content:string}
export interface ArtVisionFeedbackProposal {
  characters:ArtVisionFeedbackCharacter[];scene:ArtVisionFeedbackScene;lore?:ArtVisionFeedbackLoreCandidate;
}

export interface CharacterVisualModule {
  id:string; name:string; aliases:string[]; role:'main'|'supporting'|'npc';
  confirmed:boolean; enabled:boolean;
  slot:'auto'|'left'|'center'|'right'|'foreground'|'background';
  lockOutfit?:boolean;
  danbooruTag:string; featureTags:string[]; kreaAppearance:string;
  slots:{identity?:string;hair?:string;eyes?:string;build?:string;outfit?:string;accessories?:string};
  regexRules?:ArtRegexRule[];
}
export interface ArtSceneLock {
  lensMm?:number; focusDistanceM?:number|number[];
  locked:boolean; roomShell:string; anchorProps:string; lightRig:string; avoidDrift:string;
  cameraCurve?:'auto'|'dolly-in'|'rack-focus'|'pan'|'pull-out'|'hold';
  moodCurve?:'auto'|'cold-suspense'|'cold-to-warm'|'chiaroscuro';
  memoIds?:string[]; sharedSeed?:number;
  lastHandoff?:{recordId?:string;title?:string;summary:string;seed?:number};
}
export interface ArtOutlineShot {
  index:number; beatIndex?:number; title:string; cameraMove?:string; framing:string;
  focusTarget:string; lightNote?:string; characterNote?:string;
}
export interface ArtCharacterSessionState {
  sceneLock?:ArtSceneLock;
  modules:CharacterVisualModule[];
  compositionMode:ArtCompositionMode;
  regexRules:ArtRegexRule[];
}

export type ArtShotScale='auto'|'distant'|'medium'|'close';
export interface FrameDirection {
  presence?:Presence[]; manualOverrides?:Record<string,unknown>;
  focalLengthMm?:number; focusDistanceM?:number;
  sceneOutfit?:boolean;
  castIds?:string[];
  shotScale?:Exclude<ArtShotScale,'auto'>;
  composition?:string;
  geometryVersion?:number;
  pose?:ArtPose; camera?:string; foreground?:string; support?:string; lightPath?:string; values?:string; palette?:string;
  canvas?:ArtCanvasDimensions; anchors:VisualAnchor[]; action:string; framing:string; focus:string;
  context?:SurroundingContext; continuity?:SequenceContinuity;
}
export interface ArtPromptSet {
  stylePolicy?:StylePolicy;
  positive:string; negative:string; anima?:string; denoise?:number;
  negatives?:Partial<Record<ArtStage['stage'],string>>;
  layout?:{moss:string;boxes:NonNullable<ArtFrame['boxes']>};
}
export interface ArtVision {
  visionStatus?:'verified'|'conflict'|'unsupported'|'skipped';
  visionConflicts?:string[];
  originalAnima?:string;
  originalPositive?:string;
}
export interface ArtRevisionProposal extends ArtVision {
  reuseMoss?:boolean;
  probe?:{grid:number[];gradient:number;mean:number;median:number;dark:number;bright:number;nw:number;sat:number;lit:number;shadow:number;labels:string[]};
  recordId?:string; frameId?:string; direction:FrameDirection; prompts:ArtPromptSet;
  changes:string[]; warnings:string[]; reuseBase:boolean;
}
export interface MossOptions {
  mossRoute?:'A'|'B';
  mossSteps?:20|50;
  mossPreset?:'random'|'A2'|'B2';
  mossSeed?:number;
  kreaDenoise?:number;
  animaDenoise?:number;
  freeCreation?:boolean;
  creativeHints?:string;
}
export interface ArtStyle extends MossOptions {
  supportsCaption?:boolean;
  defaultKreaDenoise?:number;
  defaultAnimaDenoise?:number;
  defaultAnimaDenoiseB?:number;
}
export type MossDefaults=Pick<ArtStyle,'defaultKreaDenoise'|'defaultAnimaDenoise'|'defaultAnimaDenoiseB'>;
export function routeDenoise(route:'A'|'B',style?:MossDefaults){
  return route==='A'?style?.defaultAnimaDenoise??.22:style?.defaultAnimaDenoiseB??.18;
}
export function applyMossRoute(previous:MossOptions,next:MossOptions,style?:MossDefaults){
  const mossRoute=next.mossRoute??previous.mossRoute??'A';
  const switched=mossRoute!==(previous.mossRoute??'A');
  return {mossRoute,kreaDenoise:mossRoute==='A'?undefined:next.kreaDenoise??previous.kreaDenoise??style?.defaultKreaDenoise??.60,
    animaDenoise:next.animaDenoise??(switched?undefined:previous.animaDenoise)??routeDenoise(mossRoute,style)};
}
export function mossOptions(source:MossOptions):MossOptions {
  const {mossRoute,mossSteps,mossPreset,mossSeed,kreaDenoise,animaDenoise,freeCreation,creativeHints}=source;
  return Object.fromEntries(Object.entries({mossRoute,mossSteps,mossPreset,mossSeed,kreaDenoise,animaDenoise,freeCreation,creativeHints})
    .filter(([,value])=>value!==undefined));
}
export interface ArtStage extends MossOptions {
  canvas?:ArtCanvasDimensions;
  stage:'moss'|'krea2'|'anima'|'single';
  status:'prepared'|'queued'|'done';
  positive:string;
  negative:string;
  seed:number;
  artistChain?:string;
  denoise?:number;
  promptId?:string;
}
export type ArtOrigin = 'beats' | 'board' | 'best' | 'single';
/** Version zero is the implicit, original coverage of a completed script image. */
export interface ArtBinding {
  /** Explicit effective association. An absent key on a saved override means detached. */
  clipKey?:string;
  spans?:BeatSpan[];
  preferredSpans?:BeatSpan[];
  /** True for an official non-preferred candidate, false for a detached picture. */
  adopted?:boolean;
  sequence?:ArtSequenceSlot;
  recordId:string;
  revision:number;
  beatIds:string[];
  atMs:number;
  version:number;
  preferred?:boolean;
}
export interface ArtBindingUpdate extends Pick<ArtBinding,'recordId'|'revision'|'beatIds'|'preferred'> {
  sourceDigest:string;
  expectedVersion:number;
  adoptSequence?:boolean;
  reassign?:boolean;
  expectedAdoptionVersion?:number;
}
export interface RevisionPreview extends ArtRevisionProposal {
  direct?:boolean;
  serverTime?:number; expires?:number;
  continuityWarnings?:string[];
  proposalId:string;
  effectScope:{immediate:string[];deferred:string[]};
}
export interface ArtRecord extends MossOptions, ArtCanvasSelection, ArtVision {
  /** Provenance on a projected copy. Never used as a fallback association. */
  originalClipKey?:string;
  originalSequence?:ArtSequenceSlot;
  originalFrameRole?:'first'|'last';
  spans?:BeatSpan[];
  preferredSpans?:BeatSpan[];
  /** A video still or upload remains owned by the media library. */
  linkedAssetId?:string;
  /** Original sub-beat window of an explicitly rendered group draft. */
  sourceShot?:{shotId:string;spans:import('./shot-groups.ts').BeatSpan[]};
  mossBase?:MossOptions & {job:string;sha256:string;width:number;height:number;geometryVersion:number;layoutHash:string};
  sequence?:ArtSequenceSlot;
  candidate?:boolean;
  parentRecordId?:string;
  /** Message-scoped preference snapshot, independent of the individual binding. */
  adoptionVersion?:number;
  direction?:FrameDirection;
  id:string;
  messageId:number;
  round:number;
  kind:'body'|'script';
  origin?:ArtOrigin;
  sourceDigest?:string;
  shotIndex?:number;
  /** Only set on the effective read projection. The render receipt stays immutable. */
  bindingVersion?:number;
  preferred?:boolean;
  created:number;
  status:'queued'|'planning'|'rendering'|'succeeded'|'failed'|'cancelled';
  styleName:string;
  styleId?:string;
  base?:{job:string;sha256:string;seed:number;width:number;height:number};
  prompts?:ArtPromptSet;
  workflow:string;
  title:string;
  atMs?:number;
  /** Single-frame renders are audition candidates until explicitly attached. */
  clipKey?:string;
  frameRole?:'first'|'last';
  revision?:number;
  beatIds?:string[];
  error?:string;
  warnings?:string[];
  hasImage:boolean;
  stages:ArtStage[];
}
export interface ArtState extends MossOptions, ArtCanvasSelection {
  visionRefinement?:boolean;
  enabled:boolean;
  styleId:string;
  records:ArtRecord[];
  /** Scope-wide change counter, including edits outside the current page. */
  bindingVersion?:number;
  nextBefore?:number;
}
export type ArtSceneAtmosphere={environment:string;lighting:string;avoid:string} & Partial<Pick<ArtSceneLock,'roomShell'|'anchorProps'|'lightRig'|'avoidDrift'>>;
export type ArtPlanRequest = MossOptions & ArtCanvasSelection & {
  presence?:Presence[]; manualOverrides?:Record<string,unknown>;
  stylePolicy?:StylePolicy;
  lensMm?:number; focusDistanceM?:number|number[];
  cameraCurve?:ArtSceneLock['cameraCurve']; moodCurve?:ArtSceneLock['moodCurve'];
  memoIds?:string[]; outline?:ArtOutlineShot[]; sharedSeed?:number;
  atmosphere?:Partial<ArtSceneAtmosphere>;
  anchorRecordId?:string;
  castIds?:string[];
  shotScale?:ArtShotScale;
  contextPolicy?:ArtContextPolicy; explicitContext?:string; precision?:ArtPrecision;
  sourceDigest:string;
  revision:number;
  styleId:string;
  instruction?:string;
} & (
  | {mode:'beats'; beatIds:string[]; distribution?:'perGroup'|'perBeat'|'sequence'; sequenceCount?:number; offset?:number; directionId?:string}
  | {mode:'board'; offset?:number; single?:{clip:string; role:'first'|'last'}}
  | {mode:'best'}
);
export interface ArtFrame extends MossOptions {
  stylePolicy?:StylePolicy;
  assetHeader?:string; shotBody?:string; seed?:number; directorNote?:string;
  moduleTags?:string[];
  moduleLines?:string[];
  sequence?:ArtSequenceSlot;
  direction?:FrameDirection;
  warnings?:string[];
  id:string;
  origin:ArtOrigin;
  beatIds:string[];
  atMs:number;
  clipKey?:string;
  shotIndex?:number;
  frameRole?:'first'|'last';
  title:string;
  positive:string;
  negative:string;
  moss?:string;
  anima?:string;
  boxes?:{label:'character'|'object';caption:string;bbox:[number,number,number,number];
    role?:Exclude<Presence['role'],'offscreen'>;depth?:number}[];
}
export interface ArtPlan extends ArtCanvasSelection {
  planId:string;
  expires:number;
  serverTime?:number;
  frames:ArtFrame[];
  context?:{characters:string[];locked:string[];directions:number;shots:number};
}
export interface ArtServiceState {
  enabled:boolean;
  online:boolean;
  managed:boolean;
  busy:boolean;
  canStart:boolean;
  gpu:boolean;
  freeMiB?:number;
  totalMiB?:number;
  reason?:string;
  notice?:string;
}

export {matchStill} from './art-coverage.ts';
