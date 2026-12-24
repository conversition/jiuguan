import Ws from 'ws';
import {randomUUID} from 'node:crypto';
import type {RenderProgress} from '../../packages/core/public/video.ts';
export type ProgressSink=(event:RenderProgress)=>void;

// One client per local render, one exact prompt at a time. Never forward raw frames, inputs or errors.
export function observeComfy(port:number,report:ProgressSink){
  const client_id=randomUUID();
  let current='',graph:Record<string,{class_type?:string}>|undefined,stage='准备素材',frame:number|undefined,frames:number|undefined;
  let socket:Ws|undefined,timer:ReturnType<typeof setTimeout>|undefined,closed=false;
  function emit(extra:Partial<RenderProgress>={}){
    if(!closed)report({stage,frame,frames,connected:socket?.readyState===Ws.OPEN,at:Date.now(),...extra});
  }
  function read(text:string){
    const {type,data}=JSON.parse(text);
    if(!current||data?.prompt_id!==current)return;
    let node=data.node,step=data;
    if(type==='progress_state'){
      const live=Object.values(data.nodes??{}).find((v:any)=>v?.state==='running') as any;
      if(!live)return;
      node=live.node_id;step=live;
    }else if(type!=='executing'&&type!=='progress')return;
    if(typeof node!=='number'&&typeof node!=='string')return;
    const key=String(node);
    if((graph&&!Object.hasOwn(graph,key))||!/^[\w:-]{1,80}$/.test(key))return;
    const name=String(graph?.[key]?.class_type??'').slice(0,80);
    const {value,max}=step;
    emit({node:key,name,...(Number.isFinite(value)&&Number.isFinite(max)&&max>0&&value>=0&&value<=max?{value,max}:{})});
  }
  function connect(){
    if(closed)return;
    try{
      socket=new Ws('ws://127.0.0.1:'+port+'/ws?clientId='+client_id,{handshakeTimeout:2000,maxPayload:4*1024*1024,followRedirects:false,perMessageDeflate:false});
      socket.on('error',()=>{});
      socket.on('open',()=>emit());
      socket.on('message',(bytes,binary)=>{if(!binary)try{read(bytes.toString());}catch{/* best effort */}});
      socket.on('close',()=>{if(!closed){emit();timer=setTimeout(connect,3000);timer.unref();}});
    }catch{emit();}
  }
  connect();
  return {client_id,stage(label:string,index?:number,count?:number){
    current='';stage=label;frame=index;frames=count;emit();
  },begin(id:string,payload:object){
    graph=(payload as {prompt:typeof graph}).prompt;current=id;emit();
  },followImage(id:string){
    // Image graphs remain private in the workflow adapter. Show only the node number and counters.
    graph=undefined;current=id;emit();
  },accept(id:string){current=id;},close(){
    closed=true;clearTimeout(timer);socket?.terminate();
  }};
}
