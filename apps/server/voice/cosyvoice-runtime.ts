import {execFile,spawn,type ChildProcess} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,realpathSync} from 'node:fs';
import {createServer} from 'node:net';
import {resolve,dirname,delimiter,isAbsolute,parse,join,relative} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {deliveryInstruction,normalizeAudio} from './openai-tts.ts';
import {readVoiceWavChunks} from './wav-chunks.ts';
import type {TtsConfig} from './tts-config.ts';

const host='127.0.0.1';
const unavailable=()=>Error('voice-cosyvoice-unavailable');
const execute=promisify(execFile);

// Preserve joiners inside emoji, but reject invisible formatting elsewhere.
export function stripUnsafeVoiceCharacters(value:string){
  return value.replace(/(\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*\u200D(?=\p{Extended_Pictographic}))|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,'$1');
}

export function checkedLocalPath(path:string,file=false){
  if(typeof path!=='string'||path.length>2048||!isAbsolute(path)||stripUnsafeVoiceCharacters(path)!==path||/^[\\/]{2}/.test(path)||
    (process.platform==='win32'&&!/^[a-z]:[\\/]/i.test(path)))throw unavailable();
  let current=parse(path).root;
  const parts=path.slice(current.length).split(/[\\/]/).filter(Boolean);
  if(!parts.length)throw unavailable();
  for(const [i,part] of parts.entries()){
    if(/[. ]$|[:<>?"*|]/.test(part)||/^(con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i.test(part))throw unavailable();
    current=join(current,part);
    const stat=lstatSync(current);
    if(stat.isSymbolicLink()||!(file&&i===parts.length-1?stat.isFile():stat.isDirectory()))throw unavailable();
  }
  if(relative(current,realpathSync.native(current))!=='')throw unavailable();
  return current;
}

const asmrRoot=resolve(import.meta.dirname,'../../../runtime/voice/asmr');
function promptPath(root:string,path:string){
  if(typeof path!=='string'||!/^asmr-[a-z0-9_-]+[\\/][a-z0-9_-]+\.wav$/i.test(relative(root,path)))throw unavailable();
  const file=checkedLocalPath(path,true),stat=lstatSync(file);
  if(stat.nlink!==1||stat.size<44||stat.size>600000)throw unavailable();
  const {format,data}=readVoiceWavChunks(readFileSync(file));
  if(format.readUInt16LE(0)!==1||format.readUInt16LE(2)!==1||format.readUInt32LE(4)!==24000||
    format.readUInt32LE(8)!==48000||format.readUInt16LE(12)!==2||format.readUInt16LE(14)!==16||
    data.length%2||data.length<3*48000||data.length>12*48000)throw unavailable();
  return file;
}

function plainText(value:unknown){
  if(typeof value!=='string'||!value.trim()||value.length>2048||/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.normalize('NFKC')))throw unavailable();
  return value.trim();
}

function installation(){
  const project=resolve(import.meta.dirname,'../../..');
  const local=resolve(project,'tools/voice/config.local.json');
  const path=existsSync(local)?JSON.parse(readFileSync(local,'utf8')).sources?.cosyVoiceRoot:undefined;
  if(path!==undefined&&(typeof path!=='string'||!path.trim()))throw unavailable();
  return resolve(project,path??'runtime/cosyvoice');
}

function checked(root:string,relative:string){
  return checkedLocalPath(resolve(root,relative),true);
}

function names(items:unknown):string[]{
  if(!Array.isArray(items))return [];
  return [...new Set(items.map(row=>typeof row==='string'?row:row?.name??row?.id)
    .filter((name):name is string=>typeof name==='string'&&!!name.trim()&&name.length<=256&&!/[\x00-\x1f]/.test(name)))];
}

// A real bind checks both occupied ports and Windows TCP exclusions (EACCES).
async function available(port:number){
  return new Promise<boolean>((done,reject)=>{
    const probe=createServer();
    probe.once('error',(e:NodeJS.ErrnoException)=>{
      if(e.code==='EACCES'||e.code==='EADDRINUSE')done(false);
      else reject(e);
    });
    probe.listen({host,port,exclusive:true},()=>probe.close(()=>done(true)));
  });
}

// Run the installed API in-process with its own pre-bound socket. The job
// handle is never inherited. Even a parent crash closes the whole GPU tree.
const bootstrap=String.raw`
import os, sys, socket, threading
from pathlib import Path
root, port, parent = Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
if os.name == "nt":
    import win32api, win32event, win32job
    job = win32job.CreateJobObject(None, "Jiuguan-" + os.urandom(16).hex())
    kind = win32job.JobObjectExtendedLimitInformation
    limits = win32job.QueryInformationJobObject(job, kind)
    limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, kind, limits)
    win32job.AssignProcessToJobObject(job, win32api.GetCurrentProcess())
    owner = win32api.OpenProcess(0x100000, False, parent)
    def watch():
        win32event.WaitForSingleObject(owner, win32event.INFINITE)
        os._exit(1)
    threading.Thread(target=watch, daemon=True).start()

listener = socket.socket()
if os.name == "nt":
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
listener.bind(("127.0.0.1", port))
token = os.environ.pop("JG_COSY_TOKEN").encode()
proof = os.environ.pop("JG_COSY_PROOF").encode()

# Keep relative caches in the managed cwd. Reject Python writes into the
# installation even if a dependency tries to persist beside its source.
def protect(event, args):
    if event == "open":
        if not args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND):
            return
    elif event not in ("os.mkdir", "os.remove", "os.rename", "os.rmdir", "os.chmod", "os.utime", "os.link", "os.symlink"):
        return
    for path in args[:2 if event in ("os.rename", "os.link", "os.symlink") else 1]:
        if isinstance(path, (str, bytes)) and Path(os.fsdecode(path)).resolve().is_relative_to(root):
            raise PermissionError("read-only CosyVoice installation")
sys.addaudithook(protect)
sys.path.insert(0, str(root))
import torch
if not torch.cuda.is_available():
    raise RuntimeError("CUDA unavailable")
from core import api, config_manager
settings = config_manager.ConfigManager(str(root / "app_config.json"))
for key in ("cosyvoice_model_path", "wetext_model_path"):
    settings.config[key] = str(root / (settings.get(key) or "pretrained_models"))
config_manager.ConfigManager = lambda: settings
profiles = api.CharacterConfig(str(root / "config/config.json"))
for profile in profiles.characters.values():
    if profile.get("prompt_audio"):
        profile["prompt_audio"] = str(root / profile["prompt_audio"])
model = api.load_cosyvoice_model()
if model.model.device.type != "cuda":
    raise RuntimeError("CUDA model required")
api.set_globals(model, profiles)

async def managed(scope, receive, send):
    if scope["type"] == "lifespan":
        return await api.app(scope, receive, send)
    if dict(scope["headers"]).get(b"x-jg-cosy") != token or scope["path"] not in ("/health", "/cosyvoice/speech", "/v1/audio/speech", "/v1/audio/voices"):
        await send({"type":"http.response.start", "status":403, "headers":[]})
        return await send({"type":"http.response.body", "body":b""})
    async def verified(message):
        if message["type"] == "http.response.start":
            message["headers"].append((b"x-jg-proof", proof))
        await send(message)
    await api.app(scope, receive, verified)
api.uvicorn.Server(api.uvicorn.Config(managed, ws="none", access_log=False, log_level="error")).run(sockets=[listener])
`;

type Hooks={
  root?:string;
  promptRoot?:string;
  spawn?:typeof spawn;
  fetch?:typeof fetch;
  available?:typeof available;
};
export function createCosyVoiceRuntime(hooks:Hooks={}){
  const request=hooks.fetch??fetch;
  let child:ChildProcess|undefined,origin='',ready=false,loading=false,busy=false;
  let token='',proof='';
  async function managed(path:string,init:RequestInit){
    const owner=child;
    if(!owner)throw unavailable();
    const response=await request(origin+path,{...init,redirect:'error',headers:{...init.headers,'x-jg-cosy':token}});
    if(owner!==child||!response.ok||response.headers.get('x-jg-proof')!==proof){
      await response.body?.cancel();
      throw unavailable();
    }
    return response;
  }
  let lifecycle=new AbortController(),tail=Promise.resolve();
  function serialize<T>(work:()=>Promise<T>){
    const next=tail.then(work);
    tail=next.then(()=>{},()=>{});
    return next;
  }
  function forget(current:ChildProcess){
    if(current===child){child=undefined;origin='';ready=false;}
  }
  async function terminate(){
    const current=child;
    if(!current)return;
    ready=false;
    if(current.pid&&current.exitCode===null&&current.signalCode===null){
      let onExit!:()=>void;
      const closed=new Promise<void>(done=>{onExit=done;current.once('exit',onExit);});
      const timer=new AbortController();
      try{
        if(process.platform==='win32'){
          try{
            const taskkill=resolve(process.env.SystemRoot??'C:/Windows','System32/taskkill.exe');
            await execute(taskkill,['/PID',String(current.pid),'/T','/F'],{windowsHide:true,timeout:8000});
          }catch{
            // The Python job also kills descendants when its last handle closes.
            if(child===current)current.kill('SIGKILL');
          }
        }else current.kill('SIGKILL');
        await Promise.race([closed,delay(8000,null,{signal:timer.signal}).then(()=>{throw unavailable();})]);
      }finally{timer.abort();current.off('exit',onExit);}
    }
    forget(current);
  }
  function stop(){
    lifecycle.abort();
    lifecycle=new AbortController();
    return serialize(terminate);
  }
  async function speakers(){
    try{
      const path=checked(hooks.root??installation(),'config/config.json');
      if(lstatSync(path).size>4194304)throw unavailable();
      const config=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
      const list=names(Array.isArray(config)?config:[config]);
      if(list.length)return list;
    }catch{/* Only an already managed instance may supply the fallback. */}
    if(!ready)return [];
    const response=await managed('/v1/audio/voices',{signal:AbortSignal.any([lifecycle.signal,AbortSignal.timeout(3000)])});
    const payload:unknown=await response.json();
    return names(payload&&typeof payload==='object'&&'data' in payload?payload.data:[]);
  }
  async function start(abort:AbortSignal){
    abort.throwIfAborted();
    if(ready)return origin;
    const signal=AbortSignal.any([abort,AbortSignal.timeout(90000)]);
    loading=true;
    try{
      if(child)await terminate();
      signal.throwIfAborted();
      if(process.env.JG_TEST_CREDENTIAL_LOCKDOWN==='1'&&!hooks.spawn)throw unavailable();
      const root=hooks.root??installation();
      const python=checked(root,'.pixi/envs/default/python.exe');
      checked(root,'core/api.py');
      checked(root,'config/config.json');
      const envDir=dirname(python);
      const cwd=resolve(import.meta.dirname,'../../../runtime/voice/cosyvoice');
      const temp=resolve(cwd,'tmp');
      checkedLocalPath(dirname(cwd));
      mkdirSync(cwd,{recursive:true});
      checkedLocalPath(cwd);
      mkdirSync(temp,{recursive:true});
      checkedLocalPath(temp);
      // Numba otherwise probes the read-only installation for each compiled function.
      const numba=resolve(cwd,'numba');
      mkdirSync(numba,{recursive:true});
      checkedLocalPath(numba);
      const env:NodeJS.ProcessEnv={};
      for(const name of ['SystemRoot','WINDIR','USERPROFILE','LOCALAPPDATA','APPDATA','COMSPEC','CUDA_VISIBLE_DEVICES','CUDA_PATH','NUMBER_OF_PROCESSORS'])
        if(process.env[name])env[name]=process.env[name];
      token=randomBytes(32).toString('hex');
      proof=randomBytes(32).toString('hex');
      Object.assign(env,{
        PATH:[envDir,resolve(envDir,'Library/bin'),resolve(envDir,'Scripts'),process.env.PATH].join(delimiter),
        JG_COSY_TOKEN:token,JG_COSY_PROOF:proof,COSYVOICE_TEMP_DIR:temp,TEMP:temp,TMP:temp,TMPDIR:temp,
        NUMBA_CACHE_DIR:numba,NUMBA_CACHE_LOCATOR_CLASSES:'UserProvidedCacheLocator',
        HF_HOME:resolve(cwd,'hf'),HF_HUB_OFFLINE:'1',TORCH_HOME:resolve(cwd,'torch'),MODELSCOPE_CACHE:resolve(cwd,'modelscope'),
        PYTHONDONTWRITEBYTECODE:'1',PYTHONUTF8:'1'
      });
      // Bound the scan even when the host has exhausted its available ports.
      let port=19880;
      for(;port<20904;port++){
        signal.throwIfAborted();
        if((!hooks.available||await hooks.available(port))&&await available(port))break;
      }
      if(port===20904)throw unavailable();
      signal.throwIfAborted();
      origin='http://'+host+':'+port;
      const current=child=(hooks.spawn??spawn)(python,['-I','-B','-X','utf8','-c',bootstrap,root,String(port),String(process.pid)],
        {cwd,env,windowsHide:true,stdio:'ignore'});
      current.once('exit',()=>forget(current));
      current.on('error',()=>{if(!current.pid)forget(current);});
      while(child===current){
        signal.throwIfAborted();
        let response:Response|undefined;
        try{
          response=await managed('/health',{signal:AbortSignal.any([signal,AbortSignal.timeout(2000)])});
        }catch(error){
          if(error instanceof Error&&error.message==='voice-cosyvoice-unavailable')throw error;
        }
        if(response){
          const health=await response.json() as {status?:unknown;model?:unknown}|null;
          if(health?.status!=='ok'||typeof health.model!=='string'||!/^CosyVoice3(?:-|$)/i.test(health.model)||child!==current)throw unavailable();
          signal.throwIfAborted();
          ready=true;
          return origin;
        }
        await delay(300,undefined,{signal});
      }
      throw unavailable();
    }catch{
      await terminate();
      abort.throwIfAborted();
      throw unavailable();
    }finally{loading=false;}
  }
  function ensureStarted(abort?:AbortSignal){
    const signal=abort?AbortSignal.any([abort,lifecycle.signal]):lifecycle.signal;
    return serialize(()=>start(signal));
  }
  async function synthesize(config:TtsConfig,input:string,delivery:string,ffmpeg:string,abort:AbortSignal){
    input=input.replace(/[\r\n\t\u2028\u2029]+/gu,' ');
    if(config.backend!=='cosyvoice_local'||[input,config.cosyVoiceSpeaker].some(s=>/<\||\|>|[\p{Cc}\p{Cf}]/u.test(s.normalize('NFKC'))))throw unavailable();
    return speech('/v1/audio/speech',{
      input,voice:config.cosyVoiceSpeaker,model:'cosyvoice',mode:config.cosyVoiceMode,response_format:'wav',
      ...(config.cosyVoiceMode==='instruct'?{instructions:deliveryInstruction(delivery,config.readingSkill)+'<|endofprompt|>'}:{}),
    },ffmpeg,abort);
  }
  async function synthesizeFromPrompt(input:{text:string;promptAudioPath:string;mode:'instruct'|'zero_shot'|'cross_lingual';
    instructText?:string;promptText?:string;speed?:number},ffmpeg:string,abort:AbortSignal):Promise<Buffer>{
    abort.throwIfAborted();
    const {mode,speed=1}=input;
    if(!['instruct','zero_shot','cross_lingual'].includes(mode)||!Number.isFinite(speed)||speed<.5||speed>2||
      (mode!=='instruct'&&input.instructText!==undefined)||(mode!=='zero_shot'&&input.promptText!==undefined))throw unavailable();
    if(mode==='instruct'&&typeof input.instructText!=='string')throw unavailable();
    const text=plainText(input.text);
    const instruct_text=mode==='instruct'?plainText(input.instructText?.replace(/<\|endofprompt\|>$/u,''))+'<|endofprompt|>':undefined;
    const prompt_text=mode==='zero_shot'?plainText(input.promptText):undefined;
    const verify=()=>promptPath(hooks.promptRoot??asmrRoot,input.promptAudioPath);
    const prompt_audio_path=verify();
    return speech('/cosyvoice/speech',{text,mode,prompt_audio_path,instruct_text,prompt_text,speed,response_format:'wav'},
      ffmpeg,abort,()=>{if(verify()!==prompt_audio_path)throw unavailable();});
  }
  function speech(path:string,payload:object,ffmpeg:string,abort:AbortSignal,verify?:()=>void){
    const admission=AbortSignal.any([abort,lifecycle.signal]);
    return serialize(async()=>{
      const body=JSON.stringify(payload);
      if(Buffer.byteLength(body)>16*1024*1024)throw unavailable();
      await start(admission);
      const signal=AbortSignal.any([admission,AbortSignal.timeout(300000)]);
      busy=true;
      try{
        signal.throwIfAborted();
        verify?.();
        const response=await managed(path,{method:'POST',signal,headers:{'content-type':'application/json'},body});
        if(!response.body)throw unavailable();
        const chunks:Buffer[]=[];
        let length=0;
        const reader=response.body.getReader();
        for(;;){
          const {value:chunk,done}=await reader.read();
          if(done)break;
          length+=chunk.length;
          if(length>16*1024*1024){await reader.cancel();throw unavailable();}
          chunks.push(Buffer.from(chunk));
        }
        return await normalizeAudio(ffmpeg,Buffer.concat(chunks,length),signal);
      }catch{
        // A disconnect does not cancel Python inference. Retain the GPU lease
        // through process exit, including on timeout and truncated responses.
        await terminate();
        throw unavailable();
      }finally{busy=false;}
    });
  }
  return {speakers,ensureStarted,stop,unload:stop,synthesize,synthesizeFromPrompt,
    status:()=>({running:!!child,ready,loading,busy})};
}
