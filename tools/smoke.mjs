import {spawn} from 'node:child_process';
import {mkdtemp} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
const root=resolve(import.meta.dirname,'..');
const probe=createServer();
probe.listen(0,'127.0.0.1');
await once(probe,'listening');
const {port}=probe.address();
await new Promise(resolve=>probe.close(resolve));
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(JG_|NODE_OPTIONS|OPENAI_|ANTHROPIC_)|API_KEY/i.test(key)));
for(const line of readFileSync(join(root,'tools/windows/public-safe-v0.1.env'),'utf8').split(/\r?\n/)){
  if(line.startsWith('JG_'))env[line.split('=')[0]]=line.slice(line.indexOf('=')+1);
}
Object.assign(env,{JG_USER_DATA_DIR:await mkdtemp(join(tmpdir(),'jiuguan-test-')),JG_WEB_PORT:String(port),JG_ACCESS_MODE:'local-only'});
const server=spawn(process.execPath,['--experimental-strip-types','--experimental-transform-types','apps/server/server.ts'],{cwd:root,env,windowsHide:true,stdio:['ignore','ignore','inherit']});
const closed=once(server,'close');
try{
  const base='http://127.0.0.1:'+port;
  const end=Date.now()+45000;
  while(true){
    if(server.exitCode!==null||Date.now()>end)throw Error('Local server failed to start');
    const response=await fetch(base+'/health',{signal:AbortSignal.timeout(2000)}).catch(()=>null);
    if(response?.ok)break;
    await wait(400);
  }
  const home=await fetch(base+'/',{headers:{Accept:'text/html'},signal:AbortSignal.timeout(5000)});
  if(!home.ok||!(await home.text()).includes('id="root"'))throw Error('Web UI unavailable');
  console.log('OK: /health and Web UI. No chat generation requested.');
}finally{
  if(server.exitCode===null)server.kill();
  const timer=setTimeout(()=>server.kill('SIGKILL'),5000);
  try{await closed;}finally{clearTimeout(timer);}
}
