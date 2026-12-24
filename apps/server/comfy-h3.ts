import {randomUUID,randomInt} from 'node:crypto';
import {openAsBlob,readFileSync,createReadStream,readdirSync,writeFileSync} from 'node:fs';
import {join,extname} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {Take,Asset,VideoRef} from '../../packages/core/public/video.ts';
import {h3LoraPrompt} from './comfy-bridge.ts';
const requiredTypes: Record<string,string> = {
  "4": "UNETLoader",
  "5": "CLIPLoader",
  "6": "VAELoader",
  "7": "VAELoader",
  "8": "LoraLoaderModelOnly",
  "9": "LatentUpscaleModelLoader",
  "10": "ReservedVRAMSetter",
  "11": "MiniMaxH3SigmaShift",
  "13": "ModelAttentionBackend",
  "16": "BlockSparseAttention",
  "17": "Power Lora Loader (rgthree)",
  "18": "Power Lora Loader (rgthree)",
  "21": "AmiaomiaoH3_GenerationSettings",
  "22": "AmiaomiaoH3_TwoPassSigmas",
  "27": "AmiaomiaoH3_Prompt",
  "31": "AmiaomiaoH3_H3 Guide Timeline v2",
  "32": "AmiaomiaoH3_H3 Guide Timeline v2 B",
  "35": "AmiaomiaoH3_ReferenceToVideo",
  "36": "AmiaomiaoH3_MiniMaxH3MotionContextClipStreamV2",
  "38": "Seed (rgthree)",
  "5898": "VAEDecodeAudio",
  "5899": "VAEDecode",
  "5900": "AmiaomiaoH3_MiniMaxH3MotionContextTrimClipStreamV2",
  "40": "EmptyMiniMaxH3LatentAV",
  "41": "AmiaomiaoH3_SecondPassPrepare",
  "42": "AmiaomiaoH3_MiniMaxH3MotionContextClipStreamV2",
  "45": "VideoCombineV2",
  "46": "VideoCombineV2",
  "50": "AmiaomiaoH3_MiniMaxClipStageSaver",
  "5994": "AmiaomiaoH3_ReferenceHub",
  "6004": "AmiaomiaoH3_MiniMaxH3OverlapRestoreClipStreamV2",
  "5997": "KSamplerSelect",
  "5996": "SamplerCustomAdvanced",
  "5995": "RandomNoise",
  "6000": "BasicGuider",
  "6010": "AmiaomiaoH3_MiniMaxH3OverlapRestoreClipStreamV2",
  "6006": "BasicGuider",
  "6007": "RandomNoise",
  "6009": "KSamplerSelect",
  "6008": "SamplerCustomAdvanced",
  "5998": "VAEDecode",
  "5999": "VAEDecodeAudio",
  "6001": "AmiaomiaoH3_MiniMaxH3MotionContextTrimClipStreamV2",
  "6090": "AmiaomiaoH3_ReleaseTextEncoder",
  "6108": "AmiaomiaoH3_MiniMaxClipStagePickerMotionV2",
  "6155": "AmiaomiaoH3_MiniMaxH3MotionContextPreparedHoldV2",
  "6165": "MiniMaxH3HeadGroupQKV",
  "6167": "MiniMaxH3HeadGroupQKV",
  "6168": "BlockSparseAttention"
};
import {ensure,MediaError,MediaAssets} from './media-assets.ts';
import {ffmpeg} from './video-mux.ts';
import {observeComfy,type ProgressSink} from './comfy-monitor.ts';
import {freeComfy} from './gpu-lease.ts';

