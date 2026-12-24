import { crc32, deflateSync, inflateSync } from 'node:zlib';

const keys=['name','description','personality','scenario','first_mes','mes_example','tags'];
export function editedCard(raw:string|undefined, patch:Record<string,unknown>){
  const card=raw?JSON.parse(raw):{spec:'chara_card_v3',spec_version:'3.0',data:{creator_notes:'',system_prompt:'',
    post_history_instructions:'',alternate_greetings:[],group_only_greetings:[],creator:'',character_version:'1.0'}};
  const data=card.data??card;
  if(!data || typeof data!=='object' || Array.isArray(data)) throw Error('角色卡格式错误');
  for(const key of keys){
    if(patch[key]!==undefined) data[key]=key==='tags' ? (Array.isArray(patch.tags)?patch.tags.map(String):[]) : String(patch[key]);
    data[key]??=card[key]??(key==='tags'?[]:'');
    if(key==='tags' && typeof data.tags==='string') data.tags=data.tags.split(/[,，]/).map((tag:string)=>tag.trim()).filter(Boolean);
    if(key==='tags' ? !Array.isArray(data.tags) : typeof data[key]!=='string') throw Error('角色卡字段格式错误');
    if(!raw || key==='name' || (key in card && patch[key]!==undefined)) card[key]=data[key];
  }
  if(data.extensions===null) data.extensions={};
  const ext=patch.extensions as Record<string,unknown>|undefined;
  if(ext && (typeof ext!=='object'||Array.isArray(ext)||
    ('jiuguanMedia' in ext && (!ext.jiuguanMedia||typeof ext.jiuguanMedia!=='object'||Array.isArray(ext.jiuguanMedia)))))
    throw Error('角色卡扩展格式错误');
  if(ext) data.extensions={...data.extensions,...ext,...(ext.jiuguanMedia && typeof ext.jiuguanMedia==='object'?
    {jiuguanMedia:{...data.extensions?.jiuguanMedia,...ext.jiuguanMedia}}:{})};
  return card;
}

// Replace only character metadata, retaining the original image and ancillary chunks.
export function patchCardPng(buf:Buffer,json:string,patch?:Record<string,unknown>){
  if(!buf.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw Error('PNG 签名无效');
  const chunks=[buf.subarray(0,8)];
  let changed=false, ended=false;
  for(let offset=8;offset<buf.length;){
    if(ended || offset+12>buf.length) throw Error('PNG 数据不完整');
    const end=offset+12+buf.readUInt32BE(offset);
    if(end>buf.length) throw Error('PNG 数据不完整');
    const chunk=buf.subarray(offset,end);
    const type=chunk.toString('latin1',4,8);
    ended=type==='IEND';
    const data=chunk.subarray(8,-4);
    const key=/^(chara|chara-ext|ccv3)\0/.exec(data.toString('latin1',0,10))?.[1];
    if(key && ['tEXt','zTXt','iTXt'].includes(type)){
      if(crc32(chunk.subarray(4,-4))!==chunk.readUInt32BE(chunk.length-4)) throw Error('PNG 元数据校验失败');
      let start=key.length+1;
      const compressed=type==='zTXt'||(type==='iTXt' && data[start]===1);
      if(type==='zTXt' && data[start++]!==0) throw Error('PNG 压缩格式无效');
      if(type==='iTXt'){
        if(![0,1].includes(data[start]!) || data[start+1]!==0) throw Error('PNG 压缩格式无效');
        start+=2;
        for(let i=0;i<2;i++){
          start=data.indexOf(0,start)+1;
          if(!start) throw Error('PNG 元数据不完整');
        }
      }
      // A dual card may carry a V2 chara and a different V3 ccv3 envelope.
      const body=data.subarray(start);
      const text=(compressed?inflateSync(body,{maxOutputLength:32*1024*1024}):body).toString('utf8').trim();
      const plain=text.startsWith('{');
      const source=plain?text:Buffer.from(text,'base64').toString('utf8');
      const next=patch?JSON.stringify(editedCard(source,patch),null,2):json;
      const value=Buffer.from(plain?next:Buffer.from(next).toString('base64'));
      const payload=Buffer.concat([chunk.subarray(4,8+start),compressed?deflateSync(value):value]);
      const size=Buffer.alloc(4), crc=Buffer.alloc(4);
      size.writeUInt32BE(payload.length-4);
      crc.writeUInt32BE(crc32(payload));
      chunks.push(size,payload,crc);
      changed=true;
    } else chunks.push(chunk);
    offset=end;
  }
  if(!changed || !ended) throw Error('PNG 缺少角色信息');
  return Buffer.concat(chunks);
}
