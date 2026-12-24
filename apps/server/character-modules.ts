import { randomUUID } from 'node:crypto';
import type { ChatSession } from '../../packages/session/public/session.ts';
import { stripNonNarrativeBlocks } from '../../packages/core/public/regex.ts';

type Fields = Record<string, unknown>;
const str = (v:unknown) => typeof v==='string' ? v.trim() : '';
const prose = (v:unknown) => Array.isArray(v) ? v.map(str).filter(Boolean).join('\n') : str(v);
const words = (v:unknown) => [...new Set((Array.isArray(v)?v:str(v).split(/[,，、|]/)).map(str).filter(Boolean))];

function extractBalancedObject(raw:string): Fields {
  const clean=stripNonNarrativeBlocks(raw);
  const text=/```(?:json)?\s*([\s\S]*?)```/i.exec(clean)?.[1] ?? clean;
  for(let start=text.indexOf('{');start>=0;start=text.indexOf('{',start+1)){
    let depth=0, quoted=false;
    for(let i=start;i<text.length;i++){
      if(quoted && text[i]==='\\'){i++;continue;}
      if(text[i]==='"') quoted=!quoted;
      if(quoted) continue;
      if(text[i]==='{') depth++;
      if(text[i]==='}' && --depth===0){
        const block=text.slice(start,i+1);
        try {return JSON.parse(block);} catch {
          try {return JSON.parse(block.replace(/,\s*([}\]])/g,'$1'));} catch {break;}
        }
      }
    }
  }
  throw Error('未找到角色设定');
}

function fields(id:string, data:Fields, prev?:ReturnTypeShape) {
  const name=str(data.name)||prev?.name||'未命名角色';
  const aliases=words(data.aliases??prev?.aliases);
  const visualTraits=Array.isArray(data.visualTraits)?words(data.visualTraits).join(', '):str(data.visualTraits??prev?.visualTraits);
  const supplied=Array.isArray(data.entries) ? data.entries : data.entries ? [data.entries] : [];
  const source:Fields[]=supplied.length ? supplied.map(item=>typeof item==='string'?{content:item}:item)
    : prev?.entries.length ? prev.entries.map((item,i)=>({...item,
      content:(i===0?data.description:i===1?data.relationship??data.scenario:undefined)??item.content}))
    : [{comment:'核心档案',content:data.description},{comment:'关系与现状',content:data.relationship??data.scenario}];
  const entries=source.map((item,i)=>{
    if(!item || typeof item!=='object' || Array.isArray(item)) throw Error('无效词条');
    const prior=prev?.entries[i];
    const e:Fields={...prior,...item};
    const keys=words(item.keys??item.key??prior?.keys??[name,...aliases]);
    const defaults=prev?[prev.name,...prev.aliases]:[];
    const automatic=!keys.length || JSON.stringify(keys)===JSON.stringify(defaults);
    const role=e.jiuguanRole==='seasoning'?'seasoning':'story-sovereign';
    return {uid:'mod_'+id+'_'+i,comment:str(e.comment)||name+' · '+(i?'关系与现状':'核心档案'),
      keys:automatic?[name,...aliases]:keys,content:prose(e.content),constant:e.constant===true||e.constant===1||/^(true|1)$/i.test(str(e.constant)),
      jiuguanRole:role, extensions:{jiuguanModuleId:id,jiuguanRole:role}};
  });
  return {name,aliases,visualTraits,voiceHint:str(data.voiceHint??prev?.voiceHint),voiceId:str(data.voiceId??prev?.voiceId),entries};
}
type ReturnTypeShape={name:string;aliases:string[];visualTraits:string;voiceHint:string;voiceId:string;entries:Fields[]};
type Module=ReturnType<typeof fields> & {moduleId:string;sessionId:string;partition:string;enabled:boolean;
  status:'draft'|'ready'|'generating'|'error'; error?:string; revision:string; instruction:string};
const running=new WeakMap<ChatSession,Map<string,AbortController>>();

