/** Local synthesis only. A preset describes a score or a sound, never a media URL. */
export const filmSounds:{id:string;track:'ambient'|'foley'|'bgm';name:string}[]=[
  {id:'rain',track:'ambient',name:'雨落窗沿'},
  {id:'shore',track:'ambient',name:'海风与潮汐'},
  {id:'steps',track:'foley',name:'脚步 · 两步'},
  {id:'knock',track:'foley',name:'木门 · 叩三声'},
  {id:'lantern',track:'bgm',name:'晚灯 · 柔和琴音'},
  {id:'journey',track:'bgm',name:'启程 · 轻快拨弦'}
];

const rate=24000,tau=2*Math.PI;
const hz=(note:number)=>440*2**((note-69)/12);

export function renderFilmSound(id:string):Uint8Array<ArrayBuffer>{
  if(!filmSounds.some(sound=>sound.id===id))throw new Error('未知的本地声音');
  const duration=id==='steps'?1.1:id==='knock'?1.4:id==='lantern'?12:id==='journey'?10:8;
  const samples=new Float32Array(Math.round(rate*duration));
  let seed=736421;
  function random(){
    seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
    return (seed>>>0)/4294967296;
  }
  // Wrap decays back to the start, so sustained notes and drops survive the seam.
  function event(start:number,length:number,attack:number,decay:number,signal:(t:number)=>number){
    const at=Math.round(start*rate);
    for(let n=0;n<rate*length;n++){
      const t=n/rate;
      const envelope=Math.min(1,t/attack,(length-t)/.04)*Math.exp(-decay*t);
      samples[(at+n)%samples.length]+=signal(t)*envelope;
    }
  }
  function tone(start:number,length:number,freq:number,gain:number,decay:number,attack=.006){
    event(start,length,attack,decay,t=>gain*Math.sin(tau*freq*t));
  }
  if(id==='rain'||id==='shore'){
    const rain=id==='rain';
    for(let i=0;i<samples.length;i++)samples[i]=random()*2-1;
    let low=0,wash=0;
    // Warm the filters with the end of this same noise cycle.
    for(let i=-rate;i<samples.length;i++){
      const noise=samples[i<0?samples.length+i:i]!;
      low+=.045*(noise-low);
      wash+=.55*(noise-wash);
      if(i<0)continue;
      const phase=tau*i/samples.length;
      const swell=.5+.5*Math.sin(phase*2+.48*Math.sin(phase));
      samples[i]=rain?(.38*wash+.09*(noise-wash)+.52*low)*(.75+.2*swell):
        low*(.55+.95*swell)+wash*(.06+.38*swell**3)+.035*Math.sin(phase*898+4*Math.sin(phase*3))*swell;
    }
    if(rain)for(let i=0;i<200;i++){
      const at=random()*duration,pitch=620+random()*2900;
      event(at,.08,.001,72,t=>.16*Math.sin(tau*pitch*t*(1+4*t))+.18*(random()-.5));
    }
  }else if(id==='steps'||id==='knock'){
    const steps=id==='steps';
    for(const at of steps?[.04,.59]:[.035,.31,.66]){
      const pitch=(steps?85:204)*(1+random()*.07);
      tone(at,.3,pitch,.8,steps?27:17,.002);
      tone(at,.23,pitch*2.71,.4,36,.001);
      tone(at,.14,pitch*4.36,.2,53,.001);
      let grit=0;
      event(at,.17,.002,steps?23:86,()=>{grit+=.47*(random()*2-1-grit);return grit;});
      if(steps){
        tone(at+.087,.21,pitch*.82,.37,23);
        event(at+.06,.23,.055,14,()=>{grit+=.21*(random()*2-1-grit);return grit*.8;});
      }
    }
  }else{
    const bright=id==='journey',beat=duration/16;
    const chords=bright?[[50,57,64,66],[47,54,62,69],[43,50,59,66],[45,52,61,71]]:
      [[41,48,57,64],[40,47,55,62],[38,45,53,60],[36,43,52,62]];
    const motif=bright?[2,1,3,2,1,3,2,1]:[1,3,2,3,1,2,3,2];
    chords.forEach((chord,bar)=>{
      const time=bar*4*beat;
      chord.forEach((note,i)=>tone(time,beat*5,hz(note),i===0?.32:.11,.54,.23));
      motif.forEach((index,i)=>{
        const at=time+(i*.5+(i%2?.045:0))*beat;
        const pitch=hz(chord[(index+(bar===2?1:0))%4]!+12);
        const gain=i%2?.22:.37;
        tone(at,1.6,pitch,gain,bright?6:3);
        tone(at,.7,pitch*(bright?2:2.003),gain*.3,8);
        tone(at+.75*beat,.86,pitch,gain*.17,5);
        if(bright&&i%2)event(at,.09,.003,45,()=>(random()-.5)*.12);
      });
    });
  }
  return encode(samples);
}

function encode(samples:Float32Array):Uint8Array<ArrayBuffer>{
  const bytes=new Uint8Array(44+samples.length*2),view=new DataView(bytes.buffer);
  const write=(at:number,s:string)=>{for(let i=0;i<s.length;i++)bytes[at+i]=s.charCodeAt(i);};
  write(0,'RIFF');view.setUint32(4,bytes.length-8,true);write(8,'WAVEfmt ');
  view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
  view.setUint32(24,rate,true);view.setUint32(28,rate*2,true);
  view.setUint16(32,2,true);view.setUint16(34,16,true);
  write(36,'data');view.setUint32(40,bytes.length-44,true);
  let peak=0;
  for(const sample of samples)peak=Math.max(peak,Math.abs(sample));
  const factor=24576/Math.max(.01,peak);
  for(let i=0;i<samples.length;i++)view.setInt16(44+i*2,Math.round(samples[i]!*factor),true);
  return bytes;
}
