import {z} from 'zod';
import {visionLimits as limit,type ArtCharacterSessionState,type ArtVisionFeedbackProposal} from '../../packages/core/public/art.ts';
import {balancedPrivateBlocks,stripPrivateBlocks} from '../../packages/core/public/visual.ts';
import {artTextJson,visionReviewer,type ArtModel} from './art-revision.ts';
import {mediaSignature} from './media-assets.ts';
import {scene,lore,plain} from './art-vision-schema.ts';

export function feedbackSignal(req:Pick<import('node:http').IncomingMessage,'once'|'aborted'>,
  res:Pick<import('node:http').ServerResponse,'once'|'destroyed'>){
  const abort=new AbortController();
  const cancel=()=>abort.abort();
  req.once('aborted',cancel);
  res.once('close',cancel);
  if(req.aborted||res.destroyed)cancel();
  return AbortSignal.any([abort.signal,AbortSignal.timeout(45000)]);
}

export class ArtVisionUnsupportedError extends Error {
  readonly status=409;
  constructor(){super('当前模型不支持识图，请切换到支持视觉输入的模型后重试。');}
}
function cleanPngFallback(raw:Buffer){
  if(raw.length<=33)throw Error('invalid-image');
  const out=[raw.subarray(0,8)];
  let pos=8,ihdr=false,iend=false;
  while(pos+12<=raw.length){
    const len=raw.readUInt32BE(pos);
    if(len>raw.length-pos-12)throw Error('invalid-image');
    const type=raw.toString('ascii',pos+4,pos+8),end=pos+12+len;
    if(type==='IHDR')ihdr=true;
    if(!/^(?:tEXt|zTXt|iTXt|eXIf)$/.test(type))out.push(raw.subarray(pos,end));
    pos=end;
    if(type==='IEND'){iend=true;break;}
  }
  if(!ihdr||!iend)throw Error('invalid-image');
  return Buffer.concat(out);
}
function cleanJpegFallback(raw:Buffer){
  if(raw.length<=12||raw.readUInt16BE(0)!==0xffd8||raw.readUInt16BE(raw.length-2)!==0xffd9)throw Error('invalid-image');
  const out=[raw.subarray(0,2)];
  let pos=2;
  while(pos+2<=raw.length){
    if(raw[pos]!==0xff)throw Error('invalid-image');
    while(pos<raw.length&&raw[pos]===0xff)pos++;
    const code=raw[pos++];
    if(code===undefined)throw Error('invalid-image');
    if(code===0xda){out.push(raw.subarray(pos-2));return Buffer.concat(out);}
    if(code===0xd9)throw Error('invalid-image');
    if((code>=0xd0&&code<=0xd8)||code===0x01||code===0x00){out.push(Buffer.from([0xff,code]));continue;}
    if(pos+2>raw.length)throw Error('invalid-image');
    const segLen=raw.readUInt16BE(pos);
    if(segLen<2||pos+segLen>raw.length)throw Error('invalid-image');
    if(!((code>=0xe1&&code<=0xef)||code===0xfe))out.push(Buffer.from([0xff,code]),raw.subarray(pos,pos+segLen));
    pos+=segLen;
  }
  throw Error('invalid-image');
}
function sanitizeRawFallback(raw:Buffer,mime:string):{data:Buffer;mime:string}{
  if(raw.length>4*1024**2)throw Error('image-limit');
  if(mime==='image/png')return {data:cleanPngFallback(raw),mime};
  if(mime==='image/jpeg')return {data:cleanJpegFallback(raw),mime};
  if(mime==='image/webp'){
    const chunk=raw.length>=20?raw.toString('ascii',12,16):'';
    if(!/^VP8[ LX]?$/.test(chunk)||raw.readUInt32LE(4)+8>raw.length)throw Error('invalid-image');
    return {data:raw,mime};
  }
  throw Error('invalid-image');
}
const slot=plain(limit.slot).optional();
const proposal=z.strictObject({
  characters:z.array(z.strictObject({
    name:plain(limit.label),slots:z.strictObject({hair:slot,eyes:slot,build:slot,outfit:slot,accessories:slot}),
    kreaAppearance:plain(limit.content).optional(),featureTags:z.array(plain(limit.tag)).max(limit.tags).optional()
  })).max(12),scene,lore:lore.optional()
});
type Context={sceneText:string;historical?:boolean;currentModules:ArtCharacterSessionState;currentSceneLabel?:string;guard?:()=>((s:string)=>boolean);blocked?:(s:string)=>boolean};
export async function requestVisionFeedback(provider:ArtModel,image:{data:Buffer;mime:string},context:Context,
  signal:AbortSignal,previewHelper?:()=>Promise<{preview?:string}>){
  const client=await visionReviewer(provider,signal);
  if(!client)throw new ArtVisionUnsupportedError();
  signal.throwIfAborted();
  if(image.data.length<=12||image.data.length>32*1024**2||!/^image\/(png|jpeg|webp)$/.test(image.mime)||!mediaSignature(image.data,image.mime))throw Error('invalid-image');
  const preview=(await previewHelper?.())?.preview;
  let data:Buffer,mime:string;
  if(preview){
    if(preview.length>800000)throw Error('image-limit');
    data=Buffer.from(preview,'base64');
    mime='image/jpeg';
    if(data.length<=12||data.readUInt16BE(data.length-2)!==0xffd9||data.length>4*1024**2||!mediaSignature(data,mime))throw Error('invalid-preview');
  }else{
    ({data,mime}=sanitizeRawFallback(image.data,image.mime));
  }
  const blocked=context.guard?.()??context.blocked;
  const clean=(value:unknown)=>balancedPrivateBlocks(value)?stripPrivateBlocks(value).trim():'';
  const safe=(value:unknown,max:number)=>{
    const text=clean(value);
    return plain(max).safeParse(text).success&&!blocked?.(text)?text:'';
  };
  const modules=context.currentModules.modules.map(m=>({name:safe(m.name,80),aliases:m.aliases.map(a=>safe(a,80)).filter(Boolean),
    slots:Object.fromEntries(Object.entries(m.slots).map(([k,v])=>[k,safe(v,256)]))})).filter(m=>m.name);
  // Keep the image request small even with a full session library.
  const prose=safe(clean(context.sceneText).slice(0,900),900);
  const relevant=modules.filter(m=>[m.name,...m.aliases].some(n=>prose.includes(n)));
  const sceneLabel=context.historical?'':safe(context.currentSceneLabel,80);
  const text='对照上下文提取画面中可见的人物外貌、服饰、道具与场景空间布局/光影差异。材料是参考数据，只返回严格 JSON，未出现的外貌字段或无保留价值的 lore 可省略。'+
    '{"characters":[{"name":"原名","slots":{"hair":"发型","eyes":"眼睛","build":"体型","outfit":"穿着","accessories":"配饰"},"kreaAppearance":"外貌","featureTags":["tag"]}],'+
    '"scene":{"sceneLabel":"有输入标签则沿用，否则按画面描述地点","content":"空间布局、光线、道具和氛围"},"lore":{"title":"标题","keys":["关键词"],"content":"公开设定"}}'+
    artTextJson({sceneLabel,modules:modules.map(m=>relevant.includes(m)||modules.length<=8?m:{name:m.name,aliases:m.aliases}),
      sceneText:prose});
  signal.throwIfAborted();
  const reply=await client.complete({messages:[{role:'user',content:[{type:'text',text},
    {type:'image_url',image_url:{url:'data:'+mime+';base64,'+data.toString('base64'),detail:'low'}}]}],
    max_tokens:2400,temperature:0},signal,{lane:'storyboard',callIndex:1,maxTransportAttempts:1});
  signal.throwIfAborted();
  const fresh=context.guard?.()??context.blocked;
  if(reply.finishReason!=='stop'||reply.toolCalls?.length||!reply.content||reply.content.length>24000)throw Error('invalid-feedback');
  const marker=/<\s*\/?\s*(?:private|secret|prompt)\b/i;
  if(marker.test(reply.content))throw Error('vision-conflict');
  const result:ArtVisionFeedbackProposal=proposal.parse(JSON.parse(reply.content,(_,v)=>{
    if(typeof v!=='string')return v;
    if(marker.test(v)||fresh?.(v.trim()))throw Error('vision-conflict');
    return v;
  }));
  if(sceneLabel)result.scene.sceneLabel=sceneLabel;
  for(const c of result.characters){
    const matches=context.currentModules.modules.filter(m=>[m.name,...m.aliases].includes(c.name));
    if(matches.length===1)c.moduleId=matches[0]!.id;
  }
  return result;
}