type Graph=Record<string,{class_type:string;inputs:Record<string,unknown>}>;
type Uploaded=VideoRef&{filename:string;name:string;mime:string;category?:string;video?:{project:string;segment_id:number;key:string}};
export function h3Template():Graph{
  const path=process.env.JG_H3_TEMPLATE;
  ensure(path,'请设置 JG_H3_TEMPLATE 指向自备的 API 工作流');
  const graph:Graph=JSON.parse(readFileSync(path,'utf8'));
  for(const [key,node] of Object.entries(requiredTypes))ensure(graph[key]?.class_type===node,'H3 模板与阿喵喵 v1.5 节点不兼容');
  ensure(/int8/i.test(String(graph[4]!.inputs.unet_name))&&/turbo_v4/i.test(String(graph[8]!.inputs.lora_name)),'需要 H3 INT8 和 Turbo v4');
  for(const n of Object.values(graph))for(const k of ['batch','batch_size','batch_count'])if(k in n.inputs)n.inputs[k]=1;
  return graph;
}
export function buildH3(t:Take,refs:Uploaded[],graph=h3Template()){
  const set=(id:number,inputs:object)=>Object.assign(graph[id]!.inputs,inputs);
  const first=refs.find(r=>r.role==='first'),last=refs.find(r=>r.role==='last');
  const strengths={close:[1],pair:[1,1],turn:[0.6],rebound:[0.8,0.55]}[t.preset];
  ensure(first||t.preset==='turn'&&refs.some(r=>!r.mime.startsWith('audio/')),'请添加首帧');
  ensure(strengths.length===1||last,'此预设需要尾帧');
  const count=Math.max(5,Math.round(t.duration*24/1000)),frames=count+(22-count%17)%17,prefix='jg_'+randomUUID();
  const guides=[first,last].flatMap((r,i)=>!r||!strengths[i]?[]:[{id:'cel_'+i,kind:'image',asset:{filename:r.filename,type:'input',subfolder:''},
    frame_index:i?frames-1:0,enabled:true,strength:strengths[i]}]);
  const group=(kind:string)=>refs.filter(r=>r.role==='reference'&&r.mime.startsWith(kind+'/')).map(r=>({
    id:r.id,name:r.name,skip:false,...(kind==='video'?{...r.video,source:'uploads',max_side:736,use_audio:false,purpose:'motion'}:
      {filename:r.filename,type:'input',subfolder:'',purpose:kind==='audio'?'voice':r.category==='scene'?'subject.scene':r.category==='outfit'?'subject.costume':'subject.character'})}));
  ensure(group('video').length<=3&&group('audio').length<=3,'本地 H3 最多使用 3 份视频和 3 份音频参考');
  set(5994,{references:JSON.stringify({version:1,images:group('image'),videos:group('video'),audios:group('audio')}),target_megapixels:0.28});
  set(21,{seconds:t.duration/1000,ratio:t.ratio==='9:16'?'16:9':t.ratio,orientation:t.ratio==='9:16'?'竖':'横',megapixels:0.28,upscale:1.25,follow_reference:false});
  set(22,{first_steps:5,second_steps:3,extra_steps:1});
  set(27,{text:t.prompt});
  set(31,{enable_guide:!!guides.length,guides:JSON.stringify({schema_version:1,fps:24,guides,resolved_frame_count:frames,keyframe_release:{enabled:false,threshold:0.182}})});
  set(32,{enable_guide:!!guides.length,shared_guides:['31',1]});
  set(35,{follow_reference:false,length:frames});
  set(38,{seed:t.seed??randomInt(2**31)});
  set(6108,{project_name:prefix,mode:'全新段落',draft_only:false,passes:'双采'});
  for(const id of [45,46])set(id,{frame_rate:24,filename_prefix:prefix+(id===46?'_refine':'_draft')});
  if(t.quality==='preview'){
    // The stage picker requires the saver even for a draft. Disconnect only pass two.
    set(6108,{draft_only:true});
    if(graph[50]){
      delete graph[50].inputs.latent_2;
      delete graph[50].inputs.video;
    }
    const needed=new Set<string>();
    function visit(id:string){
      if(needed.has(id))return;
      needed.add(id);
      for(const input of Object.values(graph[id]!.inputs)){
        if(Array.isArray(input)&&input.length===2&&graph[input[0]])visit(String(input[0]));
      }
    }
    visit('45');
    if(graph[50])visit('50');
    ensure(!needed.has('5996')&&!needed.has('46'),'当前模板无法独立初采');
    return {prompt:Object.fromEntries(Object.entries(graph).filter(([id])=>needed.has(id))),batch:1};
  }
  return {prompt:graph,batch:1};
}
export function upscale(filename:string,width:number,height:number){
  return {prompt:{
    1:{class_type:'LoadImage',inputs:{image:filename}},
    2:{class_type:'UpscaleModelLoader',inputs:{model_name:'4x-AnimeSharp.pth'}},
    3:{class_type:'ImageUpscaleWithModel',inputs:{image:['1',0],upscale_model:['2',0]}},
    4:{class_type:'ImageScale',inputs:{image:['3',0],width,height,upscale_method:'lanczos',crop:'disabled'}},
    5:{class_type:'PreviewImage',inputs:{images:['4',0]}}
  },batch:1};
}
export async function renderH3(port:number,t:Take,assets:MediaAssets,dir:string,bin:string,cancel:AbortSignal,artRoot?:string,report?:ProgressSink){
  const meter=report?observeComfy(port,report):undefined;
  const base='http://127.0.0.1:'+port,signal=AbortSignal.any([cancel,AbortSignal.timeout(3600000)]);
  const request=async(path:string,body?:FormData|object)=>{
    const r=await fetch(base+path,{signal,redirect:'error',...(body?{method:'POST',...(body instanceof FormData?{body,headers:{Origin:base}}:
      {headers:{'content-type':'application/json'},body:JSON.stringify(body)})}:{})});
    if(r.ok)return r;
    const raw=await r.text().catch(e=>{if(signal.aborted)throw e;return '';});
    let detail=raw;
    try{
      type Reason={details?:string;message?:string};
      const data:{error?:string|Reason;node_errors?:Record<string,{errors?:Reason[]}>}=JSON.parse(raw);
      const error=data?.error;
      const reasons=Object.values(data?.node_errors??{}).flatMap(node=>node.errors??[]);
      if(typeof error==='object'&&error)reasons.push(error);
      detail=[typeof error==='string'?error:'',...reasons.flatMap(e=>[e.details,e.message])]
        .find(value=>typeof value==='string'&&value.trim())??'';
    }catch{/* Plain text response. */}
    detail=detail.replace(/\s+/g,' ').trim().slice(0,220);
    throw new MediaError(detail?'ComfyUI 请求失败：'+detail:'ComfyUI 请求失败，请核对 H3 模板、节点与模型');
  };
  async function upload(file:string,mime:string){
    const data=new FormData();
    data.append('image',await openAsBlob(file,{type:mime}),'jg_'+randomUUID()+extname(file));
    const {name}=await (await request('/upload/image',data)).json() as {name:string};
    ensure(name&&!/[\\/]/.test(name));return name;
  }
  async function execute(payload:object,node:string){
    let id=randomUUID().toString(),complete=false;
    try{
      meter?.begin(id,payload);
      const reply=await (await request('/prompt',{...payload,prompt_id:id,client_id:meter?.client_id})).json() as {prompt_id:string};
      ensure(reply.prompt_id&&/^[\w-]+$/.test(reply.prompt_id));
      id=reply.prompt_id;meter?.accept(id);
      for(;;){
        const history=await (await request('/history/'+id)).json() as Record<string,{status:{status_str:string};outputs:Record<string,Record<string,{filename:string;type:string;subfolder:string}[]>>}>;
        const row=history[id];
        if(!row){await delay(node==='46'||node==='45'?1500:160,undefined,{signal});continue;}
        const out=row.outputs?.[node],file=(out?.gifs??out?.videos??out?.images)?.[0];
        ensure(row.status.status_str==='success'&&file&&/\.(png|mp4)$/i.test(file.filename),'H3 精修或放大失败，请检查 ComfyUI 执行记录');
        const {filename,type,subfolder}=file;
        const result=Buffer.from(await (await request('/view?'+new URLSearchParams({filename,type,subfolder}))).arrayBuffer());
        complete=true;return result;
      }
    }finally{if(!complete){
      const cleanup=(path:string,body:object)=>fetch(base+path,{method:'POST',signal:AbortSignal.timeout(5000),redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      await cleanup('/queue',{delete:[id]}).catch(()=>{});
      const q=await fetch(base+'/queue',{signal:AbortSignal.timeout(5000),redirect:'error'}).then(r=>r.json()).catch(()=>null) as {queue_running?:unknown[][]}|null;
      if(Array.isArray(q?.queue_running)&&q.queue_running.some(row=>row?.[1]===id))await cleanup('/interrupt',{prompt_id:id}).catch(()=>{});
      }
    }
  }
  try{
    meter?.stage('准备素材');
    const refined=t.upscaleSource?assets.path(assets.get(t.upscaleSource)):join(dir,'refine.mp4');
    if(!t.upscaleSource){
    const graph=h3Template();
    const models=Object.values(graph).filter(n=>n.class_type==='LoraLoaderModelOnly'||n.class_type==='LoraLoader').map(n=>n.inputs.lora_name);
    let prompt=t.prompt;
    if(artRoot){
      try{prompt=h3LoraPrompt(artRoot,prompt,models);}
      catch{throw new MediaError('请检查 art-library/config.json 的 loraDir 和 H3 Turbo v4 权重及触发词文件');}
    }
    const refs:Uploaded[]=[];
    for(const ref of t.refs){
      const a:Asset=assets.get(ref.id);
      const file=assets.path(a);
      if(a.category==='video'){
        const form=new FormData(),project='jiuguan_'+t.id;
        form.append('project',project);
        form.append('file',await openAsBlob(file,{type:a.mime}),a.name);
        const record=await (await request('/amiaomiao_h3/lvm/uploads/import',form)).json() as {segment_id:number;storage_name:string};
        ensure(Number.isSafeInteger(record.segment_id)&&record.storage_name,'H3 视频参考导入失败');
        refs.push({...ref,name:a.name,mime:a.mime,filename:a.name,video:{project,segment_id:record.segment_id,key:record.storage_name}});
      }else refs.push({...ref,category:a.category,name:a.name,mime:a.mime,filename:await upload(file,a.mime)});
    }
    meter?.stage(t.quality==='preview'?'初采预演':'H3 双采');
    writeFileSync(refined,await execute(buildH3({...t,prompt},refs,graph),t.quality==='preview'?'45':'46'));
    await freeComfy(port);
    if(t.quality==='standard'||t.quality==='preview')return createReadStream(refined);
    }
    meter?.stage('拆分视频帧');
    const pattern=join(dir,'frame%05d.png');
    await ffmpeg(bin,['-i',refined,'-vf','fps=24',pattern],signal);
    const [width,height]=t.ratio==='16:9'?[1280,720]:t.ratio==='9:16'?[720,1280]:[960,960];
    // Keep only one decoded 4x frame on GPU at a time.
    const frames=readdirSync(dir).filter(n=>/^frame\d+\.png$/.test(n)).sort();
    for(const [i,name] of frames.entries()){
      meter?.stage('逐帧超分',i+1,frames.length);
      signal.throwIfAborted();
      const file=join(dir,name);
      const scaled=await execute(upscale(await upload(file,'image/png'),width,height),'5');
      writeFileSync(file,scaled);
    }
    meter?.stage('合成编码');
    const out=join(dir,'final.mp4');
    await ffmpeg(bin,['-framerate','24','-i',pattern,'-i',refined,'-map','0:v','-map','1:a?','-vf','fps=30','-pix_fmt','yuv420p','-c:v','libx264','-c:a','aac',out],signal);
    return createReadStream(out);
  }catch(e){if(e instanceof MediaError)throw e;cancel.throwIfAborted();throw new MediaError('H3 连接中断或超时，请启动本地 GPU ComfyUI 并检查模板');}
  finally{meter?.close();}
}

export async function inspectH3(port:number){
  const response=await fetch('http://127.0.0.1:'+port+'/object_info',{signal:AbortSignal.timeout(8000),redirect:'error'});
  ensure(response.ok);
  type Inputs=Record<string,[unknown,{options?:unknown}?]>;
  const info=await response.json() as Record<string,{input?:{required?:Inputs;optional?:Inputs}}>;
  function choices(spec:Inputs[string]|undefined){
    if(!Array.isArray(spec))return;
    if(Array.isArray(spec[0]))return spec[0];
    if(spec[0]==='COMBO'&&Array.isArray(spec[1]?.options))return spec[1].options;
  }
  function check(graph:Graph){
    for(const node of Object.values(graph)){
      const schema=info[node.class_type];
      if(!schema)return '缺少节点 '+node.class_type;
      for(const [key,value] of Object.entries(node.inputs)){
        if(!/^(unet|clip|vae|lora|model)_name$/.test(key)||typeof value!=='string')continue;
        const options=choices(schema.input?.required?.[key]??schema.input?.optional?.[key]);
        if(!options)return '无法确认模型 '+value;
        if(!options.includes(value))return '缺少模型 '+value;
      }
    }
    return '节点及模型已就绪';
  }
  const anime=check(upscale('',1280,720).prompt);
  try{return {anime,h3:check(h3Template())};}catch{return {anime,h3:'工作流模板无效'};}
}
