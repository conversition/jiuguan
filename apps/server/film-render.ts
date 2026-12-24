import {spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {filmDuration,maxFilmClips,maxFilmMs,visualTrack,type FilmClip,type FilmProbe,type FilmProject} from '../../packages/core/public/film.ts';
import {ensure,MediaError} from './media-assets.ts';

type Input=FilmProbe&{file:string;mime:string};
const seconds=(ms:number)=>String(ms/1000);
const demuxers=new Map(Object.entries({
  'audio/wav':'wav','audio/mpeg':'mp3','video/mp4':'mov','video/webm':'matroska',
  'image/png':'png_pipe','image/jpeg':'jpeg_pipe','image/webp':'webp_pipe'
}));

// The caller resolves asset IDs against the current partition. Force the
// corresponding single-file demuxer; never let an uploaded playlist open URLs.
function input(file:string,mime:string,cwd:string){
  const format=demuxers.get(mime);
  ensure(format&&isAbsolute(file)&&!/^[/\\]{2}/.test(file),'请选择受管的本机音画素材');
  const path=relative(cwd,file);
  return ['-threads','1','-protocol_whitelist','file','-f',format,'-i',
    isAbsolute(path)||path.startsWith('-')?file:path];
}

/** Wait for close even on cancellation. The caller may remove the temporary
 * directory as soon as this promise settles, including on Windows. */
async function run(bin:string,cwd:string,args:string[],signal:AbortSignal|undefined,timeout:number,
  failure:string,onTime?:(ms:number)=>void):Promise<string>{
  const stop=AbortSignal.any([AbortSignal.timeout(timeout),...(signal?[signal]:[])]);
  stop.throwIfAborted();
  return new Promise((ok,fail)=>{
    const child=spawn(bin,['-nostdin','-hide_banner','-nostats','-abort_on','empty_output','-n',...args],{
      cwd,windowsHide:true,stdio:['ignore','pipe','pipe'],signal:stop,
    });
    let failed=false,log='',pending='';
    child.stderr.setEncoding('utf8').on('data',(part:string)=>{if(log.length<131072)log+=part;});
    child.stdout.setEncoding('utf8').on('data',(part:string)=>{
      if(!onTime)return;
      const lines=(pending+part).split('\n');
      pending=lines.pop()!;
      for(const line of lines){
        const match=/^out_time_us=(\d+)\s*$/.exec(line);
        if(match&&!failed){
          try{onTime(Math.floor(Number(match[1])/1000));}
          catch{failed=true;child.kill();}
        }
      }
    });
    child.once('error',()=>{failed=true;});
    child.once('close',code=>{
      if(signal?.aborted)return fail(new MediaError('多轨制作已取消'));
      if(stop.aborted)return fail(new MediaError('多轨处理超时，请检查素材或缩短导出范围'));
      if(failed)return fail(new MediaError('无法启动 FFmpeg，请检查本机配置'));
      if(code!==0)return fail(new MediaError(failure));
      ok(log);
    });
  });
}

export async function probeFilmSource(bin:string,file:string,mime:string,signal?:AbortSignal):Promise<FilmProbe>{
  const cwd=dirname(file),image=mime.startsWith('image/'),audio=mime.startsWith('audio/');
  const error='无法读取素材，请检查格式和音画轨道';
  const log=await run(bin,cwd,[
    ...input(file,mime,cwd),'-map',audio?'0:a:0':'0:V:0',audio?'-frames:a':'-frames:v','1','-f','null','-'
  ],signal,15000,error);
  // The bundled imageio_ffmpeg may ship without ffprobe. Match only input
  // stream declarations, not arbitrary tags or cover art in audio files.
  const info=log.split(/^Stream mapping:/m)[0]!;
  const duration=/^  Duration: (\d+):(\d+):([\d.]+)/m.exec(info);
  const durationMs=image||!duration?0:Math.round((Number(duration[1])*3600+Number(duration[2])*60+Number(duration[3]))*1000);
  const hasVideo=!audio&&/^  Stream #0:\d+[^:\r\n]*: Video:/m.test(info);
  const hasAudio=!image&&/^  Stream #0:\d+[^:\r\n]*: Audio:/m.test(info);
  ensure((image||durationMs>0)&&(audio?hasAudio:hasVideo),error);
  return {durationMs,hasAudio,hasVideo};
}

function fades(c:FilmClip,video:boolean){
  const filter=video?',fade=':',afade=',alpha=video?':alpha=1':'';
  return (c.fadeInMs?filter+'t=in:d='+seconds(c.fadeInMs)+alpha:'')+
    (c.fadeOutMs?filter+'t=out:st='+seconds(c.durationMs-c.fadeOutMs)+':d='+seconds(c.fadeOutMs)+alpha:'');
}

export async function renderFilm(bin:string,project:FilmProject,sources:Map<string,Input>,output:string,
  signal:AbortSignal,progress:(ms:number)=>void):Promise<void>{
  signal.throwIfAborted();
  const duration=filmDuration(project);
  const {height:short,ratio,fps}=project.format;
  ensure(duration>0&&duration<=maxFilmMs&&project.clips.length<=maxFilmClips,'请检查多轨片段数量和时长');
  ensure([720,1080].includes(short)&&[24,25,30].includes(fps),'请检查成片规格');
  const width=ratio==='16:9'?short*16/9:short,height=ratio==='9:16'?short*16/9:short;
  const size=width+'x'+height;
  const frame=(ms:number)=>Math.ceil(ms*fps/1000);
  const cwd=dirname(resolve(output));
  const temp=await mkdtemp(join(cwd,'film-fx-'));
  const error='多轨合成失败，请核对素材编码、剩余磁盘空间和成片规格';
  try{
    const args=['-loglevel','error','-progress','pipe:1','-filter_complex_threads','2'];
    const graph:string[]=[],sounds=['[silence]'];
    const inputs=new Map<FilmClip,number>();
    for(const c of project.clips){
      const group=project.tracks[c.track];
      const src=sources.get(c.assetId);
      const visual=visualTrack(c.track);
      ensure(src&&group&&(visual?src.hasVideo&&!c.loop:src.hasAudio),'素材缺少所需轨道');
      // The graph contains only server constants and numeric literals.
      ensure([c.startMs,c.durationMs,c.inMs,c.fadeInMs,c.fadeOutMs].every(v=>Number.isSafeInteger(v)&&v>=0)&&
        c.durationMs>=(src.mime.startsWith('image/')?1:100)&&c.fadeInMs+c.fadeOutMs<=c.durationMs&&
        [c.x,c.y,c.scale,c.opacity].every(v=>Number.isFinite(v)&&v>=0&&v<=1)&&c.scale>=0.1&&
        [c.gain,group.gain].every(v=>Number.isFinite(v)&&v>=0&&v<=2),'请检查片段时长、位置和音量');
      if(group.muted)continue;
      // A sub-frame still can contain no output sample. Do not stretch it
      // to a full frame or feed an empty trim into concat.
      if(visual&&frame(c.startMs)===frame(c.startMs+c.durationMs))continue;
      const audible=src.hasAudio&&!c.muted&&group.gain>0&&c.gain>0;
      if(!visual&&!audible)continue;
      const i=inputs.size;
      inputs.set(c,i);
      const repeat=c.loop&&c.durationMs>src.durationMs-c.inMs;
      // -stream_loop seeks back to byte zero and would reintroduce a trimmed
      // intro. Loop the cropped audio, spooling long tails to disk so a long
      // BGM never has to sit in an unbounded in-memory aloop buffer.
      let loop='',file=src.file,mime=src.mime,offset=c.inMs;
      if(repeat&&offset&&src.durationMs-offset>15000){
        file=join(temp,'tail-'+i+'.wav');mime='audio/wav';
        await run(bin,cwd,['-loglevel','error','-ss',seconds(offset),...input(src.file,src.mime,cwd),
          '-map','0:a:0','-ar','48000','-ac','2','-c:a','pcm_s16le','-map_metadata','-1',
          '-t',seconds(c.durationMs),file],signal,300000,error);
        offset=0;
      }
      // Only loop while the output still needs samples. Keep this input
      // bounded even if a malformed source has headers but no audio packets.
      if(repeat&&!offset)args.push('-stream_loop','-1','-t',seconds(c.durationMs+100));
      if(repeat&&offset)loop=',aloop=loop=-1:size=720000';
      if(offset)args.push('-ss',seconds(offset));
      if(!visual)args.push('-vn');
      if(!audible)args.push('-an');
      args.push(...input(file,mime,cwd));
      if(audible){
        const label='[a'+i+']';
        graph.push('['+i+':a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo'+loop+
          ',atrim=end_sample='+c.durationMs*48+',asetpts=N/SR/TB,volume='+c.gain*group.gain+fades(c,false)+
          ',adelay='+c.startMs+':all=1'+label);
        sounds.push(label);
      }
    }

    // Quantize absolute boundaries, not individual lengths. Appending many
    // non-frame-aligned acts must not accumulate a drift from the sound bed.
    const frames=frame(duration);
    graph.push('color=black:s='+size+':r='+fps+',trim=end_frame='+frames+'[canvas]');
    let canvas='[canvas]';
    for(const track of ['picture','overlay'] as const){
      const clips=project.clips.filter(c=>c.track===track&&inputs.has(c)).sort((a,b)=>a.startMs-b.startMs);
      if(!clips.length)continue;
      const pieces:string[]=[];
      let cursor=0;
      function gap(count:number){
        if(!count)return;
        const tag='['+track+pieces.length+']';
        graph.push('color=black@0:s='+size+':r='+fps+',format=yuva420p,trim=end_frame='+count+tag);
        pieces.push(tag);
      }
      for(const c of clips){
        const start=frame(c.startMs),end=frame(c.startMs+c.durationMs);
        ensure(start>=cursor,'同一画面轨的片段不能重叠');
        gap(start-cursor);
        const boxW=2*Math.round(width*c.scale/2),boxH=2*Math.round(height*c.scale/2);
        const left=Math.round((width-boxW)*c.x),top=Math.round((height-boxH)*c.y);
        const tag='['+track+pieces.length+']';
        graph.push('['+inputs.get(c)+':V:0]setpts=PTS-STARTPTS,fps='+fps+':round=up'+
          ',scale='+boxW+':'+boxH+':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,format=yuva420p'+
          ',pad='+width+':'+height+':'+left+'+('+boxW+'-iw)/2:'+top+'+('+boxH+'-ih)/2:color=black@0'+
          ',tpad=stop_mode=clone:stop=-1,trim=end_frame='+(end-start)+',setpts=N/('+fps+'*TB)'+
          (c.opacity===1?'':',lut=a=val*'+c.opacity)+fades(c,true)+tag);
        pieces.push(tag);cursor=end;
      }
      gap(frames-cursor);
      graph.push(pieces.join('')+'concat=n='+pieces.length+':v=1:a=0,setpts=N/('+fps+'*TB)['+track+']');
      graph.push(canvas+'['+track+']overlay=shortest=1:alpha=straight['+track+'out]');
      canvas='['+track+'out]';
    }
    graph.push('anullsrc=r=48000:cl=stereo,atrim=end_sample='+duration*48+'[silence]');
    graph.push(sounds.join('')+'amix=inputs='+sounds.length+':duration=first:normalize=0,'+
      'alimiter=limit=0.96:attack=2:release=60:latency=1:level=0[aout]');
    const script=join(temp,'filters.txt');
    await writeFile(script,graph.join(';\n'),{flag:'wx'});
    args.push('-filter_complex_script',script,'-map',canvas,'-map','[aout]','-map_metadata','-1','-map_chapters','-1',
      '-c:v','libx264','-threads','2','-preset','veryfast','-pix_fmt','yuv420p','-r',String(fps),'-fps_mode','cfr',
      '-c:a','aac','-b:a','192k','-movflags','+faststart','-t',seconds(duration),resolve(output));
    ensure(process.platform!=='win32'||args.join(' ').length<31000,'素材路径过长，请分批合成');
    let last=0;
    await run(bin,cwd,args,signal,Math.max(1800000,duration*3),error,ms=>{
      const next=Math.min(ms,duration-1);
      if(next>last){last=next;progress(next);}
    });
    progress(duration);
  }finally{
    await rm(temp,{recursive:true,force:true,maxRetries:3});
  }
}
