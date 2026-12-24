/** A single saved line. No text, model instruction or global binding crosses this boundary. */
export const emotions=['neutral','happy','sad','angry'] as const;
export const deliveries=['normal','gentle','whisper'] as const;
export type Performance={emotion:typeof emotions[number]|null;delivery:typeof deliveries[number]|null;solo:boolean};
export type ScoreLine={beatId:string;jobId:string;startMs:number;rate:number;pauseMs:number;locked:boolean};
export type VoiceMix={id:string;durationMs:number};
export type VoiceScore={version:number;lines:ScoreLine[];mix?:VoiceMix;changed?:boolean;
  reusable?:{revision:number;count:number;locked:number};
  inherited?:{beatId:string;jobId:string;revision:number}[]};
export type Advice=Omit<Performance,'solo'>&{rate:number;pauseMs:number};
export function isPerformance(value:unknown):value is Performance{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const p=value as Performance;
  return Object.keys(p).length===3&&typeof p.solo==='boolean'&&(p.emotion===null||emotions.includes(p.emotion))
    &&(p.delivery===null||deliveries.includes(p.delivery));
}
export function interpretCue(text:string):Advice{
  const cue=text.replace(/(?:不要|不再|并不|没有|避免|别|不)(?:显得|表现得|那么|太)?(?:放慢|缓慢|慢慢|放缓|快速|急促|加快|平静|自然|正常|生气|愤怒|气愤|怒吼|恼怒|哽咽|哭腔|悲伤|难过|伤心|悲痛|哭意|含泪|高兴|兴奋|开心|欢快|喜悦|轻声|低语|耳语|温柔|柔声|轻柔|低声|压低声音|气声|呢喃|(?:稍停|停顿|停下|停留|停)?(?:半拍|一拍)|顿了顿|稍停|停顿|停下|停留|停)/gu,'');
  const emotion=/悲伤|难过|哽咽|哭腔|伤心|悲痛|哭意|含泪|sad/iu.test(cue)?'sad'
    :/愤怒|生气|气愤|怒吼|恼怒|angry/iu.test(cue)?'angry'
    :/开心|高兴|兴奋|欢快|喜悦|happy|excited/iu.test(cue)?'happy'
    :/平静|自然|neutral/iu.test(cue)?'neutral':null;
  const delivery=/耳语|气声|呢喃|低语|whisper/iu.test(cue)?'whisper'
    :/温柔|柔声|轻声|轻柔|压低声音|低声|gentle/iu.test(cue)?'gentle'
    :/正常|自然|normal/iu.test(cue)?'normal':null;
  const exact=cue.match(/(?:停顿|停留|停)\s*(\d+(?:\.\d+)?)\s*(毫秒|ms|秒|s)/iu);
  const pauseMs=exact?Math.min(5000,Math.round(Number(exact[1])*(/^(?:毫秒|ms)$/i.test(exact[2]!)?1:1000))):
    /半拍|稍停|顿了顿/.test(cue)?250:/一拍|停顿/.test(cue)?500:0;
  return {emotion,delivery,pauseMs,rate:/放慢|缓慢|慢慢|放缓/.test(cue)?.9:/快速|急促|加快/.test(cue)?1.15:1};
}
