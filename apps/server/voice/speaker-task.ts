import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';
import {proposeSpeakerGroups,type SpeakerWindow,type SpeakerMethod} from './speaker-adapter.ts';

const id=(value:string)=>/^[a-f0-9]{64}$/u.test(value);
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r && r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r);};
async function digest(path:string,signal?:AbortSignal){const h=createHash('sha256');for await(const chunk of createReadStream(path,{signal}))h.update(chunk);return h.digest('hex');}

/** One process per coordinator; host must share this instance across jobs and
 * serialize with other model users. Source must be an admitted immutable original. */
export function createSpeakerTask(config:{dataRoot:string;python:string;script:string;ffmpeg:string;ffprobe:string;model:string;device?:'cpu'|'cuda';ortPythonPath?:string;runtimeSitePackages?:string;withGpu?:<T>(work:()=>Promise<T>,signal?:AbortSignal)=>Promise<T>}) {
  if(![config.dataRoot,config.python,config.script,config.ffmpeg,config.ffprobe,config.model].every(path=>typeof path==='string'&&isAbsolute(path))||!['cpu','cuda'].includes(config.device??'cpu')||config.device==='cuda'&&typeof config.withGpu!=='function'||config.ortPythonPath!==undefined&&!isAbsolute(config.ortPythonPath)||config.runtimeSitePackages!==undefined&&!isAbsolute(config.runtimeSitePackages))throw new Error('voice-speaker-task-config-invalid');
  let running=false;
  return {
    async run(input:{sourceDigest:string;windows:readonly SpeakerWindow[];method?:SpeakerMethod;signal?:AbortSignal}) {
      if(running)throw new Error('voice-speaker-task-busy');
      if(!id(input.sourceDigest))throw new Error('voice-speaker-task-invalid');
      if(input.signal?.aborted)throw new Error('voice-speaker-task-cancelled');
      if(input.method&&input.method!==(config.device==='cuda'?'campplus-cuda-cpu-incremental-cosine-v1':'campplus-cpu-incremental-cosine-v1'))throw new Error('voice-speaker-task-method-unavailable');
      running=true;
      try {
        const data=await realpath(config.dataRoot),root=join(data,'voice','originals');
        const rootInfo=await lstat(root),rootResolved=await realpath(root);
        if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink()||!inside(data,rootResolved))throw new Error('voice-speaker-task-storage-invalid');
        const source=join(rootResolved,input.sourceDigest),info=await lstat(source),actual=await realpath(source);
        if(!info.isFile()||info.isSymbolicLink()||!inside(rootResolved,actual)||await digest(source,input.signal)!==input.sourceDigest)throw new Error('voice-speaker-task-source-invalid');
        const modelInfo=await lstat(config.model);
        if(!modelInfo.isFile()||modelInfo.isSymbolicLink())throw new Error('voice-speaker-task-model-invalid');
        const model=await realpath(config.model),modelDigest=await digest(model,input.signal);
        const work=()=>proposeSpeakerGroups({...config,source,model,sourceDigest:input.sourceDigest,modelDigest,windows:input.windows,signal:input.signal});
        return await (config.device==='cuda'?config.withGpu!(work,input.signal):work());
      } finally {running=false;}
    },
    isBusy(){return running;},
  };
}
