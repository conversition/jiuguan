import {spawn} from 'node:child_process';

/** The launcher reports success only after it has verified its worker. The
 * worker can outlive it and inherit pipe handles on Windows, so wait for the
 * launcher process exit rather than a possibly much later stdio close. */
export function runVoiceLauncher(executable:string,args:string[],options:{env:NodeJS.ProcessEnv;timeoutMs:number}):Promise<{code:number|null;signal:NodeJS.Signals|null;stderr:string;timedOut:boolean}> {
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,args,{env:options.env,windowsHide:true,stdio:['ignore','ignore','pipe']});
    let stderr='',settled=false,timedOut=false;
    child.stderr?.on('data',(chunk:Buffer)=>{if(stderr.length<65536)stderr=(stderr+chunk.toString()).slice(0,65536);});
    child.stderr?.on('error',()=>{});
    const timer=setTimeout(()=>{timedOut=true;child.kill();},options.timeoutMs);timer.unref();
    child.once('error',error=>{if(settled)return;settled=true;clearTimeout(timer);child.stderr?.destroy();reject(error);});
    child.once('exit',(code,signal)=>{if(settled)return;settled=true;clearTimeout(timer);child.stderr?.destroy();resolve({code,signal,stderr,timedOut});});
  });
}
