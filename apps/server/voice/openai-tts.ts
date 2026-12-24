import {spawn} from 'node:child_process';
import {validWav} from './backend.ts';
import {lookup} from 'node:dns';
import {request as httpRequest,type IncomingMessage} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {publicTtsAddress,speechUrl,type TtsConfig} from './tts-config.ts';

export function normalizeAudio(ffmpeg:string,bytes:Buffer,signal:AbortSignal,pcm=false):Promise<Buffer>{
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const child=spawn(ffmpeg,['-nostdin','-v','error','-xerror','-protocol_whitelist','pipe','-format_whitelist','wav,mp3,ogg,flac,s16le',
      ...(pcm?['-f','s16le','-ar','24000','-ac','1']:[]),'-i','pipe:0','-ac','1','-ar','24000','-f','s16le','pipe:1'],
      {shell:false,windowsHide:true,signal,killSignal:'SIGKILL',stdio:['pipe','pipe','ignore']});
    const chunks:Buffer[]=[];let size=0;
    let failed=false;
    const fail=()=>{
      if(failed)return;
      failed=true;
      if(child.pid&&child.exitCode===null&&!child.killed)child.kill('SIGKILL');
    };
    child.stdout.on('error',fail);
    child.on('error',fail);
    child.stdin.on('error',fail);
    child.stdout.on('data',(b:Buffer)=>{size+=b.length;if(size>10485760-44){fail();}else chunks.push(b);});
    child.on('close',code=>{
      // Abort emits 'error' before the process and its pipes have drained.
      if(failed||code!==0||!size||size%2||size>10485760-44||signal.aborted)return reject(Error('voice-output-invalid'));
      // Pipe output has no seekable RIFF header. Frame the decoded PCM explicitly.
      const h=Buffer.alloc(44);
      h.write('RIFF');h.writeUInt32LE(size+36,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);
      h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(24000,24);h.writeUInt32LE(48000,28);
      h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(size,40);
      const wav=Buffer.concat([h,...chunks]);
      if(validWav(wav))resolve(wav);else reject(Error('voice-output-invalid'));
    });
    child.stdin.end(bytes);
  });
}

export async function polishDistilledWav(ffmpeg:string,bytes:Buffer,signal:AbortSignal){
  const wav=await normalizeAudio(ffmpeg,bytes,AbortSignal.any([signal,AbortSignal.timeout(90000)]));
  // normalizeAudio builds a fixed 44-byte header. Apply one gain to the entire clip.
  let peak=0,power=0;
  for(let i=44;i<wav.length;i+=2){
    const sample=wav.readInt16LE(i);
    peak=Math.max(peak,Math.abs(sample));
    power+=sample*sample;
  }
  if(!peak)return wav;
  const rms=Math.sqrt(power/((wav.length-44)/2));
  const gain=Math.min(10**(15/20),32768*10**(-21/20)/rms,Math.floor(32768*10**(-2.5/20))/peak);
  for(let i=44;i<wav.length;i+=2)wav.writeInt16LE(Math.round(wav.readInt16LE(i)*gain),i);
  return wav;
}

const styles:Record<string,string>={
  gentle:'用温柔、贴近耳边轻声细语且灵动亲密的中文语气说话',
  whisper:'用贴近耳边的轻柔气声说中文悄悄话',
  excited:'用兴奋欢快、富有活力的中文语气说话',
  sad:'用低沉、带着悲伤的中文语气说话',
  angry:'用生气、有力度的中文语气说话',
  neutral:'用自然平和的中文语气说话',
};
export function deliveryInstruction(delivery:string,skill:TtsConfig['readingSkill']='balanced'){
  const base=Object.hasOwn(styles,delivery)?styles[delivery]!:styles.neutral!;
  if(skill==='asmr_intimate')return base+'，贴近耳边，带轻柔气声和细微换气，语尾温柔放慢。';
  if(skill==='drama_expressive')return base+'，增强情绪张力和语调起伏，突出人物对白的戏剧性。';
  return base;
}

export async function openaiTts(c:TtsConfig,text:string,ffmpeg:string,abort?:AbortSignal,delivery='neutral'){
  const signal=AbortSignal.any([AbortSignal.timeout(60000),...(abort?[abort]:[])]);
  try{
    signal.throwIfAborted();
    if(c.backend!=='custom_openai')throw Error();
    const url=new URL(speechUrl(c.customBaseUrl));
    const body=JSON.stringify({model:c.customModel,input:text,voice:c.customVoice,response_format:'wav',speed:c.customSpeed,...(c.customInstructions?{instructions:deliveryInstruction(delivery,c.readingSkill)}:{})});
    // http(s).request never follows redirects. Validate inside the socket's
    // lookup, keeping the original hostname for Host, SNI and TLS verification.
    const request=url.protocol==='https:'?httpsRequest:httpRequest;
    const response=await new Promise<IncomingMessage>((resolve,reject)=>{
      const req=request(url,{method:'POST',agent:false,signal,
        // Supply a single vetted address to net.connect, including on dual-stack hosts.
        ...{autoSelectFamily:false},
        lookup(host,_,callback){
          if(host==='localhost')return callback(null,'127.0.0.1',4);
          lookup(host,{all:true},(error,addresses)=>{
            if(error||signal.aborted||!addresses.length||addresses.some(a=>!publicTtsAddress(a.address)))
              return callback(error??Error('voice-tts-address-invalid'),'',0);
            const address=addresses.find(a=>a.family===4)??addresses[0]!;
            callback(null,address.address,address.family);
          });
        },
        headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),
          ...(c.customApiKey?{Authorization:'Bearer '+c.customApiKey}:{})}
      },resolve);
      req.on('error',reject);
      req.on('upgrade',(_,socket)=>{socket.destroy();reject(Error());});
      req.end(body);
    });
    const limit=16*1024*1024;
    try{
      if(response.statusCode!==200||Number(response.headers['content-length'])>limit)throw Error();
      const chunks:Buffer[]=[];let size=0;
      for await(const chunk of response){
        size+=chunk.length;
        if(size>limit)throw Error();
        chunks.push(chunk);
      }
      if(!size||!response.complete)throw Error();
      const pcm=/^audio\/(?:x-)?(?:pcm|s16le)(?:;|$)/i.test(response.headers['content-type']??'');
      return await normalizeAudio(ffmpeg,Buffer.concat(chunks,size),signal,pcm);
    }finally{response.destroy();}
  }catch{throw Error('voice-custom-tts-unavailable');}
}
