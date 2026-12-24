import {createHash} from 'node:crypto';
import type {Asset,ExportReceipt,MediaScope,Take} from '../../packages/core/public/video.ts';
import type {VoiceScore} from '../../packages/core/public/voice-performance.ts';
import type {Scene} from './video-runner.ts';
import type {Visual} from './video-mux.ts';
import type {MediaAssets} from './media-assets.ts';

type Frame=Visual&{assetId:string};
type Options=Pick<ExportReceipt,'automatic'|'format'|'audio'|'duration'|'black'>;
type Stored=Omit<ExportReceipt,'changes'>&{signature:string};
const pendingEdits='配音待发布';

/** Unpublished score edits leave the current mix authorized. Never reuse a
 * baked voice job over a different published mix or a stale visual plan. */
export function isCurrentExport(receipt:ExportReceipt,durationMs:number,mixId?:string){
  return receipt.duration===durationMs&&receipt.changes.every(change=>change===pendingEdits)&&
    (!receipt.audio.mixId||receipt.audio.mixId===mixId)&&(!receipt.audio.jobId||!mixId);
}

// Never persist local filenames or provider prompts in a movie receipt.
export function visualKey(scene:Scene,frames:Frame[]){
  return createHash('sha256').update(JSON.stringify([
    scene.identity,scene.act.revision,[...scene.clips].map(([id,c])=>[id,c.startMs,c.durationMs]),
    frames.map(f=>[f.assetId,f.start,f.duration,f.inMs??0,f.outMs,!!f.fit,!!f.still]),
  ])).digest('hex');
}
function scopeKey(s:MediaScope,scene:Scene){
  const {sessionId,partition,messageId,sourceDigest}=s;
  return JSON.stringify({sessionId,partition,messageId,sourceDigest,identity:scene.identity});
}
export class VideoReceipts{
  constructor(private assets:MediaAssets){
    assets.db.exec('CREATE TABLE IF NOT EXISTS video_exports(id TEXT PRIMARY KEY,scope TEXT NOT NULL,data TEXT NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS exports_scope ON video_exports(scope);'+
      'CREATE TRIGGER IF NOT EXISTS exports_cleanup AFTER DELETE ON assets BEGIN DELETE FROM video_exports WHERE id=OLD.id; END;');
  }
  deleteSession(sessionId:string){
    this.assets.db.prepare("DELETE FROM video_exports WHERE json_extract(scope,'$.sessionId')=?").run(sessionId);
  }
  private score(s:MediaScope,scene:Scene){
    const {sessionId,partition,messageId,revision,sourceDigest}=s;
    const key=JSON.stringify({sessionId,partition,messageId,revision,sourceDigest,identity:scene.identity});
    const row=this.assets.db.prepare('SELECT data FROM voice_score WHERE scope=?').get(key);
    return row?JSON.parse(String(row.data)) as VoiceScore:undefined;
  }
  add(s:MediaScope,scene:Scene,frames:Frame[],takes:Take[],asset:Asset,options:Options):ExportReceipt{
    const score=this.score(s,scene);
    const cuts=[...scene.clips.keys()].flatMap(clip=>{
      const t=takes.find(v=>v.selected&&v.clip===clip);
      return t?.output?[{clip,takeId:t.id,assetId:t.output,inMs:t.inMs??0,outMs:t.outMs,fit:!!t.fit}]:[];
    });
    const signature=visualKey(scene,frames);
    const record={...options,id:asset.id,name:asset.name,version:s.revision,created:Date.now(),
      publishedId:score?.mix?.id,scoreVersion:score?.version,cuts,
      frames:frames.filter(f=>f.still).map(f=>({assetId:f.assetId,start:f.start,duration:f.duration}))};
    this.assets.db.prepare('INSERT INTO video_exports VALUES(?,?,?)')
      .run(asset.id,scopeKey(s,scene),JSON.stringify({...record,signature}));
    return {...record,changes:[]};
  }
  history(s:MediaScope,scene:Scene,assets:Asset[],project:()=>Frame[]):ExportReceipt[]{
    const rows=this.assets.db.prepare('SELECT id,data FROM video_exports WHERE scope=? ORDER BY rowid DESC').all(scopeKey(s,scene));
    if(!rows.length)return [];
    const visible=new Set(assets.map(a=>a.id));
    const current=this.score(s,scene);
    let signature:string|undefined;
    try{signature=visualKey(scene,project());}catch{/* Missing sources must not hide earlier exports. */}
    return rows.filter(row=>visible.has(String(row.id))).map(row=>{
      const {signature:prior,...receipt}=JSON.parse(String(row.data)) as Stored;
      const changes:string[]=[];
      if(receipt.version!==s.revision)changes.push('旧版剧本');
      else{
        if(!signature)changes.push('画面待核对');
        else if(signature!==prior)changes.push('选片、剪辑或静帧已变');
        if((receipt.audio.mixId??receipt.publishedId)!==current?.mix?.id)changes.push('发布音轨已变');
        if(current?.changed||!current?.mix&&current?.lines?.length)changes.push(pendingEdits);
      }
      return {...receipt,changes};
    });
  }
}