export function workshop(session:ChatSession, sessionId:string) {
  if(session.getSessionId()!==sessionId) throw Error('会话不匹配');
  const partition=session.getContentMode();
  const {db}=session.getMemory().mem;
  const jobs=running.get(session)??new Map<string,AbortController>();
  running.set(session,jobs);
  db.exec('CREATE TABLE IF NOT EXISTS character_modules (partition TEXT, id TEXT, payload TEXT NOT NULL, PRIMARY KEY(partition,id))');
  const scope="partition=? AND json_extract(payload,'$.partition')=partition AND json_extract(payload,'$.sessionId')=? AND json_extract(payload,'$.moduleId')=id";
  function save(m:Module) {
    if(session.getContentMode()!==partition || m.partition!==partition || m.sessionId!==sessionId) throw Error('会话不匹配');
    const next={...m,revision:randomUUID()};
    const payload=JSON.stringify(next);
    if(m.revision){
      const result=db.prepare(`UPDATE character_modules SET payload=? WHERE ${scope} AND id=? AND json_extract(payload,'$.revision')=?`)
        .run(payload,partition,sessionId,m.moduleId,m.revision);
      if(!result.changes) throw Error('角色已更新');
    }else db.prepare('INSERT INTO character_modules(partition,id,payload) VALUES(?,?,?)').run(partition,m.moduleId,payload);
    return next;
  }
  function list(){
    return db.prepare(`SELECT payload FROM character_modules WHERE ${scope} ORDER BY rowid DESC`).all(partition,sessionId).map(row=>{
      const m=JSON.parse(String(row.payload)) as Module;
      if(m.status==='generating' && !jobs.has(m.revision)) {
        m.status='error';
        m.error='生成已中断，可继续修改';
      }
      return m;
    });
  }
  function cancel(m:Module){
    const next=save({...m,status:'draft',error:undefined});
    jobs.get(m.revision)?.abort();
    return next;
  }
  function update(old:Module, patch:Fields){
    const m:Module={...old,...fields(old.moduleId,patch,old),status:'ready',error:undefined,
      enabled:typeof patch.enabled==='boolean'?patch.enabled:old.enabled};
    if(!old.enabled && !m.enabled && patch.enabled!==false) return save(m);
    if(m.enabled && !m.entries.some(e=>e.content)) throw Error('请先填写角色正文');
    const id=m.moduleId;
    const entries=m.entries.map((e,i)=>({...e,enabled:m.enabled,comment:e.comment.includes(m.name)?e.comment:m.name+" · "+e.comment,
      keys:i?e.keys:words([m.name,...m.aliases,...e.keys])}));
    let saved:Module;
    session.syncCharacterModule(id,entries,()=>{
      const cols=db.prepare('PRAGMA table_info(character_registry)').all().map(c=>c.name);
      if(!cols.includes('active')) db.exec('ALTER TABLE character_registry ADD COLUMN active INTEGER DEFAULT 1');
      if(!cols.includes('visual_traits')) db.exec("ALTER TABLE character_registry ADD COLUMN visual_traits TEXT DEFAULT ''");
      db.prepare("INSERT INTO character_registry(session_key,character_id,name,kind,active,visual_traits) VALUES(?,?,?,'npc',?,?) ON CONFLICT(session_key,character_id) DO UPDATE SET name=excluded.name,active=excluded.active,visual_traits=excluded.visual_traits")
        .run(sessionId,id,m.name,+m.enabled,m.visualTraits);
      db.prepare('DELETE FROM character_alias WHERE session_key=? AND character_id=?').run(sessionId,id);
      if(m.enabled) for(const alias of m.aliases) db.prepare('INSERT INTO character_alias(session_key,character_id,alias) VALUES(?,?,?)').run(sessionId,id,alias);
      saved=save(m);
    });
    return saved!;
  }
  function generate(input:Fields, old:Module|undefined, complete:(prompt:string,signal:AbortSignal)=>Promise<string>, current:()=>boolean,
    apply:(work:()=>Module)=>Module){
    const instruction=str(input.instruction??input.prompt);
    const moduleId=old?.moduleId??randomUUID();
    const initial:Module={...(old??{...fields(moduleId,input),sessionId,moduleId,partition,enabled:false}),
      instruction,status:instruction?'generating':'draft',revision:old?.revision??'',error:undefined};
    if(!instruction) {
      if(old) throw Error('请填写修改要求');
      return save(initial);
    }
    const epoch=session.getHistoryEpoch();
    const recent=input.includeRecentTurns===true ? session.characterLearningMessages({
      expectedEpoch:epoch,throughRound:session.getMemory().round,limit:6,contentMode:partition,
    }).slice(-6).map(t=>t.text.slice(-1600)) : [];
    const context={instruction,previous:old,recent,
      visual:old?session.getVisualRows().find(v=>v.characterId===old.moduleId)?.cells:undefined,
      books:words(input.worldbooks).slice(0,4).map(book=>session.moduleReference(book))};
    const m=save(initial);
    const token=m.revision;
    const controller=new AbortController();
    jobs.set(token,controller);
    const timeout=setTimeout(()=>controller.abort(),180000);
    timeout.unref();
    const live=()=>current() && session.getContentMode()===partition &&
      !!db.prepare(`SELECT 1 FROM character_modules WHERE ${scope} AND id=? AND json_extract(payload,'$.revision')=?`)
        .get(partition,sessionId,moduleId,token);
    void (async()=>{
      try {
        const aborted=new Promise<never>((_,reject)=>controller.signal.addEventListener('abort',()=>reject(Error('已取消')),{once:true}));
        const raw=await Promise.race([complete(JSON.stringify(context),controller.signal),aborted]);
        if(!live()) return;
        if(recent.length && epoch!==session.getHistoryEpoch()) throw Error('参考对话已变更');
        const data=extractBalancedObject(raw);
        // The model may propose content, never activation or deactivation.
        delete data.enabled;
        if(!Object.keys(data).some(k=>['name','aliases','visualTraits','voiceId','voiceHint','entries','description','relationship','scenario'].includes(k))
          || !fields(moduleId,data,m).entries.some(e=>e.content)) throw Error('角色设定不完整');
        if(m.enabled) apply(()=>update(m,data));
        else update(m,data);
      } catch {
        try {
          if(live()) save({...m,status:'error',error:'生成未完成，原稿已保留。请检查模型连接或稍后重试。'});
        } catch { /* Closed or superseded session. list() recovers interrupted jobs. */ }
      } finally {
        clearTimeout(timeout);
        jobs.delete(token);
      }
    })();
    return m;
  }
  return {list,update,generate,cancel};
}

