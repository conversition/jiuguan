import {join,resolve} from 'node:path';
import {existsSync,readdirSync,writeFileSync,rmSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {speechRateSupported} from '../../packages/core/public/audio-windows.ts';
import {ensure,MediaError} from './media-assets.ts';

let cached:string|undefined;
export function videoFfmpeg(voicePath?:string){
  if(cached)return cached;
  const tools=resolve('runtime/voice/voicestudio/backend-deps/imageio_ffmpeg/binaries');
  const managed=existsSync(tools)?readdirSync(tools).filter(f=>/^ffmpeg[-\w.]+\.exe$/i.test(f)).map(f=>join(tools,f)):[];
  for(const path of [process.env.JG_VIDEO_FFMPEG,voicePath,...managed,'ffmpeg']){
    if(!path)continue;
    const result=spawnSync(path,['-hide_banner','-encoders'],{windowsHide:true,encoding:'utf8',timeout:5000});
    if(result.status===0&&result.stdout.includes('libx264'))return cached=path;
  }
  throw new MediaError('找不到支持 libx264 的 ffmpeg，请配置 JG_VIDEO_FFMPEG');
}
// Read the container duration so a 5s cloud minimum fits a shorter editorial slot.
export function videoDuration(bin:string,file:string){
  return new Promise<number>((ok,fail)=>{
    let log='';
    const child=spawn(bin,['-nostdin','-hide_banner','-protocol_whitelist','file','-f','mov','-i',file],
      {windowsHide:true,stdio:['ignore','ignore','pipe'],timeout:15000});
    child.stderr.on('data',chunk=>{if(log.length<32768)log+=chunk;});
    child.on('error',()=>fail(new MediaError('无法启动 ffmpeg')));
    child.on('close',()=>{
      const match=/Duration: (\d+):(\d+):([\d.]+)/.exec(log);
      if(!match||!log.includes('Video:'))return fail(new MediaError('定稿 MP4 缺少可读视频轨或时长'));
      ok((Number(match[1])*3600+Number(match[2])*60+Number(match[3]))*1000);
    });
  });
}
import {playbackWindow,type OutputFormat} from '../../packages/core/public/video.ts';
export type Visual={inMs?:number;outMs?:number;fit?:boolean;file:string;start:number;duration:number;sourceDuration?:number;still?:boolean};
export type Sound={file:string;start:number;duration:number;offset:number;length:number;gain?:number};
const sec=(ms:number)=>String(ms/1000);
export function muxArgs(duration:number,visuals:Visual[],audio:Sound[],out:string,audioOnly=false,format:OutputFormat={ratio:'16:9',height:720,fps:30}){
  const {height:short,fps,ratio}=format;
  const long=short*16/9;
  const size=ratio==='16:9'?long+':'+short:ratio==='9:16'?short+':'+long:short+':'+short;
  ensure(duration>0&&duration<=3600000&&visuals.length<=256&&audio.length<=1024,'单次导出最多一小时、256 个画面、1024 段音轨');
  const args=['-hide_banner','-loglevel','error','-nostdin','-y','-filter_complex_threads','2'];
  const filters:string[]=[];
  let n=0;
  function input(file:string){
    args.push('-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,wav,mp3,image2,png_pipe,jpeg_pipe,webp_pipe','-threads','2','-i',file);return n++;
  }
  if(!audioOnly){
    const boundaries=[...new Set([0,duration,...visuals.flatMap(v=>[v.start,v.start+v.duration])])].filter(t=>t>=0&&t<=duration).sort((a,b)=>a-b);
    const parts:string[]=[];
    // Frame n samples n/fps. The first sample at or after a cut belongs to the new shot.
    const frame=(ms:number)=>Math.ceil(ms*fps/1000);
    for(let i=0;i<boundaries.length-1;i++){
      const t=boundaries[i]!,startFrame=frame(t),endFrame=frame(boundaries[i+1]!);
      if(endFrame===startFrame)continue;
      const frames=Math.max(1,endFrame-startFrame);
      const v=visuals.find(v=>v.start<=t&&t<v.start+v.duration);
      if(v?.still)args.push('-loop','1','-framerate',String(fps),'-t',sec(v.duration+100));
      const w=v?.sourceDuration?playbackWindow(v,v.sourceDuration,v.duration):undefined;
      if(w)ensure(w.end>w.start,'镜头裁剪范围超出源视频');
      const trim=w?'trim=start='+sec(w.start)+':end='+sec(w.end)+',':'';
      const offset=v&&!v.still?startFrame-frame(v.start):0;
      const src=(v?'['+input(v.file)+':v]'+trim+'setpts=(PTS-STARTPTS)/'+(w?.rate??1)+',fps='+fps+',scale='+size+':force_original_aspect_ratio=decrease:force_divisible_by=2,pad='+size+':(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop=-1':
        'color=black:s='+size.replace(':','x')+':r='+fps)+',trim=start_frame='+offset+':end_frame='+(offset+frames);
      filters.push(src+',setpts=PTS-STARTPTS,format=yuv420p[v'+i+']');parts.push('[v'+i+']');
    }
    filters.push(parts.join('')+'concat=n='+parts.length+':v=1:a=0,setpts=N/('+fps+'*TB)[v]');
  }
  filters.push('anullsrc=r=48000:cl=stereo,atrim=duration='+sec(duration)+'[silence]');
  const sources=new Map<string,number>(),tracks=['[silence]'];
  audio.forEach(({file,start,duration:span,offset,length,gain=1},i)=>{
    ensure(span>0&&length>0&&start>=0&&offset>=0);
    if(!sources.has(file))sources.set(file,input(file));
    let factor=length/span,tempo='';
    ensure(speechRateSupported(factor),'该段配音超出 0.25–4 倍语速范围，请调整剧本时长');
    while(factor>2){tempo+=',atempo=2';factor/=2;}
    while(factor<0.5){tempo+=',atempo=0.5';factor*=2;}
    filters.push('['+sources.get(file)+':a]atrim=start='+sec(offset)+':duration='+sec(length)+',asetpts=PTS-STARTPTS'+tempo+
      ',atempo='+factor+',atrim=duration='+sec(span)+',aresample=48000,volume='+gain+',adelay='+Math.round(start)+':all=1,apad[a'+i+']');
    tracks.push('[a'+i+']');
  });
  filters.push(tracks.join('')+'amix=inputs='+tracks.length+':duration=first,volume='+tracks.length+',alimiter=limit=0.96:attack=1,atrim=start=0.001,asetpts=PTS-STARTPTS[a]');
  return [...args,'-filter_complex',filters.join(';'),...(!audioOnly?['-map','[v]','-r',String(fps),'-fps_mode','cfr','-c:v','libx264','-preset','veryfast','-movflags','+faststart']:[]),
    '-map','[a]','-c:a',audioOnly?'pcm_s16le':'aac','-t',sec(duration),out];
}
export function ffmpeg(bin:string,args:string[],signal?:AbortSignal){
  return new Promise<void>((ok,fail)=>{
    const index=args.indexOf('-filter_complex');
    const script=args.at(-1)!+'.filters';
    if(index>=0&&args[index+1]!.length>8000){
      writeFileSync(script,args[index+1]!,{flag:'wx'});
      args=args.slice();args.splice(index,2,'-filter_complex_script',script);
    }
    const proc=spawn(bin,args,{windowsHide:true,stdio:'ignore',signal:AbortSignal.any([AbortSignal.timeout(1800000),...(signal?[signal]:[])])});
    if(args.includes('-filter_complex_script'))proc.on('close',()=>rmSync(script,{force:true}));
    proc.on('error',()=>fail(new MediaError('无法运行 ffmpeg，请检查声音工坊 ffmpeg 路径或系统 PATH')));
    proc.on('close',code=>code===0?ok():fail(new MediaError('ffmpeg 处理失败，请检查素材编码、磁盘空间和本幕长度')));
  });
}
export function windowAudio(sounds:Sound[],start:number,duration:number){
  return sounds.flatMap(s=>{
    const a=Math.max(start,s.start),b=Math.min(start+duration,s.start+s.duration),rate=s.length/s.duration;
    return b>a?[{...s,start:a-start,duration:b-a,offset:s.offset+(a-s.start)*rate,length:(b-a)*rate}]:[];
  });
}
