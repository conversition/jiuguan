import {execFileSync} from 'node:child_process';
import {request as connectProxy} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {connect as tlsConnect} from 'node:tls';
import {DatabaseSync} from 'node:sqlite';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

type Kind='character'|'feature'|'all';
type Tag={tag:string;category:0|4;translation:string;postCount:number};
type Entry=Tag & {names:string[]};
const key=(value:string)=>value.normalize('NFKC').toLowerCase().replace(/\\([()])/gu,'$1').trim().replace(/[\s_]+/gu,'_');
const valid=(tag:string)=>/^[a-z0-9][a-z0-9_.'!:+()&~%\-]{0,127}$/iu.test(tag);

function location(root?:string){
  return configuredLocation(root);
}
function configuredLocation(root?:string):string|undefined {
  if(root===undefined)try{
    const config=resolve('art-library/config.json');
    if(!file(config,1024*1024))return;
    root=JSON.parse(readFileSync(config,'utf8')).comfyRoot;
  }catch{return;}
  if(typeof root==='string'&&isAbsolute(root)&&!root.includes('\0')&&
    (process.platform!=='win32'||/^[a-z]:[\\/][^:]*$/i.test(root))&&!/^[/\\]{2}|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(root))
    return join(root,'custom_nodes');
}
function file(path:string,limit:number){
  try{
    // Reject junctions before traversing them, including a redirected comfyRoot.
    const dirs:string[]=[];
    for(let d=dirname(path);dirname(d)!==d;d=dirname(d))dirs.unshift(d);
    for(const d of dirs){
      const stat=lstatSync(d);
      if(!stat.isDirectory()||stat.isSymbolicLink())return;
    }
    const info=lstatSync(path,{bigint:true});
    if(info.isFile()&&info.nlink===1n&&info.size<=limit&&!relative(path,realpathSync.native(path)))
      return [info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
  }catch{/* optional */}
  return undefined;
}
// The two local dictionaries use quoted commas and doubled double quotes.
function csv(line:string){
  if(line.length>4096)return [];
  const values:string[]=[];
  let quoted=false,field='';
  for(let i=0;i<line.length;i++){
    if(line[i]==='"'){
      if(quoted&&line[i+1]==='"'){field+='"';i++;}
      else {
        if(quoted?!/^\s*(?:,|$)/.test(line.slice(i+1)):!!field.trim())return [];
        quoted=!quoted;
      }
    }else if(!quoted&&line[i]===','){values.push(field.trim());field='';}
    else field+=line[i];
  }
  return quoted?[]:[...values,field.trim()];
}
const variants:Record<string,string>={豊:'丰',豐:'丰',櫻:'樱',桜:'樱',穂:'穗',澤:'泽',沢:'泽',華:'华',夢:'梦',葉:'叶',愛:'爱',綾:'绫',緒:'绪',龍:'龙',風:'风',鈴:'铃',園:'园',宮:'宫',藍:'蓝',優:'优',麗:'丽',亞:'亚',亜:'亚',靜:'静',繪:'绘',絵:'绘',島:'岛',東:'东',雲:'云',長:'长',樂:'乐',楽:'乐'};
const searchKey=(text:string)=>key(text).replace(/\p{Script=Han}/gu,c=>variants[c]??c);
type Preset={tag:string;name?:string;zh?:string;work?:string;pop?:number;hair?:string;eyes?:string;tags?:string[]};
type Outfit={verified?:boolean;tags?:string[]};
type Library={
  stamp:string;
  characters:Map<string,Preset>;
  outfits:Record<string,{list?:Outfit[]}>;
  styles:Record<string,{hair_len?:string;hair_curl?:string;hair_tie?:string}>;
  feats:Record<string,{extras?:string[];set?:Record<string,string>}>;
};
let library:Library|undefined;
function presets(dir:string):Library{
  const bases=['Comfyui-Anima-Wardrobe-V6/presets','Comfyui-K2-Editorial/presets/anima'];
  const files=['anima_v4_characters','character_outfits','char_hair_style','char_feat'].map(name=>
    bases.map(base=>join(dir,base,name+'.json')).map(path=>({path,time:file(path,64*1024*1024)})));
  const stamp=JSON.stringify(files);
  if(library?.stamp===stamp)return library;
  const [catalog,outfits,styles,features]=files.map((paths,index)=>{
    for(const {path,time} of paths){
      if(!time)continue;
      try{
        const data=JSON.parse(readFileSync(path,'utf8'));
        if(data&&typeof data==='object'&&(index||Array.isArray(data.characters)))return data;
      }catch{/* Try the mirror during plugin updates. */}
    }
    return {};
  });
  const characters=new Map<string,Preset>();
  for(const row of catalog.characters??[]){
    if(typeof row?.tag==='string')characters.set(key(row.tag),row);
  }
  return library={stamp,characters,outfits:outfits.outfits??outfits,styles:styles.styles??styles,feats:features.feats??features};
}

let cache:{stamp:string;entries:Map<string,Entry>}|undefined;
function dictionary(dir:string){
  const gallery=join(dir,'ComfyUI-Danbooru-Gallery/py/danbooru_gallery/zh_cn');
  const files=[join(gallery,'wai_characters.csv'),join(gallery,'all_tags_cn.json'),join(dir,'ComfyUI-DanbooruSearcher/origin_database/tags_enhanced.csv')];
  const times=files.map(f=>file(f,16*1024*1024));
  const lib=presets(dir);
  const stamp=JSON.stringify([dir,times,lib.stamp]);
  if(cache?.stamp===stamp)return cache.entries;
  const entries=new Map<string,Entry>();
  function add(raw:string,category:0|4,label:string,postCount=0){
    const tag=key(raw);
    if(!valid(tag)||!label.trim()||label.length>256||/[\x00-\x1f\uFFFD]/.test(label))return;
    if(!Number.isSafeInteger(postCount)||postCount<0)postCount=0;
    const row=entries.get(tag)??{tag,category,translation:label,postCount,names:[] as string[]};
    if(category===4)row.category=4;
    row.postCount=Math.max(row.postCount,postCount);
    if(row.names.length<32)row.names.push(searchKey(label.split(/[,，;；]/u)[0]!));
    entries.set(tag,row);
  }
  files.forEach((path,i)=>{
    if(times[i]===undefined)return;
    try{
      const data=new TextDecoder(i===2?'gb18030':'utf-8').decode(readFileSync(path));
      if(i===1){
        const parsed:unknown=JSON.parse(data);
        if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return;
        for(const [tag,name] of Object.entries(parsed))if(typeof name==='string')add(tag,0,name);
      }else for(const line of data.split(/\r?\n/)){
        const [a,b,,count,c]=csv(line);
        if(!a||!b)continue;
        if(!i&&![a,b].some(f=>/^(?:name|tag|原名|中文名|英文名)$/i.test(f)))add(b,4,a);
        else if(c==='0'||c==='4')add(a,c==='4'?4:0,b,Number(count)||0);
      }
    }catch{/* One stale dictionary should not disable other sources. */}
  });
  for(const [tag,row] of lib.characters){
    for(const label of [row.zh||row.name||tag,row.name,row.work]){
      if(typeof label==='string')add(tag,4,label,Number(row.pop));
    }
  }
  cache={stamp,entries};
  return entries;
}

function lookup(q:string,kind:Kind,limit:number,root?:string,exact=false){
  if(q.length>128||/[\x00-\x1f]/.test(q))return [];
  const query=searchKey(q),dir=location(root);
  if(!dir||!/[\p{L}\p{N}]/u.test(query)||query.length>128||/[<>\x00-\x1f]/u.test(query))return [];
  const entries=dictionary(dir);
  const matches=new Map<string,{item:Tag;rank:number}>();
  const accept=(row:Entry)=>{
    if(kind!=='all'&&row.category!==(kind==='character'?4:0))return;
    let rank=row.tag===query?0:5;
    if(rank>4&&!exact&&row.translation.includes(query))rank=4;
    for(const name of [row.tag,...row.names]){
      if(name===query)rank=Math.min(rank,1);
      else if(name.startsWith(query+'_(')||name.startsWith(query+'('))rank=Math.min(rank,row.tag.includes('_(')?2:1);
      else if(!exact&&name.startsWith(query))rank=Math.min(rank,3);
      else if(!exact&&name.includes(query))rank=Math.min(rank,4);
    }
    if(rank<5){
      const {tag,translation,category,postCount}=row;
      matches.set(tag,{item:{tag,translation,category,postCount},rank});
    }
  };
  const chinese=/\p{Script=Han}/u.test(query);
  if(exact&&!chinese){
    const row=entries.get(query);
    if(row)accept(row);
  }else for(const row of entries.values())accept(row);
  const path=join(dir,'ComfyUI-Danbooru-Gallery/py/shared/data/tags_cache.db');
  let db:DatabaseSync|undefined;
  try{
    if(file(path,512*1024*1024)!==undefined){
      // immutable avoids creating -wal/-shm files beside a live plugin database.
      db=new DatabaseSync(pathToFileURL(path).href+'?immutable=1',{readOnly:true});
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=0');
      if(!db.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND name='hot_tags' AND type='table'").get())
        throw Error('invalid-catalog');
      const fields=new Set(db.prepare('PRAGMA table_info(hot_tags)').all().map(r=>r.name));
      const columns=['translation_cn','aliases','post_count'].map(f=>fields.has(f)?f:'NULL AS '+f);
      const sql='SELECT tag,category,'+columns.join(',')+' FROM hot_tags WHERE category IN (0,4) AND typeof(tag)=\'text\' AND length(tag)<=128 AND ';
      const read=(conditions:string,args:string[])=>{
        for(const row of db!.prepare(sql+'('+conditions+')').iterate(...args)){
          const tag=key(String(row.tag));
          if(!valid(tag))continue;
          const extra=entries.get(tag);
          const translation=String(row.translation_cn||extra?.translation||'').slice(0,256);
          const names=[...extra?.names??[],searchKey(translation)];
          if(typeof row.aliases==='string'&&row.aliases.length<=8192){
            try{
              const aliases=JSON.parse(row.aliases);
              if(Array.isArray(aliases))names.push(...aliases.slice(0,64).filter(a=>typeof a==='string').map(searchKey));
            }catch{names.push(...row.aliases.split(/[,，;；]/u,64).map(searchKey));}
          }
          matches.delete(tag);
          accept({tag,category:row.category===4||extra?.category===4?4:0,postCount:typeof row.post_count==='number'&&Number.isSafeInteger(row.post_count)&&row.post_count>=0?row.post_count:0,translation,names});
        }
      };
      if(exact&&!chinese)read('tag=?',[query]);
      else{
        // Prefix search for Latin tokens. Chinese and punctuation require literal
        // substring matching because unicode61 keeps an entire Han run together.
        let prefixed=false;
        if(/^[a-z0-9]+(?:_[a-z0-9]+)*$/i.test(query)){
          try{
            read('rowid IN (SELECT rowid FROM hot_tags_fts WHERE hot_tags_fts MATCH ? LIMIT 2048) OR tag=?',
              ['"'+query.replaceAll('_',' ')+'"*',query]);
            prefixed=matches.size>=limit;
          }catch{/* older databases lack FTS */}
        }
        if(!prefixed){
          const cols=['tag','translation_cn','aliases'].filter(f=>fields.has(f));
          read('('+cols.map(c=>'instr(lower('+c+'),?)>0').join(' OR ')+')',cols.map(()=>query));
        }
      }
    }
  }catch{/* Local Gallery is optional. */}
  finally{db?.close();}
  return [...matches.values()].sort((a,b)=>a.rank-b.rank||b.item.postCount-a.item.postCount||a.item.tag.localeCompare(b.item.tag));
}
export function searchDanbooru(q:string,kind:Kind='all',limit=20,root?:string){
  const n=Math.max(1,Math.min(50,Math.floor(limit)||20));
  return lookup(q,kind,n,root).slice(0,n).map(m=>m.item);
}
// The same cast is resolved repeatedly across the shots of a sequence.
const exactResults=new Map<string,string|undefined>();
let exactStamp='';
export function exactCharacterTag(query:string,root?:string){
  if(query.length>128||/[\x00-\x1f]/.test(query))return;
  const dir=location(root),normalized=searchKey(query);
  if(!dir||!normalized||normalized.length>128)return;
  dictionary(dir);
  const stamp=cache!.stamp+':'+file(join(dir,'ComfyUI-Danbooru-Gallery/py/shared/data/tags_cache.db'),512*1024*1024);
  if(stamp!==exactStamp||exactResults.size>=512){
    exactResults.clear();
    exactStamp=stamp;
  }
  if(exactResults.has(normalized))return exactResults.get(normalized);
  const [best,next]=lookup(query,'character',2,root,true);
  // Ambiguous translated names and skin variants require user selection.
  const result=best&&best.rank!==next?.rank&&(/\p{Script=Han}/u.test(query)||best.rank===0)
    ?best.item.tag.replaceAll('_',' ').replace(/[()]/g,'\\$&'):undefined;
  exactResults.set(normalized,result);
  return result;
}

export function parseProxyUrl(value:string){
  const parts=value.trim().split(';');
  const raw=(parts.find(v=>/^https=/i.test(v.trim()))??parts.find(v=>/^http=/i.test(v.trim()))??parts[0]!)
    .trim().replace(/^https?=/i,'');
  if(!raw)return;
  const url=new URL(raw.includes('://')?raw:'http://'+raw);
  if(!['http:','https:'].includes(url.protocol))throw Error('Unsupported proxy');
  return url;
}
let windowsProxy:{until:number;value:string}|undefined;
export function resolveProxyUrl(){
  const env=process.env;
  const value=env.HTTPS_PROXY||env.https_proxy||env.HTTP_PROXY||env.http_proxy||env.ALL_PROXY;
  if(value)return parseProxyUrl(value);
  if(process.platform!=='win32')return;
  if(!windowsProxy||Date.now()>=windowsProxy.until){
    let server='';
    try{
      const data=execFileSync('reg.exe',['query',String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`],
        {encoding:'utf8',windowsHide:true,timeout:1000,stdio:['ignore','pipe','ignore']});
      if(/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(data))server=data.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1]??'';
    }catch{/* No system proxy. */}
    windowsProxy={until:Date.now()+30000,value:server};
  }
  return parseProxyUrl(windowsProxy.value);
}

async function httpGetJson(url:URL,headers:Record<string,string>,signal:AbortSignal,fetcher?:typeof fetch){
  const proxy=fetcher?undefined:resolveProxyUrl();
  if(!proxy)return (fetcher??fetch)(url.href,{headers,signal});
  return new Promise<Response>((resolve,reject)=>{
    const target=url.hostname+':443';
    const proxyHeaders:Record<string,string>={Host:target};
    if(proxy.username||proxy.password)proxyHeaders['Proxy-Authorization']='Basic '+Buffer.from(
      decodeURIComponent(proxy.username)+':'+decodeURIComponent(proxy.password)).toString('base64');
    const request=proxy.protocol==='https:'?httpsRequest:connectProxy;
    const tunnel=request({hostname:proxy.hostname,port:proxy.port||undefined,method:'CONNECT',path:target,headers:proxyHeaders,signal,agent:false});
    tunnel.on('error',reject);
    tunnel.on('connect',(response,socket,head)=>{
      if(response.statusCode!==200||signal.aborted){
        socket.destroy();
        if(signal.aborted)return reject(signal.reason);
        return resolve(new Response(null,{status:response.statusCode??502}));
      }
      if(head.length)socket.unshift(head);
      const req=httpsRequest(url,{headers,signal,createConnection:()=>tlsConnect({socket,servername:url.hostname})},res=>{
        const chunks:Buffer[]=[];
        res.on('data',chunk=>chunks.push(chunk));
        res.on('error',reject);
        res.on('end',()=>resolve(new Response(chunks.length?Buffer.concat(chunks):null,{status:res.statusCode})));
      });
      req.on('error',reject);
      req.end();
    });
    tunnel.end();
  });
}

const categories={
  hair:/_hair$|twintails|ponytail|braid|bangs|drill_hair|(?:^|_)buns?$|ahoge|ringlets|hair_over|two_side_up|sidelocks|bob_cut|hair_between_eyes|hime_cut/i,
  eyes:/_eyes$|heterochromia|_pupils$/i,
  build:/pale_skin|dark_skin|(?:^|_)tan$|petite|tall|slender|muscular|pointy_ears|freckles|mole_under_eye/i,
  outfit:/uniform|dress|shirt|blouse|skirt|jacket|coat|hoodie|cardigan|sweater|blazer|pants|shorts|kimono|sleeves|boots|socks|shoes|pantyhose|stockings|ribbon_trim|necktie|bowtie/i,
  accessories:/jewelry|ribbon|hair_bow|hair_ornament|hair_ribbon|hairclip|hairband|headphones|glasses|earrings|necklace|choker|scarf|gloves|(?:^|_)hat$|beret/i
};
function presetTags(lib:Library,tag:string){
  const row=lib.characters.get(tag);
  if(!row)return [];
  const style=lib.styles[tag],feat=lib.feats[tag],list=lib.outfits[tag]?.list??[];
  const outfit=list.find(o=>o.verified)??list[0];
  const color=(value:string|undefined,part:string)=>value&&key(value).replace(new RegExp('_'+part+'$'),'')+'_'+part;
  const defaults=outfit?.tags??[];
  const base=(row.tags??[]).filter(t=>{
    if(typeof t!=='string')return false;
    const name=key(t);
    if(feat?.set?.eyes_color&&name===color(row.eyes,'eyes'))return false;
    if(feat?.set?.hair_color&&name===color(row.hair,'hair'))return false;
    const garment=name.match(/^(?:black|white|red|blue|yellow|green|brown|pink|purple|grey|orange)_(.+)$/)?.[1];
    return !garment||!categories.outfit.test(name)||!defaults.some(v=>key(v).endsWith('_'+garment));
  });
  return [color(feat?.set?.hair_color??row.hair,'hair'),color(feat?.set?.eyes_color??row.eyes,'eyes'),
    style?.hair_len,style?.hair_curl,style?.hair_tie,...Object.values(feat?.set??{}),...feat?.extras??[],
    ...defaults,...base].filter((v):v is string=>typeof v==='string').flatMap(v=>v.split(',').map(key));
}
function classify(tags:string[],blocked:Set<string>){
  const featureTags:string[]=[],slots:Record<string,string>={};
  for(const t of new Set(tags)){
    if(featureTags.length===24)break;
    if(blocked.has(t)||!valid(t)||/background|watermark|nsfw|nude|panties|breast|lift|pull|holding|adjusting|undress|closed_eyes|one_eye|covering|wind|wet_|looking_|between_(?!eyes)|under_skirt|open_shirt|see_through/i.test(t))continue;
    const group=Object.entries(categories).find(([,pattern])=>pattern.test(t))?.[0];
    if(!group)continue;
    const phrase=[slots[group],t.replaceAll('_',' ')].filter(Boolean).join(', ');
    if(phrase.length>256)continue;
    slots[group]=phrase;
    featureTags.push(t);
  }
  return {featureTags,slots,kreaAppearance:Object.keys(categories).map(k=>slots[k]).filter(Boolean).join(', ')};
}
export async function fetchDanbooruCharacterTraits(rawTag:string,signal?:AbortSignal,options:{root?:string;fetcher?:typeof fetch;mode?:'online';preferOnline?:boolean}={}){
  const fail=(reason:string)=>({ok:false as const,reason,featureTags:[] as string[],slots:{},kreaAppearance:''});
  const tag=key(rawTag);
  if(!tag)return fail('empty');
  const headers:Record<string,string>={'User-Agent':'Danbooru-Gallery/1.0'};
  const blocked=new Set<string>();
  const root=location(options.root);
  try{
    if(root){
      const settings=JSON.parse(readFileSync(join(root,'ComfyUI-Danbooru-Gallery/py/danbooru_gallery/settings.json'),'utf8'));
      for(const t of String(settings.filter_tags??'').split(/[,\n]/))blocked.add(key(t));
      if(settings.danbooru_username&&settings.danbooru_api_key)
        headers.Authorization='Basic '+Buffer.from(settings.danbooru_username+':'+settings.danbooru_api_key).toString('base64');
    }
  }catch{/* Anonymous access works without local settings. */}
  const local=classify(root?presetTags(presets(root),tag):[],blocked);
  const hasLocal=local.featureTags.length>0;
  if(hasLocal&&!options.preferOnline&&options.mode!=='online')return {ok:true as const,source:'v6',...local};
  try{
    const timeout=AbortSignal.timeout(6000);
    const abort=signal?AbortSignal.any([signal,timeout]):timeout;
    for(const query of [tag+' solo',tag]){
      const url=new URL('https://danbooru.donmai.us/posts.json?tags='+encodeURIComponent(query)+'&limit=12');
      const response=await httpGetJson(url,headers,abort,options.fetcher);
      if(!response.ok)return fail('http-'+response.status);
      const posts=await response.json();
      if(!Array.isArray(posts))return fail('invalid-response');
      if(!posts.length)continue;
      const counts=new Map<string,number>();
      for(const post of posts){
        for(const t of new Set(String(post?.tag_string_general??'').split(/\s+/)))counts.set(t,(counts.get(t)??0)+1);
      }
      const minimum=posts.length<3?1:Math.max(2,Math.ceil(posts.length*.4));
      const online=[...counts].filter(([,n])=>n>=minimum).sort((a,b)=>b[1]-a[1]).map(([t])=>t);
      if(!classify(online,blocked).featureTags.length)return fail('no-traits');
      return {ok:true as const,source:hasLocal?'v6+danbooru':'danbooru',...classify([...local.featureTags,...online],blocked)};
    }
    return fail('not-found');
  }catch(e){return fail(e instanceof SyntaxError?'invalid-response':'network');}
}
