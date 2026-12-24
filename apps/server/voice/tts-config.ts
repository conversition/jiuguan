import {closeSync,constants,fstatSync,lstatSync,mkdirSync,openSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {BlockList,isIP} from 'node:net';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

export type TtsConfig = {
  backend:'voicestudio'|'cosyvoice_local'|'edge_tts'|'custom_openai';
  cosyVoiceSpeaker:string; cosyVoiceMode:'instruct'|'zero_shot'|'cross_lingual';
  readingSkill?:'balanced'|'asmr_intimate'|'drama_expressive';
  customInstructions?:boolean;
  edgeVoice:string; edgeRate:string;
  customBaseUrl:string; customApiKey?:string; customModel:string; customVoice:string; customSpeed:number;
};
export const defaults:TtsConfig={readingSkill:'balanced',backend:'voicestudio',cosyVoiceSpeaker:'语音配置2',cosyVoiceMode:'instruct',customInstructions:false,edgeVoice:'zh-CN-XiaoxiaoNeural',edgeRate:'+0%',
  customBaseUrl:'https://api.openai.com/v1',customModel:'tts-1',customVoice:'alloy',customSpeed:1};
export function maskedTtsConfig({readingSkill='balanced',backend,cosyVoiceSpeaker,cosyVoiceMode,customInstructions,edgeVoice,edgeRate,customBaseUrl,customModel,customVoice,customSpeed,customApiKey}:TtsConfig){
  return {readingSkill,backend,cosyVoiceSpeaker,cosyVoiceMode,customInstructions,edgeVoice,edgeRate,customBaseUrl,customModel,customVoice,customSpeed,hasApiKey:!!customApiKey};
}
function invalid():never{throw Error('voice-tts-config-invalid');}
// Only literal LAN/loopback endpoints may opt in to local access. Names on
// public HTTPS must resolve to public unicast at the actual connection.
const local=new BlockList(),reserved=new BlockList();
for(const [ip,bits] of [['127.0.0.0',8],['10.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16]] as const)local.addSubnet(ip,bits);
for(const [ip,bits] of [['0.0.0.0',8],['100.64.0.0',10],['169.254.0.0',16],['168.63.129.16',32],
  ['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['198.18.0.0',15],['198.51.100.0',24],
  ['203.0.113.0',24],['224.0.0.0',3]] as const)reserved.addSubnet(ip,bits);
const unicast6=new BlockList();
unicast6.addSubnet('2000::',3,'ipv6');
reserved.addSubnet('2001::',23,'ipv6');
reserved.addSubnet('2001:db8::',32,'ipv6');
reserved.addSubnet('2002::',16,'ipv6');
export function publicTtsAddress(ip:string){
  if(isIP(ip)===4)return !local.check(ip)&&!reserved.check(ip);
  return isIP(ip)===6&&unicast6.check(ip,'ipv6')&&!reserved.check(ip,'ipv6');
}
export function speechUrl(base:string){
  if(typeof base!=='string'||base.length>2048||!/^https?:\/\/[^/?#]+/i.test(base)||/[\s\x00-\x1f\x7f\\?#@]/.test(base))invalid();
  let url:URL;
  try{url=new URL(base);}catch{return invalid();}
  const host=url.hostname.replace(/^\[|\]$/g,'');
  const literal=isIP(host);
  const internal=host==='localhost'||host==='::1'||literal===4&&local.check(host);
  if(url.username||url.password||url.port==='0'||(!internal&&(url.protocol!=='https:'||
    (literal?!publicTtsAddress(host):!host.includes('.')||host.endsWith('.')||host.endsWith('.localhost')))))invalid();
  const path=url.href.replace(/\/+$/,'');
  return path.endsWith('/audio/speech')?path:path+(path.endsWith('/v1')?'':'/v1')+'/audio/speech';
}
export function validateEdgeOptions(voice:string,rate:string){
  if(typeof voice!=='string'||!/^zh-CN-[A-Za-z]{1,50}Neural$/.test(voice)
    ||typeof rate!=='string'||!/^[-+]?\d{1,3}%$/.test(rate)||parseInt(rate)<-90||parseInt(rate)>200)invalid();
}
function merge(old:TtsConfig,body:Record<string,unknown>):TtsConfig{
  if(!body||typeof body!=='object'||Array.isArray(body))invalid();
  const next={...old};
  for(const k of Object.keys(defaults) as (keyof TtsConfig)[]){
    if(body[k]!==undefined)Object.assign(next,{[k]:body[k]});
  }
  const endpoint=speechUrl(next.customBaseUrl);
  validateEdgeOptions(next.edgeVoice,next.edgeRate);
  if(!['voicestudio','cosyvoice_local','edge_tts','custom_openai'].includes(next.backend)
    ||!['instruct','zero_shot','cross_lingual'].includes(next.cosyVoiceMode)
    ||!['balanced','asmr_intimate','drama_expressive'].includes(next.readingSkill!)
    ||typeof next.customInstructions!=='boolean'
    ||![next.cosyVoiceSpeaker,next.customModel,next.customVoice].every(x=>typeof x==='string'&&x.trim()&&x.length<=256&&!/[\x00-\x1f]/.test(x))
    ||!Number.isFinite(next.customSpeed)||next.customSpeed<0.25||next.customSpeed>4)invalid();
  const key=body.customApiKey;
  if(body.clearApiKey===true||key===null)delete next.customApiKey;
  else if(key!==undefined&&key!==''){
    if(typeof key!=='string'||!/^[!-~]{1,4096}$/.test(key))invalid();
    next.customApiKey=key;
  }else if(old.customApiKey&&endpoint!==speechUrl(old.customBaseUrl)){
    // Never implicitly move credentials to another host, port or tenant path.
    throw Error('voice-tts-key-required');
  }
  return next;
}
export function ttsStore(root:string){
  const dir=join(root,'voice'),path=join(dir,'tts-config.json');
  function checkDirectory(){
    for(const folder of [root,dir]){
      const stat=lstatSync(folder,{throwIfNoEntry:false});
      if(stat&&(!stat.isDirectory()||stat.isSymbolicLink()))invalid();
    }
  }
  function read():TtsConfig{
    checkDirectory();
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat)return {...defaults};
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>32768)invalid();
    const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try{
      const current=fstatSync(fd);
      if(!current.isFile()||current.dev!==stat.dev||current.ino!==stat.ino||current.nlink!==1)invalid();
      // JSON syntax errors can contain a snippet of the credential.
      try{return merge(defaults,JSON.parse(readFileSync(fd,'utf8')));}
      catch{throw Error('voice-tts-config-unavailable');}
    }finally{closeSync(fd);}
  }
  return {read,save(body:Record<string,unknown>){
    // Synchronous read/merge/rename under the server's exclusive voice process lock.
    // A managed-engine save must not overwrite external credentials.
    const next=merge(read(),body?.backend==='cosyvoice_local'
      ?{readingSkill:body.readingSkill,backend:body.backend,cosyVoiceMode:body.cosyVoiceMode,cosyVoiceSpeaker:body.cosyVoiceSpeaker}:body);
    mkdirSync(dir,{recursive:true,mode:0o700});
    checkDirectory();
    const tmp=path+'.'+randomUUID();
    const fd=openSync(tmp,'wx',0o600);
    try{
      try{writeFileSync(fd,JSON.stringify(next));}finally{closeSync(fd);}
      checkDirectory();
      renameSync(tmp,path);
    }finally{rmSync(tmp,{force:true});}
    return maskedTtsConfig(next);
  }};
}
