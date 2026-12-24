import type { VoiceJob } from './voiceClient.ts';

export function baseLabel(backend?:string){
  return backend==='cosyvoice_local'?'本地 CosyVoice3（自动托管）':backend==='unknown'?'引擎待确认':backend==='edge_tts'?'Edge-TTS':backend==='custom_openai'?'自定义外部 TTS API':'VoiceStudio';
}
/** The service stores zero-based source paragraphs, separate from synthesis segments. */
export function voiceRange(indexes?:readonly number[]){
  if(!indexes?.length)return '';
  const sorted=[...new Set(indexes)].sort((a,b)=>a-b);
  const ranges:string[]=[];
  for(let i=0;i<sorted.length;){
    const start=sorted[i++]!+1;
    let end=start;
    while(i<sorted.length&&sorted[i]===end){i++;end++;}
    ranges.push(start===end?String(start):start+'–'+end);
  }
  return '第 '+ranges.join('、')+' 段';
}
export function voiceJobTime(value:VoiceJob['createdAt']){
  const date=new Date(value);
  return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN',{hour12:false}):'';
}
export function liveVoiceJob(jobs:VoiceJob[]){
  return jobs.find(j=>j.status==='running')??jobs.find(j=>j.status==='queued');
}
export function progressLabel(job:VoiceJob){
  const p=job.progress;
  if(job.status==='queued')return '等待朗读';
  if(!p)return '正在生成';
  const phase={planning:'编排朗读',synthesizing:'合成底音',converting_rvc:'RVC 转换',mixing:'拼接与响度匹配',ready:'可播放'}[p.phase];
  return [phase,p.totalSegments?showCount(p.completedSegments,p.totalSegments):'',p.activeCharacter,p.activeRvcModel,p.backend&&baseLabel(p.backend)].filter(Boolean).join(' · ');
}
function showCount(done:number,total:number){return done+' / '+total+' 段完成';}

const fallbackMessages: Record<string, string> = {
  'voice-director-output-limit':'阅读分析结果过长',
  'voice-director-unavailable': '语义阅读服务暂不可用',
  'voice-director-not-admitted': '语义阅读服务暂未启用',
  'voice-director-input-limit': '本段文本超出语义分析长度限制',
  'voice-director-invalid-output': '语义分析结果未通过检查',
  'voice-director-timeout': '语义分析等待超时',
  'voice-director-call-failed': '语义分析调用未完成',
  'voice-director-budget-exhausted': '本次语义分析额度已用完',
  'voice-director-usage-unknown': '语义分析调用状态暂未确认',
  'voice-director-binding-stale': '语义阅读配置已变化',
  'voice-director-request-replayed': '本次语义分析已处理',
};

const readingErrors: Record<string, string> = {
  'voice-expression-v2-unavailable': '阅读模型分析暂不可用，任务未保存更具体的失败原因',
  'voice-director-unavailable': '阅读模型未配置或不可用，请检查「Agent 模型路由」中的阅读 Agent',
  'voice-director-not-admitted': '本次阅读任务已失去运行条件，请在当前会话重新提交',
  'voice-director-input-limit': '待分析的正文或角色列表超过阅读模型的输入限制，请减少段落或角色后重试',
  'voice-director-invalid-output': '阅读模型返回的角色或语气标注格式无效，请重试或切换阅读模型',
  'voice-director-output-limit': '阅读模型的标注输出超出长度限制，请减少本次朗读的段落',
  'voice-director-timeout': '阅读分析等待超时，本次合成尚未开始。可重试或切换阅读模型',
  'voice-director-upstream-499': '阅读模型服务返回 499，连接在分析完成前关闭，可重试本次朗读',
  'voice-director-upstream-503': '阅读模型服务返回 503，本次阅读分析已停止，请稍后重试或切换阅读模型',
  'voice-director-upstream-failed': '阅读模型服务返回错误，请检查阅读 Agent 的供应商状态',
  'voice-director-upstream-incomplete': '阅读模型的回复未完成，无法取得完整标注，请重试',
  'voice-director-call-failed': '阅读模型调用失败，请检查阅读 Agent 的供应商和模型',
  'voice-director-budget-exhausted': '本次阅读分析的模型预算已用尽',
  'voice-director-usage-unknown': '未能确认本次阅读模型调用的用量，任务已停止',
  'voice-director-binding-stale': '本次阅读使用的模型、会话或正文已变化，请重新提交',
  'voice-director-request-replayed': '这次阅读请求已经处理，请查看原任务状态',
  'voice-director-outcome-unknown': '上次阅读分析已发出但结果未确认，未自动重发；请确认后再点“重试”，只会重新分析一次',
  'voice-reading-busy': '这条回复正在被另一处朗读分析占用，请等它完成后再试',
};

export function voiceReadingErrorDescription(code?: string): string | undefined {
  return code && Object.hasOwn(readingErrors, code) ? readingErrors[code] : undefined;
}