export const modulePrompt='根据 instruction 创作或修订完整角色，previous 是原稿，其余素材仅作参考。返回 JSON 对象，含 name、aliases 字符串数组、visualTraits 英文外貌标签、voiceHint、voiceId、entries。给出核心档案、关系与现状、可选场景钩子等 2–4 条独立条目，每条含 comment、keys 字符串数组、content、constant 布尔值、jiuguanRole（默认 story-sovereign，可选 seasoning）。保留未要求修改的内容。';

export function moduleCard(m:Module){
  return {spec:'chara_card_v3',spec_version:'3.0',name:m.name,description:m.entries[0]?.content??'',data:{name:m.name,description:m.entries[0]?.content??'',
    personality:'',scenario:'',first_mes:'',mes_example:'',creator_notes:'',system_prompt:'',post_history_instructions:'',
    alternate_greetings:[],group_only_greetings:[],tags:[],creator:'',character_version:'1.0',
    extensions:{jiuguanMedia:{visualTraits:m.visualTraits,voiceId:m.voiceId,voiceHint:m.voiceHint},aliases:m.aliases},
    character_book:{name:m.name,extensions:{jiuguanRole:'story-sovereign'},entries:m.entries.map((e,id)=>({...e,id,uid:id,key:e.keys,enabled:true,insertion_order:100+id}))}}};
}
