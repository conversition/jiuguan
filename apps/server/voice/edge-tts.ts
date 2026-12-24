import {randomUUID} from 'node:crypto';
import {normalizeAudio} from './openai-tts.ts';
import Ws from 'ws';
import {validateEdgeOptions,type TtsConfig} from './tts-config.ts';

import {generateSecMsGecToken_V2,TRUSTED_CLIENT_TOKEN as token} from './edge-gec.ts';
export const secMsGec=(now=Date.now())=>generateSecMsGecToken_V2(now/1000);
const styles:Record<string,[number,number,number]>={
  gentle:[-8,2,-8],whisper:[-15,-3,-40],excited:[12,8,8],sad:[-18,-6,-10],angry:[8,-3,12]
};
const signed=(n:number)=>(n>=0?'+':'')+n;
const id=()=>randomUUID().replaceAll('-','');
function xml(text:string){
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff\ufffe\uffff]/gu,' ')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('"','&quot;').replaceAll("'","&apos;");
}
function connectReadAloud(url:string){
  const socket=new Ws(url,{maxPayload:1024*1024,handshakeTimeout:10000,followRedirects:false,perMessageDeflate:false,headers:{
    Origin:'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    'Cache-Control':'no-cache',Pragma:'no-cache',
    'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
    Cookie:'muid='+id().toUpperCase()+';'
  }});
  return socket as unknown as WebSocket & {terminate?:()=>void};
}
export async function edgeTts(c:TtsConfig,text:string,ffmpeg:string,delivery='neutral',abort?:AbortSignal,
  connect=connectReadAloud){
  const signal=AbortSignal.any([AbortSignal.timeout(35000),...(abort?[abort]:[])]);
  try{
    signal.throwIfAborted();
    validateEdgeOptions(c.edgeVoice,c.edgeRate);
    const escaped=xml(text);
    if(!escaped.trim()||Buffer.byteLength(escaped)>60000)throw Error();
    const bytes=await new Promise<Buffer>((resolve,reject)=>{
      const socket=connect('wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken='+token+
        '&ConnectionId='+id()+'&Sec-MS-GEC='+secMsGec()+'&Sec-MS-GEC-Version=2-143.0.3650.75');
      socket.binaryType='arraybuffer';
      const chunks:Buffer[]=[];let size=0,received=0,messages=0,done=false;
      function finish(ok=false){
        if(done)return;
        done=true;signal.removeEventListener('abort',fail);
        if(ok&&size)resolve(Buffer.concat(chunks));else reject(Error());
        socket.onopen=socket.onmessage=socket.onclose=null;
        try{if(socket.terminate)socket.terminate();else socket.close();}catch{}
      }
      const fail=()=>finish();
      signal.addEventListener('abort',fail,{once:true});
      socket.onerror=socket.onclose=fail;
      if(signal.aborted)return fail();
      socket.onopen=()=>{
        if(done)return;
        try{
          const stamp=new Date().toUTCString();
          const audio={metadataoptions:{sentenceBoundaryEnabled:'false',wordBoundaryEnabled:'false'},outputFormat:'audio-24khz-48kbitrate-mono-mp3'};
          socket.send('X-Timestamp:'+stamp+'\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n'+JSON.stringify({context:{synthesis:{audio}}})+'\r\n');
          const [rate,pitch,volume]=Object.hasOwn(styles,delivery)?styles[delivery]!:[0,0,0];
          const voice='Microsoft Server Speech Text to Speech Voice (zh-CN, '+c.edgeVoice.slice(6)+')';
          const ssml='<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN"><voice name="'+xml(voice)+
            '"><prosody rate="'+signed(Math.min(200,Math.max(-90,parseInt(c.edgeRate)+rate)))+'%" pitch="'+signed(pitch)+'Hz" volume="'+signed(volume)+'%">'+escaped+'</prosody></voice></speak>';
          socket.send('X-RequestId:'+id()+'\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:'+stamp+'Z\r\nPath:ssml\r\n\r\n'+ssml);
        }catch{fail();}
      };
      socket.onmessage=({data})=>{
        if(done)return;
        const length=typeof data==='string'?Buffer.byteLength(data):data instanceof ArrayBuffer?data.byteLength:Infinity;
        received+=length;
        if(++messages>8192||length>1024*1024||received>17*1024*1024)return fail();
        if(typeof data==='string'){
          if(data.split('\r\n\r\n',1)[0]!.split('\r\n').includes('Path:turn.end'))finish(true);
          return;
        }
        if(!(data instanceof ArrayBuffer)||data.byteLength<2)return fail();
        const frame=Buffer.from(data),offset=2+frame.readUInt16BE();
        if(offset>frame.length)return fail();
        if(!frame.toString('utf8',2,offset).split('\r\n').includes('Path:audio'))return;
        size+=frame.length-offset;if(size>16777216)return fail();
        if(frame.length>offset)chunks.push(frame.subarray(offset));
      };
    });
    return await normalizeAudio(ffmpeg,bytes,signal);
  }catch{throw Error('voice-edge-tts-unavailable');}
}