export function voiceJobPlanDescription(job: Pick<VoiceJob, 'status' | 'planMode' | 'planFallbackReason' | 'expressionPlanned'>): string | null {
  // A pending task or a legacy task without metadata has not confirmed a plan source.
  if (job.status !== 'running' && job.status !== 'ready') return null;
  if (job.expressionPlanned) return '已按人物、语气和停顿编排朗读';
  if (job.planMode === 'model') return '语义阅读 Agent';
  if (job.planMode === 'gal') return '剧本角色分配';
  if (job.planMode !== 'rules') return null;
  if (!job.planFallbackReason) return '规则朗读';
  const reason = Object.hasOwn(fallbackMessages, job.planFallbackReason)
    ? fallbackMessages[job.planFallbackReason] : '语义分析暂不可用';
  return `规则朗读（${reason}，已使用规则继续生成）`;
}

const errorMessages: Record<string, string> = {
  'voice-cosyvoice-unavailable':'本地 CosyVoice3 不可用，请检查声线、推理模式和 CUDA 环境',
  'voice-edge-tts-unavailable':'Edge-TTS 连接或解码失败，请检查网络后重试',
  'voice-custom-tts-unavailable':'自定义底音服务不可用，请检查地址、密钥和音频格式',
  'voice-tts-config-changed':'底音设置已变化，请重新提交朗读',
  'voice-text-invalid': '正文内容暂时无法解析',
  'voice-text-empty': '这条消息没有可朗读的正文',
  'voice-text-unsupported-markup': '正文格式暂不支持朗读',
  'voice-source-unavailable': '请恢复原会话后重试',
  'voice-source-stale': '正文已变化，请重新生成配音',
  'voice-waiting-resource': '请释放显存后重试',
  'voice-waiting-runtime': '请在声音控制窗启用推理后重试',
  'voice-job-cancelled': '已取消，可重新朗读或重试',
  'voice-output-too-large': '生成的音频过大，请缩短朗读内容',
  'voice-rvc-unavailable': 'RVC 服务暂不可用',
  'voice-rvc-failed': 'RVC 音色转换未完成，请重试',
  'voice-render-v8-unavailable': '配音所用模型或配置已变化，请恢复原配置后重试',
  'voice-render-v10-rvc-unsupported': '试用参考与 RVC 暂不能同时使用，请先关闭相关角色的 RVC',
  'voice-render-v10-legacy-reference-unavailable': '旧声音档案缺少带转写的可用参考，请补充参考后重试',
  'voice-render-v10-style-unavailable': '该语气暂无匹配的可用参考，请补充参考录音',
  'voice-render-v10-language-unavailable': '档案中可用参考的语言与所选模式不符，请切换参考语言或补充录音',
  'voice-chinese-quality-unavailable': '中文试读尚未取得明确结果。请检查声音推理和 GPU 转写服务后重试',
  'voice-chinese-quality-no-reference': '当前语气还没有通过中文试读的参考，可补充同角色的清晰录音',
  'voice-render-v10-candidate-stale': '筛选参考期间声音库发生变化，请重试',
  'voice-render-v10-candidate-scan-limit': '该角色的参考录音过多，超过单次筛选上限；请整理重复或不需要的样本后重试',
  'voice-render-v10-no-reference': '该角色当前语气没有可用参考，请补充或恢复参考录音',
  'voice-render-v10-reference-excluded': '这段所用参考已被排除，请重新生成以选择其他参考',
  'voice-render-v10-alternate-no-reference': '该语气没有其他可用参考，请补充或恢复参考录音',
  'voice-voicestudio-unsupported-delivery': '该语气缺少匹配的参考片段',
  'voice-expression-v2-needs-samples': '双维语气需要可用的多语气参考样本，请先在声音档案中保存录音',
  'voice-render-reference-no-usable-same-voice-reference': '该角色没有可用参考录音，请先补充声音样本',
  'voice-render-reference-preferred-reference-unavailable': '所选参考录音不可用，请重新选择',
  'voice-asset-digest-mismatch': '参考录音已变化，请恢复原录音或重新生成',
  'voice-asset-storage-invalid': '参考录音不可用，请检查声音档案',
  'voice-generation-failed': '音频生成未完成，请重试',
};

export function voiceJobRenderDescription(job: Pick<VoiceJob,'renderFallbacks'>):string|null {
  const fallbacks = new Set(job.renderFallbacks ?? []);
  const messages: string[] = [];
  if (fallbacks.has('style-reference-missing')) messages.push('没有完全匹配的语气参考录音，已使用同一角色的其他样本');
  if (fallbacks.has('style-control-unsupported')) messages.push('当前声音服务不支持完整组合语气，已按可用方式回退');
  if (fallbacks.has('reference-language-unknown')) messages.push('参考录音的语言未标注');
  if (fallbacks.has('cross-language')) messages.push('已使用不同语言的参考录音');
  return messages.length ? `${messages.join('；')}；实际效果请试听。` : null;
}

export function voiceJobErrorDescription(code: string | undefined): string | null {
  if (!code) return null;
  return voiceReadingErrorDescription(code) ?? (Object.hasOwn(errorMessages, code) ? errorMessages[code] : '音频生成暂时失败，请重试');
}
