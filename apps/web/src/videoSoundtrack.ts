import type {ExportReceipt} from '../../../packages/core/public/video.ts';
export type AudioStatus='loading'|'ready'|'error'|'pending';
type Inputs={
  mix?:{id:string};jobId?:string;scoreChanged?:boolean;audioStatus?:AudioStatus;spoken?:boolean;
};
export function trackChoice(data:Inputs,choice?:string){
  const {mix,jobId,audioStatus,scoreChanged}=data;
  const message=scoreChanged?'有逐句配音未发布。可返回声音演绎发布，或明确选择本次音轨。':
    audioStatus==='error'?'音轨核对失败，请刷新或明确选择音轨。':
    audioStatus==='loading'?'正在核对音轨…':audioStatus==='pending'?'整幕配音尚未完成。可等候或手选音轨。':
    data.spoken&&!mix&&!jobId?'本幕有台词但没有可复用的整幕配音，请先配音或明确选择不含对白。':'';
  // Empty string is an intentional choice without dialogue. Undefined is automatic.
  const selected=choice??(message?'?':mix?'mix:'+mix.id:jobId?'job:'+jobId:'');
  const stale=(selected.startsWith('mix:')&&selected!=='mix:'+mix?.id)||
    (selected.startsWith('job:')&&selected!=='job:'+jobId);
  return {selected,stale,message,unresolved:selected==='?'};
}
export function trackLabel(receipt:ExportReceipt){
  const {jobId,mixId,breaths}=receipt.audio;
  return (mixId?'发布混音 '+mixId.slice(-8):jobId?'整幕配音 '+jobId.slice(-8):'无对白')+
    (breaths.length?' · 气声 '+breaths.length+' 段':'');
}
export function receiptChanges(receipt:ExportReceipt,data:Inputs){
  const reasons=new Set(receipt.changes);
  if(data.audioStatus==='loading'||data.audioStatus==='error')reasons.add('音轨待核对');
  if(receipt.audio.jobId&&data.jobId!==receipt.audio.jobId)reasons.add(data.jobId?'当前整幕配音已变':'原配音待核对');
  if((receipt.audio.mixId??receipt.publishedId)!==data.mix?.id)reasons.add('发布音轨已变');
  if(data.scoreChanged)reasons.add('配音待发布');
  return [...reasons];
}
